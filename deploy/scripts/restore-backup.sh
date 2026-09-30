#!/usr/bin/env bash
#
# 从备份机回滚（灾难恢复）—— post-boot.sh 的「上一步」，只在数据确实丢了/坏了时才用。
#
# 默认**只读**：列出备份机上的所有备份、逐个校验完整性、告诉你默认会用哪一份，不改任何数据。
# 真要回滚必须显式加 --apply（还要再确认一次）。
#
# 用法（在仓库根目录、能连集群的机器上执行）：
#     bash deploy/scripts/restore-backup.sh                       # 只列 + 校验（安全）
#     bash deploy/scripts/restore-backup.sh --apply               # 用「最新的完整备份」回滚
#     bash deploy/scripts/restore-backup.sh --apply --set 20260930-220000
#     bash deploy/scripts/restore-backup.sh --apply --restore-metadata   # 连 JuiceFS 元数据一起回滚
#
# 备份集「完整」的判定（任一条不满足就跳过，不会被选中）：
#   1) 目录里有 README.txt —— 备份脚本一律最后写它，它的存在就代表本次传输完整结束；
#   2) juicefs-data.tgz / llmwiki.pgdump / redis.rdb 三件都在且非空；
#   3) 有 MANIFEST.txt 时，远端三个文件的 sha256 全部 OK（老备份没有 MANIFEST，
#      退化成较弱的检查：三件非空 + pgdump 头 PGDMP + redis.rdb 头 REDIS + tar 首块可读）。
#
# 回滚会做什么（按顺序）：
#   1) 停 worker/api（先停写者）
#   2) 可选：恢复 JuiceFS 元数据（Redis 的 redis.rdb）—— 最危险的一步，默认不做
#   3) 起 PostgreSQL，把 llmwiki.pgdump 用 pg_restore 灌回去
#   4) 把 JuiceFS 卷上的 raw/ wiki/ schema/ 换成备份里的内容（现有目录改名成 *.pre-restore-<ts> 留底）
#   5) 打印收尾提示：跑 post-boot.sh 把服务起回来

set -euo pipefail

NS=llmwiki
REDIS_NS=redis
PVC_DATA=llmwiki-data
REMOTE=bkpuser@192.168.2.10
BACKUP_KEY_SECRET=llmwiki-backup-secret
# JuiceFS 元数据所在的节点（Redis 的 hostPath 在它本地盘上）
REDIS_NODE=server2
ALPINE=m.daocloud.io/docker.io/library/alpine:3.20
POSTGRES_IMAGE=m.daocloud.io/docker.io/library/postgres:16-alpine
# 校验 pod 只是 ssh 上去列个目录，很快；回滚 pod 要等 JuiceFS 挂载（历史上出现过几小时），给足 3 小时
VERIFY_TIMEOUT=900
RESTORE_TIMEOUT=10800

MODE=verify
WANT_SET=""
ASSUME_YES=0
DO_METADATA=0
KEEP_POD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) MODE=apply ;;
    --set) WANT_SET="${2:-}"; shift ;;
    --set=*) WANT_SET="${1#--set=}" ;;
    --yes|-y) ASSUME_YES=1 ;;
    --restore-metadata) DO_METADATA=1 ;;
    --keep-pod) KEEP_POD=1 ;;
    -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
  shift
done

