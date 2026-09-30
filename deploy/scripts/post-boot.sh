#!/usr/bin/env bash
#
# 全设备上电后的「恢复启动」脚本 —— pre-shutdown.sh 的逆序。
#
# 为什么需要它：下电是分层停的（写者 → 存储），上电必须反向分层起（存储 → 写者）。
# 顺序错了会踩坑：Redis 没起来就挂 JuiceFS，挂载会失败；PostgreSQL 没起来就起 worker，
# worker 会一直连不上库并快速重试。
#
# 用法（在仓库根目录、能连集群的机器上执行）：
#     bash deploy/scripts/post-boot.sh                     # 交互确认后执行
#     bash deploy/scripts/post-boot.sh --yes               # 跳过确认（无人值守）
#     bash deploy/scripts/post-boot.sh --skip-mount-check  # 跳过 JuiceFS 挂载自检
#     API_REPLICAS=2 bash deploy/scripts/post-boot.sh      # 恢复 api 副本数（默认 2，对齐停机前）
#
# 执行顺序：
#   1) MinIO（对象存储，JuiceFS 数据面）
#   2) Redis（JuiceFS 元数据面；务必等它 Ready，否则挂载必失败）
#   3) 自检 JuiceFS 可挂载、文件在（这一步不过就别往下走，直接走备份还原）
#   4) PostgreSQL
#   5) worker / api
#   6) 解除定时任务挂起（graph-rebuild / repair-links / merge-duplicates）
#
# 全部 ✅ 之后到前端点一遍（导入 / 检索 / 图谱），确认服务真的可用。

set -euo pipefail

NS=llmwiki
REDIS_NS=redis
JUICEFS_NS=juicefs
CRONJOBS=(graph-rebuild repair-links merge-duplicates)
PVC_DATA=llmwiki-data
# 自检 pod 用后端镜像：与 worker 同源、已在 Harbor 且带 sh，不必额外拉公共镜像
CHECK_IMAGE=192.168.2.78:30443/llmwiki/backend:0.1.0
# api 停机前是 2 副本，默认按此恢复；改了副本数就用 API_REPLICAS 覆盖
API_REPLICAS=${API_REPLICAS:-2}
# JuiceFS 首次挂载可能很慢（实测有过几小时），自检等待时限默认给足
MOUNT_CHECK_TIMEOUT=${MOUNT_CHECK_TIMEOUT:-1800}

ASSUME_YES=0
DO_MOUNT_CHECK=1
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --skip-mount-check) DO_MOUNT_CHECK=0 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

