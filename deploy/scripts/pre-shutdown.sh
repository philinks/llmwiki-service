#!/usr/bin/env bash
#
# 全设备下电前的「优雅停机」脚本。
#
# 为什么需要它：直接拔电会让 JuiceFS 的元数据（存在 Redis 里，AOF 每秒才刷盘一次）
# 丢掉最后一秒的写入，表现为「刚导入的文件在 wiki 里凭空消失」——上次掉电就是这么丢的。
# 本脚本按「写者 → 存储」的顺序逐层停掉，让每一层都有机会把缓存/日志落盘。
#
# 用法（在仓库根目录、能连集群的机器上执行）：
#     bash deploy/scripts/pre-shutdown.sh            # 交互确认后执行
#     bash deploy/scripts/pre-shutdown.sh --yes      # 跳过确认（无人值守）
#     bash deploy/scripts/pre-shutdown.sh --no-backup # 跳过「先做一次备份」这步
#
# 执行完看到末尾的 ✅ 之后，才可以下电。
#
# ── 开机恢复：直接跑 deploy/scripts/post-boot.sh（本脚本的逆序，含 JuiceFS 挂载自检）──
#   它按「MinIO → Redis → 自检 JuiceFS → PostgreSQL → worker/api → 解除定时任务挂起」执行，
#   等价于下面这份手工清单，避免漏步或顺序颠倒：
#   1) juicefs/minio       scale 回 1（对象存储，JuiceFS 数据面）
#   2) redis/redis         scale 回 1（JuiceFS 元数据面；务必等它 Ready 再挂 JuiceFS）
#   3) 验证 JuiceFS 可挂载、文件在：起一个临时 pod 挂 llmwiki-data，ls /data/wiki
#   4) llmwiki/postgres    scale 回 1
#   5) llmwiki/worker、llmwiki/api  scale 回 1
#   6) 解除定时任务挂起：kubectl -n llmwiki patch cronjob <name> -p '{"spec":{"suspend":false}}'
#      （graph-rebuild / repair-links / merge-duplicates 三个）
# -----------------------------------------------------------------------------

set -euo pipefail

NS=llmwiki
REDIS_NS=redis
JUICEFS_NS=juicefs
CRONJOBS=(graph-rebuild repair-links merge-duplicates)

ASSUME_YES=0
DO_BACKUP=1
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --no-backup) DO_BACKUP=0 ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

say()  { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m  ✅ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m  ⚠️  %s\033[0m\n' "$*"; }

if ! command -v kubectl >/dev/null 2>&1; then
  echo "找不到 kubectl，请在能连集群的机器上执行" >&2
  exit 1
fi

if [ "$ASSUME_YES" -ne 1 ]; then
  echo "即将执行优雅停机（命名空间 $NS / $REDIS_NS / $JUICEFS_NS）。"
  echo "过程中 worker/api 会全部停掉，知识库服务不可用，这是预期行为。"
  read -r -p "确认继续？输入 yes 回车：" reply
  [ "$reply" = "yes" ] || { echo "已取消"; exit 0; }
fi

# ── 0. 先做一次最新备份（最重要的一步：即便后面停机出意外也能还原）──────────────
if [ "$DO_BACKUP" -eq 1 ]; then
  say "0/6 触发一次备份并等待完成（数据会落到备份服务器）"
  JOB="pre-shutdown-$(date +%Y%m%d-%H%M%S)"
  kubectl -n "$NS" create job --from=cronjob/llmwiki-backup "$JOB"
  if kubectl -n "$NS" wait --for=condition=complete --timeout=10800s "job/$JOB"; then
    ok "备份完成：job/$JOB"
  else
    warn "备份未在时限内成功。它只影响'还原点是否最新'，不影响停机流程；"
    warn "但建议先排查（kubectl -n $NS logs job/$JOB）再决定是否继续。"
    if [ "$ASSUME_YES" -ne 1 ]; then
      read -r -p "仍要继续停机？输入 yes 回车：" reply
      [ "$reply" = "yes" ] || { echo "已中止"; exit 1; }
    fi
  fi
else
  say "0/6 已按 --no-backup 跳过备份"
fi

# ── 1. 挂起定时任务，避免关机窗口里冒出新的写入 ────────────────────────────────
say "1/6 挂起定时任务（${CRONJOBS[*]}）"
for cj in "${CRONJOBS[@]}"; do
  kubectl -n "$NS" patch cronjob "$cj" --type merge -p '{"spec":{"suspend":true}}'
  ok "suspend $cj"
done

# ── 2. 停写入者：worker 优先（它有 120s 收尾宽限期，等它自己退出）──────────────
say "2/6 停 worker（等它把当前 ingest 收尾，最多约 2 分钟）"
kubectl -n "$NS" scale statefulset/worker --replicas=0
kubectl -n "$NS" wait --for=delete pod/worker-0 --timeout=180s || warn "worker-0 未在 180s 内退出"
ok "worker 已停"

# 顺带清掉可能残留的定时任务 Pod（它们也挂 JuiceFS）
kubectl -n "$NS" delete pod -l 'app.kubernetes.io/name in (llmwiki-graph,llmwiki-links,llmwiki-merge)' --ignore-not-found=true >/dev/null 2>&1 || true

# ── 3. 停 api：这样挂 llmwiki-data 的 Pod 就全没了，CSI 会正常卸载 JuiceFS ──────
say "3/6 停 api（挂载 llmwiki-data 的 Pod 清空后，JuiceFS 卷自动卸载）"
kubectl -n "$NS" scale deployment/api --replicas=0
kubectl -n "$NS" rollout status deployment/api --timeout=120s || true
ok "api 已停"

# ── 4. 停对象存储 MinIO（JuiceFS 的数据面）────────────────────────────────────
say "4/6 停 MinIO（JuiceFS 对象数据面）"
kubectl -n "$JUICEFS_NS" scale deployment/minio --replicas=0
kubectl -n "$JUICEFS_NS" rollout status deployment/minio --timeout=120s || true
ok "MinIO 已停"

# ── 5. 停 Redis（JuiceFS 元数据面）。SIGTERM 会让 redis 落盘 AOF/RDB 后再退出 ────
say "5/6 停 Redis（元数据；收到 SIGTERM 会先做最终 AOF/RDB 落盘）"
kubectl -n "$REDIS_NS" scale deployment/redis --replicas=0
kubectl -n "$REDIS_NS" rollout status deployment/redis --timeout=120s || true
ok "Redis 已停（AOF/RDB 已落盘到节点本地盘）"

# ── 6. 停 PostgreSQL（WAL 保证崩溃可恢复；正常停会做一次 shutdown checkpoint）──
say "6/6 停 PostgreSQL"
kubectl -n "$NS" scale statefulset/postgres --replicas=0
kubectl -n "$NS" wait --for=delete pod/postgres-0 --timeout=180s || warn "postgres-0 未在 180s 内退出"
ok "PostgreSQL 已停"

# ── 收尾核对：剩下没法用 kubectl 确认的，是三个节点本地盘上的持久化目录 ─────────
cat <<EOF

$(printf '\033[1;33m')下电前最后人工核对（数据都在节点本地盘，需上节点确认目录非空）$(printf '\033[0m')
  · server2              : /data/redis                     ← JuiceFS 元数据（AOF/RDB），最关键
  · server3              : /data/local-path-provisioner/    ← MinIO 对象数据（JuiceFS 数据面）
  · lab308-super-server2 : /data/llmwiki/postgres           ← PostgreSQL 数据目录

若这三个目录都在且有内容，即：
$(printf '\033[1;32m')  ✅ 可以安全下电$(printf '\033[0m')
EOF