say()  { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m  ✅ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m  ⚠️  %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m  ✖ %s\033[0m\n' "$*" >&2; exit 1; }

command -v kubectl >/dev/null 2>&1 || die "找不到 kubectl，请在能连集群的机器上执行"

# 把模板里的 __XXX__ 占位符替换成实际值（模板用 <<'EOF' 原样保存，避免嵌套引号/变量被外层 shell 吃掉）
render() {
  local out=$1; shift
  local kv k v
  for kv in "$@"; do
    k=${kv%%=*}; v=${kv#*=}
    out=${out//__${k}__/$v}
  done
  printf '%s' "$out"
}

# 字节数转人类可读（numfmt 是 GNU 独有，macOS 上没有，用 awk 自己实现）
human() {
  awk -v n="${1:-0}" 'BEGIN{ u[1]="B"; u[2]="KiB"; u[3]="MiB"; u[4]="GiB"; u[5]="TiB"; i=1;
    while (n>=1024 && i<5) { n/=1024; i++ }
    if (i==1) printf "%d %s", n, u[i]; else printf "%.2f %s", n, u[i] }'
}

# 起一个一次性 pod、等它跑完、打印日志。$1=名字 $2=manifest $3=超时秒数
run_pod() {
  local name=$1 manifest=$2 timeout=$3 phase="" waited=0
  if ! printf '%s' "$manifest" | kubectl -n "$NS" apply -f - >/dev/null; then
    warn "创建 pod/$name 失败（manifest 见下）"
    printf '%s\n' "$manifest" >&2
    return 1
  fi
  while [ "$waited" -lt "$timeout" ]; do
    phase=$(kubectl -n "$NS" get pod "$name" -o jsonpath='{.status.phase}' 2>/dev/null || true)
    case "$phase" in Succeeded|Failed) break ;; esac
    sleep 10
    waited=$((waited + 10))
  done
  kubectl -n "$NS" logs "$name" 2>/dev/null || true
  if [ "$KEEP_POD" -eq 0 ]; then
    kubectl -n "$NS" delete pod "$name" --ignore-not-found=true >/dev/null 2>&1 || true
  else
    warn "已按 --keep-pod 保留 pod/${name}（排查完记得删）"
  fi
  if [ "$phase" != "Succeeded" ]; then
    warn "pod/$name 状态：${phase:-未知（超时 ${timeout}s）}"
    kubectl -n "$NS" describe pod "$name" 2>/dev/null | tail -15 || true
    return 1
  fi
  return 0
}

# 三个 pod 都要用：备份机私钥（Secret llmwiki-backup-secret）+ 可写 known_hosts 落点
SSH_VOLUMES='  volumes:
    - name: sshkey
      secret:
        secretName: __SECRET__
        defaultMode: 0400
    - name: work
      emptyDir: {}'

# ── 1. 列出并校验备份机上的所有备份 ────────────────────────────────────────────
say "1/4 连接备份机 ${REMOTE}，列出并校验备份集"
VERIFY_POD="llmwiki-backup-verify-$(date +%H%M%S)"
VERIFY_TPL=$(cat <<'PODEOF'
apiVersion: v1
kind: Pod
metadata:
  name: __NAME__
  namespace: __NS__
spec:
  restartPolicy: Never
  imagePullSecrets:
    - name: harbor-registry-https
  containers:
    - name: verify
      image: __IMAGE__
      imagePullPolicy: IfNotPresent
      command: ["sh", "-c"]
      args:
        - |
          set -eu
          apk add --no-cache openssh-client >/dev/null 2>&1
          OPTS="-i /keys/id_ed25519 -o UserKnownHostsFile=/work/known_hosts -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=15"
          # 整段判定逻辑放到备份机上跑，只把结果行带回来：省得在本地反复 ssh、来回拼引号
          ssh $OPTS __REMOTE__ sh -s <<\RS
          cd llmwiki-backup 2>/dev/null || { echo NOBACKUP; exit 0; }
          set -- $(ls -1dt */ 2>/dev/null)
          [ $# -gt 0 ] || { echo NOBACKUP; exit 0; }
          for d in "$@"; do
            ts=${d%/}
            readme=0; [ -f "$d/README.txt" ] && readme=1
            manifest=0; [ -f "$d/MANIFEST.txt" ] && manifest=1
            tar_sz=$(wc -c < "$d/juicefs-data.tgz" 2>/dev/null || echo 0)
            pg_sz=$(wc -c < "$d/llmwiki.pgdump" 2>/dev/null || echo 0)
            rdb_sz=$(wc -c < "$d/redis.rdb" 2>/dev/null || echo 0)
            integ=none
            if [ "$readme" = 1 ] && [ "$manifest" = 1 ]; then
              n=$(cd "$d" && (sha256sum -c MANIFEST.txt 2>/dev/null || shasum -a 256 -c MANIFEST.txt 2>/dev/null) | grep -c ': OK')
              [ "$n" = 3 ] && integ=sha-ok || integ=sha-bad
            elif [ "$readme" = 1 ]; then
              hp=$(head -c 5 "$d/llmwiki.pgdump" 2>/dev/null || true)
              hr=$(head -c 5 "$d/redis.rdb" 2>/dev/null || true)
              # 只读 tar 的第一个条目（head 提前关管道，tar 收到 SIGPIPE 就停）：
              # 完整列举要解压 2.5G 压缩包，一份要好几分钟，老备份没必要付这个代价
              tf=$(tar tzf "$d/juicefs-data.tgz" 2>/dev/null | head -1)
              if [ "$hp" = PGDMP ] && [ "$hr" = REDIS ] && [ -n "$tf" ]; then
                integ=legacy-ok
              else
                integ=bad
              fi
            fi
            echo "$ts|$readme|$manifest|$integ|$tar_sz|$pg_sz|$rdb_sz"
          done
          RS
      volumeMounts:
        - name: sshkey
          mountPath: /keys
          readOnly: true
        - name: work
          mountPath: /work
__VOLUMES__
PODEOF
)
VERIFY_YAML=$(render "$VERIFY_TPL" \
  NAME="$VERIFY_POD" NS="$NS" IMAGE="$ALPINE" REMOTE="$REMOTE" \
  SECRET="$BACKUP_KEY_SECRET" VOLUMES="$(render "$SSH_VOLUMES" SECRET="$BACKUP_KEY_SECRET")")

VERIFY_OUT=$(run_pod "$VERIFY_POD" "$VERIFY_YAML" "$VERIFY_TIMEOUT") || die "校验 pod 没能跑完，看上面的事件信息"
case "$VERIFY_OUT" in
  *NOBACKUP*) die "备份机上没有任何备份目录" ;;
esac
ROWS=$(printf '%s\n' "$VERIFY_OUT" | grep -E '^[0-9]{8}-[0-9]{6}\|' || true)
[ -n "$ROWS" ] || die "备份机返回的内容无法解析：$VERIFY_OUT"

say "备份集清单（时间倒序）"
printf '  %-18s %-8s %-10s %-26s %s\n' 时间戳 完成标记 校验 三件大小 结论
AVAILABLE=""
while IFS='|' read -r ts readme manifest integ tar_sz pg_sz rdb_sz; do
  [ -n "$ts" ] || continue
  usable=no
  reason="未完成（上一次传输被打断，不要用）"
  if [ "$readme" = "1" ]; then
    if [ "${tar_sz:-0}" = "0" ] || [ "${pg_sz:-0}" = "0" ] || [ "${rdb_sz:-0}" = "0" ]; then
      reason="有文件为空（传输不完整）"
    elif [ "$integ" = "sha-ok" ] || [ "$integ" = "legacy-ok" ]; then
      usable=yes
      reason="可用"
    else
      reason="校验不通过（${integ}）"
    fi
  fi
  if [ "$usable" = "yes" ]; then AVAILABLE="$AVAILABLE $ts"; fi
  printf '  %-18s %-8s %-10s %s/%s/%s  %s\n' "$ts" \
    "$([ "$readme" = "1" ] && echo 是 || echo 否)" "$integ" \
    "$(human "$tar_sz")" "$(human "$pg_sz")" "$(human "$rdb_sz")" \
    "$reason"
done <<EOF
$ROWS
EOF

cat <<'LEGEND'

  「校验」列的含义：
    sha-ok     有 MANIFEST.txt，三个文件的 sha256 全部一致 —— 新备份走这条，最可靠
    legacy-ok  老备份（没有 MANIFEST.txt），只验了「三件非空 + pgdump/rdb 头部魔数 + tar 首块可读」，较弱
    sha-bad / bad  校验失败，不可用
    完成标记=否   上次传输被打断留下的半个目录，不可用

LEGEND

# 默认取「最新的完整备份」（清单里第一份可用的），不看它是手动触发还是定时任务触发的
LATEST=$(printf '%s' "$AVAILABLE" | awk '{print $1}')
[ -n "$LATEST" ] || die "没有任何一份可用备份（都缺完成标记或校验不过），先排查备份机"
[ -n "$WANT_SET" ] || WANT_SET="$LATEST"

if [ "$MODE" = "verify" ]; then
  say "只做校验，未改动任何数据"
  ok "可用备份：$AVAILABLE"
  ok "默认会选用最新一份：${WANT_SET}（指定别的：--set <时间戳>；真要回滚再加 --apply）"
  exit 0
fi

# ── 2. 回滚前确认 ─────────────────────────────────────────────────────────────
case " $AVAILABLE " in
  *" $WANT_SET "*) ;;
  *) die "$WANT_SET 不在可用备份列表里（未完成或校验不过），拒绝回滚" ;;