say()  { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m  ✅ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m  ⚠️  %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m  ✖ %s\033[0m\n' "$*" >&2; exit 1; }

if ! command -v kubectl >/dev/null 2>&1; then
  echo "找不到 kubectl，请在能连集群的机器上执行" >&2
  exit 1
fi

if [ "$ASSUME_YES" -ne 1 ]; then
  echo "即将按「存储 → 应用」的顺序恢复（命名空间 $JUICEFS_NS / $REDIS_NS / $NS）。"
  read -r -p "确认继续？输入 yes 回车：" reply
  [ "$reply" = "yes" ] || { echo "已取消"; exit 0; }
fi

# 等 Deployment 的副本就绪（扩容后它自己会滚动，这里只是等）
wait_ready() { # $1=namespace $2=workload（deploy/xxx 或 sts/xxx）$3=时限秒
  local ns=$1 target=$2 timeout=$3
  if ! kubectl -n "$ns" rollout status "$target" --timeout="${timeout}s" >/dev/null 2>&1; then
    warn "$ns/$target 未在 ${timeout}s 内就绪"
    return 1
  fi
  return 0
}

# ── 1. 先起对象存储：JuiceFS 的数据面 ──────────────────────────────────────────
say "1/6 启动 MinIO（JuiceFS 对象数据面）"
kubectl -n "$JUICEFS_NS" scale deployment/minio --replicas=1
wait_ready "$JUICEFS_NS" deployment/minio 300 || die "MinIO 起不来，先排查再继续（JuiceFS 没有数据面无法挂载）"
ok "MinIO 已就绪"

# ── 2. 再起元数据面：必须等 Ready，否则 JuiceFS 挂载会失败 ─────────────────────
say "2/6 启动 Redis（JuiceFS 元数据面）"
kubectl -n "$REDIS_NS" scale deployment/redis --replicas=1
wait_ready "$REDIS_NS" deployment/redis 300 || die "Redis 起不来，先排查再继续（挂载 JuiceFS 会失败）"
ok "Redis 已就绪（AOF/RDB 已加载）"

# ── 3. 自检 JuiceFS：文件在不在，决定「直接起服务」还是「走备份还原」────────────
if [ "$DO_MOUNT_CHECK" -eq 1 ]; then
  say "3/6 自检 JuiceFS：挂载 $PVC_DATA 并清点文件（首次挂载可能很慢，最多等 ${MOUNT_CHECK_TIMEOUT}s）"
  CHECK_POD="juicefs-check-$(date +%H%M%S)"
  kubectl -n "$NS" apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: $CHECK_POD
  namespace: $NS
spec:
  restartPolicy: Never
  imagePullSecrets:
    - name: harbor-registry-https
  containers:
    - name: check
      image: $CHECK_IMAGE
      command: ["sh", "-c", "set -e; find /data/wiki -maxdepth 2 -type d | wc -l; find /data/raw/sources -type f | wc -l; find /data/wiki -name '*.md' | wc -l"]
      volumeMounts:
        - name: data
          mountPath: /data
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: $PVC_DATA
EOF

  phase=""
  waited=0
  while [ "$waited" -lt "$MOUNT_CHECK_TIMEOUT" ]; do
    phase=$(kubectl -n "$NS" get pod "$CHECK_POD" -o jsonpath='{.status.phase}' 2>/dev/null || echo "")
    case "$phase" in Succeeded|Failed) break ;; esac
    sleep 10
    waited=$((waited + 10))
  done

  if [ "$phase" = "Succeeded" ]; then
    COUNTS=$(kubectl -n "$NS" logs "$CHECK_POD" | tr '\n' ' ')
    ok "JuiceFS 可挂载，清点（目录数 raw文件数 md页数）：$COUNTS"
    kubectl -n "$NS" delete pod "$CHECK_POD" --ignore-not-found=true >/dev/null 2>&1 || true
    warn "上面三个数字请与预期大致相符；明显偏少说明元数据有缺失，应先走备份还原再起服务"
  else
    warn "自检 pod 状态：${phase:-未知}（超时 ${MOUNT_CHECK_TIMEOUT}s）"
    kubectl -n "$NS" describe pod "$CHECK_POD" 2>/dev/null | tail -20 || true
    kubectl -n "$NS" delete pod "$CHECK_POD" --ignore-not-found=true >/dev/null 2>&1 || true
    warn "JuiceFS 挂不上或文件缺失：先别起 api/worker，用备份机上的三件套还原后再跑本脚本"
    warn "  备份位置：bkpuser@192.168.2.10:~/llmwiki-backup/<时间戳>/"
    warn "  内容：juicefs-data.tgz（raw+wiki+schema）、llmwiki.pgdump、redis.rdb"
    die "第 3 步未通过，已中止"
  fi
else
  say "3/6 已按 --skip-mount-check 跳过 JuiceFS 自检"
fi

# ── 4. 起数据库 ───────────────────────────────────────────────────────────────
say "4/6 启动 PostgreSQL"
kubectl -n "$NS" scale statefulset/postgres --replicas=1
wait_ready "$NS" statefulset/postgres 300 || die "PostgreSQL 起不来，先排查再继续（api/worker 都会连不上）"
ok "PostgreSQL 已就绪"

# ── 5. 起应用：worker 与 api（frontend 不挂 JuiceFS，随节点自愈，这里只确认）────
say "5/6 启动 worker 与 api"
kubectl -n "$NS" scale statefulset/worker --replicas=1
kubectl -n "$NS" scale deployment/api --replicas="$API_REPLICAS"
wait_ready "$NS" statefulset/worker 300 || warn "worker 未就绪，看日志：kubectl -n $NS logs statefulset/worker"
wait_ready "$NS" deployment/api 300 || die "api 未就绪，先排查（前端会 502）"
ok "worker / api 已就绪（api=${API_REPLICAS} 副本）"

# api 自检：health 会顺带探测 DB，503 说明库连不上
HEALTH=$(kubectl -n "$NS" exec "deploy/api" -- node -e "fetch('http://127.0.0.1:8080/api/health').then(async r=>{console.log(r.status+' '+await r.text());process.exit(r.status===200?0:1)}).catch(e=>{console.log('ERR '+e.message);process.exit(1)})" 2>/dev/null || true)
case "$HEALTH" in
  200*) ok "api /health：$HEALTH" ;;
  *)    die "api /health 不健康：${HEALTH:-无响应}" ;;
esac

kubectl -n "$NS" get deploy/frontend >/dev/null 2>&1 && \
  { kubectl -n "$NS" rollout status deployment/frontend --timeout=60s >/dev/null 2>&1 && ok "frontend 已就绪" || warn "frontend 未就绪（它不挂 JuiceFS，通常随节点自愈，稍后重查）"; }

# ── 6. 解除定时任务挂起（停机时挂起的三个）────────────────────────────────────
say "6/6 解除定时任务挂起（${CRONJOBS[*]}）"
for cj in "${CRONJOBS[@]}"; do
  kubectl -n "$NS" patch cronjob "$cj" --type merge -p '{"spec":{"suspend":false}}' >/dev/null
  ok "suspend=false $cj"
done

cat <<EOF

$(printf '\033[1;32m')  ✅ 恢复完成$(printf '\033[0m')
再到前端点一遍（导入 / 检索 / 图谱），确认服务真的可用。几条顺手可查的：
  · 任务队列与崩溃恢复：kubectl -n $NS logs statefulset/worker | tail -20
  · 数据量核对        ：kubectl -n $NS exec postgres-0 -- psql -U llmwiki -d llmwiki -c "SELECT count(*) FROM sources;"
  · 磁盘文件核对      ：上节点看 /data/llmwiki/postgres、server2:/data/redis、server3:/data/local-path-provisioner/
EOF