esac

say "2/4 即将用 $WANT_SET 回滚"
if [ "$DO_METADATA" -eq 1 ]; then
  META_LINE='停 Redis → 用 redis.rdb 覆盖 JuiceFS 元数据 → 起 Redis（最危险，但页面引用的文件 inode 只有它认得）'
else
  META_LINE='跳过 JuiceFS 元数据（未加 --restore-metadata，只换文件内容不换目录树）'
fi
cat <<EOF
  会按顺序执行：
    1) 停 worker / api
    2) $META_LINE
    3) 起 PostgreSQL → pg_restore 灌入 llmwiki.pgdump（--clean 会先删同名对象）
    4) raw/ wiki/ schema/ 换成备份内容（现有目录改名成 *.pre-restore-<时间戳> 留底）
  当前集群里的数据会被覆盖；可回退的只剩备份机上的 $WANT_SET 与改名后的 pre-restore 目录。
EOF
if [ "$ASSUME_YES" -ne 1 ]; then
  read -r -p "确认回滚？输入 yes 回车：" reply
  [ "$reply" = "yes" ] || { echo "已取消"; exit 0; }
fi

say "停 worker / api（先停写者）"
kubectl -n "$NS" scale statefulset/worker --replicas=0
kubectl -n "$NS" wait --for=delete pod/worker-0 --timeout=180s || warn "worker-0 未在 180s 内退出"
kubectl -n "$NS" scale deployment/api --replicas=0
kubectl -n "$NS" rollout status deployment/api --timeout=180s || true
ok "worker / api 已停"

# ── 3. 可选：恢复 JuiceFS 元数据（Redis）──────────────────────────────────────
if [ "$DO_METADATA" -eq 1 ]; then
  say "3/4 恢复 JuiceFS 元数据（Redis）—— 所有挂 $PVC_DATA 的 pod 都必须先停掉"
  MOUNTED=$(kubectl -n "$NS" get pods -o jsonpath='{range .items[*]}{.metadata.name}{" "}{range .spec.volumes[*]}{.persistentVolumeClaim.claimName}{" "}{end}{"\n"}{end}' | grep -c "$PVC_DATA" || true)
  [ "$MOUNTED" = "0" ] || die "还有 pod 挂着 ${PVC_DATA}（含没跑完的定时任务 pod），先停掉再恢复元数据"

  kubectl -n "$REDIS_NS" scale deployment/redis --replicas=0
  kubectl -n "$REDIS_NS" rollout status deployment/redis --timeout=180s || true
  ok "Redis 已停（它会先做最终落盘；旧 AOF/RDB 只改名留底，不删）"

  META_POD="llmwiki-restore-meta-$(date +%H%M%S)"
  META_TPL=$(cat <<'PODEOF'
apiVersion: v1
kind: Pod
metadata:
  name: __NAME__
  namespace: __NS__
spec:
  restartPolicy: Never
  nodeSelector:
    kubernetes.io/hostname: __NODE__
  imagePullSecrets:
    - name: harbor-registry-https
  containers:
    - name: meta
      image: __IMAGE__
      imagePullPolicy: IfNotPresent
      env:
        - name: REMOTE
          value: "__REMOTE__"
        - name: TS
          value: "__TS__"
      command: ["sh", "-c"]
      args:
        - |
          set -eu
          apk add --no-cache openssh-client >/dev/null 2>&1
          OPTS="-i /keys/id_ed25519 -o UserKnownHostsFile=/work/known_hosts -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=15"
          scp $OPTS "$REMOTE:llmwiki-backup/$TS/redis.rdb" /staging/redis.rdb
          [ "$(head -c 5 /staging/redis.rdb)" = REDIS ] || { echo "拉下来的不是合法 RDB" >&2; exit 1; }
          PRE="pre-restore-$(date +%Y%m%d-%H%M%S)"
          # appendonly yes 时 Redis 优先读 AOF：不把 appendonlydir 挪走，恢复的 dump.rdb 根本不生效
          if [ -e /redis-data/appendonlydir ]; then mv /redis-data/appendonlydir "/redis-data/appendonlydir.$PRE"; fi
          if [ -e /redis-data/dump.rdb ]; then mv /redis-data/dump.rdb "/redis-data/dump.rdb.$PRE"; fi
          cp /staging/redis.rdb /redis-data/dump.rdb
          ls -lh /redis-data
          echo META-OK
      volumeMounts:
        - name: sshkey
          mountPath: /keys
          readOnly: true
        - name: work
          mountPath: /work
        - name: staging
          mountPath: /staging
        - name: redis-data
          mountPath: /redis-data
  volumes:
    - name: sshkey
      secret:
        secretName: __SECRET__
        defaultMode: 0400
    - name: work
      emptyDir: {}
    - name: staging
      emptyDir: {}
    - name: redis-data
      hostPath:
        path: /data/redis
        type: DirectoryOrCreate
PODEOF
)
  META_YAML=$(render "$META_TPL" \
    NAME="$META_POD" NS="$NS" IMAGE="$ALPINE" REMOTE="$REMOTE" TS="$WANT_SET" \
    NODE="$REDIS_NODE" SECRET="$BACKUP_KEY_SECRET")

  META_OUT=$(run_pod "$META_POD" "$META_YAML" 600) || die "元数据覆盖失败，先别继续"
  printf '%s' "$META_OUT" | grep -q 'META-OK' || die "元数据覆盖未确认成功，先别继续"

  kubectl -n "$REDIS_NS" scale deployment/redis --replicas=1
  kubectl -n "$REDIS_NS" rollout status deployment/redis --timeout=300s || die "Redis 起不来"
  ok "Redis 已带新元数据启动（旧 AOF/RDB 留在 *.pre-restore-* 里）"
else
  say "3/4 已跳过 JuiceFS 元数据恢复（目录树保持现状，只换文件内容）"
fi

# ── 4. 起 PostgreSQL 并回滚内容（pg + JuiceFS 卷文件）──────────────────────────
say "4/4 起 PostgreSQL 并回滚内容（pg_restore + JuiceFS 卷文件）"
kubectl -n "$NS" scale statefulset/postgres --replicas=1
kubectl -n "$NS" rollout status statefulset/postgres --timeout=300s || die "PostgreSQL 起不来"

RESTORE_POD="llmwiki-restore-$(date +%H%M%S)"
RESTORE_TPL=$(cat <<'PODEOF'
apiVersion: v1
kind: Pod
metadata:
  name: __NAME__
  namespace: __NS__
spec:
  restartPolicy: Never
  imagePullSecrets:
    - name: harbor-registry-https
  containers:
    - name: restore
      image: __IMAGE__
      imagePullPolicy: IfNotPresent
      env:
        - name: REMOTE
          value: "__REMOTE__"
        - name: TS
          value: "__TS__"
        - name: DB_DSN
          valueFrom:
            secretKeyRef:
              name: llmwiki-secret
              key: DB_DSN
      command: ["sh", "-c"]
      args:
        - |
          set -eu
          apk add --no-cache openssh-client >/dev/null 2>&1
          OPTS="-i /keys/id_ed25519 -o UserKnownHostsFile=/work/known_hosts -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=15"
          D="llmwiki-backup/$TS"

          echo "—— 从备份机拉取三件套"
          scp $OPTS "$REMOTE:$D/juicefs-data.tgz" "$REMOTE:$D/llmwiki.pgdump" "$REMOTE:$D/redis.rdb" /staging/
          if scp $OPTS "$REMOTE:$D/MANIFEST.txt" /staging/ 2>/dev/null; then
            (cd /staging && (sha256sum -c MANIFEST.txt 2>/dev/null || shasum -a 256 -c MANIFEST.txt)) | tee /tmp/sha.txt
            [ "$(grep -c ': OK' /tmp/sha.txt)" = 3 ] || { echo "sha256 校验不过，拒绝回滚" >&2; exit 1; }
          else
            echo "（这份备份没有 MANIFEST.txt，跳过 sha256 校验，改用头部魔数）"
          fi
          [ "$(head -c 5 /staging/llmwiki.pgdump)" = PGDMP ] || { echo "pgdump 头部不是 PGDMP" >&2; exit 1; }
          [ "$(head -c 5 /staging/redis.rdb)" = REDIS ] || { echo "redis.rdb 头部不是 REDIS" >&2; exit 1; }
          tar tzf /staging/juicefs-data.tgz >/dev/null

          echo "—— 恢复 JuiceFS 卷内容（raw/ wiki/ schema/）"
          PRE="pre-restore-$(date +%Y%m%d-%H%M%S)"
          for d in raw wiki schema; do
            if [ -e "/data/$d" ]; then mv "/data/$d" "/data/$d.$PRE"; fi
          done
          tar xzf /staging/juicefs-data.tgz -C /data
          echo "  留底目录：/data/*.$PRE"

          echo "—— 恢复 PostgreSQL（pg_restore --clean）"
          for i in $(seq 1 60); do
            pg_isready -h postgres-svc -p 5432 -U llmwiki -d llmwiki >/dev/null 2>&1 && break
            sleep 5
          done
          if pg_restore --clean --if-exists --no-owner -d "$DB_DSN" /staging/llmwiki.pgdump; then
            echo "  pg_restore 完成"
          else
            echo "  ⚠️ pg_restore 有报错（owner/权限类告警常见），上文请人工过一眼" >&2
          fi
          echo RESTORE-OK
      volumeMounts:
        - name: sshkey
          mountPath: /keys
          readOnly: true
        - name: work
          mountPath: /work
        - name: staging
          mountPath: /staging
        - name: data
          mountPath: /data
  volumes:
    - name: sshkey
      secret:
        secretName: __SECRET__
        defaultMode: 0400
    - name: work
      emptyDir: {}
    - name: staging
      emptyDir:
        sizeLimit: 8Gi
    - name: data
      persistentVolumeClaim:
        claimName: __PVC__
PODEOF
)
RESTORE_YAML=$(render "$RESTORE_TPL" \
  NAME="$RESTORE_POD" NS="$NS" IMAGE="$POSTGRES_IMAGE" REMOTE="$REMOTE" TS="$WANT_SET" \
  SECRET="$BACKUP_KEY_SECRET" PVC="$PVC_DATA")

RESTORE_OUT=$(run_pod "$RESTORE_POD" "$RESTORE_YAML" "$RESTORE_TIMEOUT") \
  || die "回滚 pod 失败，检查上面的输出（现有数据已改名成 *.pre-restore-* 留在卷上，没丢）"
printf '%s' "$RESTORE_OUT" | grep -q 'RESTORE-OK' || die "回滚未确认成功，检查上面的输出"

cat <<EOF

$(printf '\033[1;32m')  ✅ 数据已从 $WANT_SET 回滚$(printf '\033[0m')
接下来把服务起回来（含 JuiceFS 挂载自检）：
    bash deploy/scripts/post-boot.sh
起完到前端点一遍（导入 / 检索 / 图谱）确认可用，再决定是否清掉卷上的 *.pre-restore-* 留底目录。
EOF