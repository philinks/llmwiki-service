import { pool, query } from '../db';
import { createLogger } from '../logger';
import type { IngestJobRow, SourceRow } from '../types';

/**
 * 持久化 ingest 队列（PostgreSQL 实现，设计文档 §2.2「持久化 ingest 队列」/ §5.4）。
 *
 * 核心：取任务用 `FOR UPDATE ... SKIP LOCKED`，因此即使 worker 扩到多副本，
 * 每个 job 也只会被一个副本拿到（不引入 Redis/BullMQ，队列即 DB 表）。
 * 崩溃恢复：worker 重启时把残留的 running 任务 requeue 回 pending。
 */

const log = createLogger({ mod: 'worker', sub: 'queue' });

export interface ClaimedJob extends IngestJobRow {
  source: SourceRow;
}

/** 单条 SQL 完成「抢一条 pending 任务 + 带上 source 信息」，避免两步之间的竞态。 */
const CLAIM_SQL = `
  WITH claimed AS (
    UPDATE ingest_jobs
       SET state = 'running', progress = 5, message = 'claimed', updated_at = now()
     WHERE id = (
       SELECT id FROM ingest_jobs
        WHERE state = 'pending'
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
    RETURNING *
  )
  SELECT c.id, c.source_id, c.state, c.retries, c.progress, c.message, c.error,
         s.id           AS s_id,
         s.project_id   AS s_project_id,
         s.path         AS s_path,
         s.doc_type     AS s_doc_type,
         s.sha256       AS s_sha256,
         s.ingested_sha256 AS s_ingested_sha256,
         s.size_bytes   AS s_size_bytes,
         s.status       AS s_status
    FROM claimed c
    JOIN sources s ON s.id = c.source_id`;

/** pg 的行类型用 type 别名（而非 interface），才能满足 QueryResultRow 的隐式索引签名约束。 */
type ClaimedRow = {
  id: string;
  source_id: string;
  state: IngestJobRow['state'];
  retries: number;
  progress: number;
  message: string | null;
  error: string | null;
  s_id: string;
  s_project_id: string;
  s_path: string;
  s_doc_type: string | null;
  s_sha256: string | null;
  s_ingested_sha256: string | null;
  s_size_bytes: string | null;
  s_status: string;
};

export async function claimNextJob(): Promise<ClaimedJob | null> {
  const rows = await query<ClaimedRow>(CLAIM_SQL);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    source_id: row.source_id,
    state: row.state,
    retries: row.retries,
    progress: row.progress,
    message: row.message,
    error: row.error,
    source: {
      id: row.s_id,
      project_id: row.s_project_id,
      path: row.s_path,
      doc_type: row.s_doc_type,
      sha256: row.s_sha256,
      ingested_sha256: row.s_ingested_sha256,
      size_bytes: row.s_size_bytes,
      status: row.s_status,
    },
  };
}

export async function markProgress(jobId: string, progress: number, message: string): Promise<void> {
  await query(
    `UPDATE ingest_jobs
        SET progress = $2, message = $3, updated_at = now()
      WHERE id = $1`,
    [jobId, progress, message],
  );
}

export async function markDone(jobId: string, message = 'done'): Promise<void> {
  await query(
    `UPDATE ingest_jobs
        SET state = 'done', progress = 100, message = $2, error = NULL, updated_at = now()
      WHERE id = $1`,
    [jobId, message],
  );
}

/**
 * 记录一次失败：retries+1、写入 error。
 * nextState = 'pending' 表示还可重试（进度归零，等待下一轮），'failed' 表示已用尽重试次数。
 */
export async function markRetry(
  jobId: string,
  error: string,
  nextState: 'pending' | 'failed',
): Promise<void> {
  await query(
    `UPDATE ingest_jobs
        SET retries = retries + 1,
            state = $2,
            error = $3,
            progress = CASE WHEN $2 = 'pending' THEN 0 ELSE progress END,
            updated_at = now()
      WHERE id = $1`,
    [jobId, nextState, error.slice(0, 2000)],
  );
}

/**
 * LLM 不可达时的「等待」收尾：把 job 退回 pending，但**不递增 retries**。
 *
 * 与 markRetry 的区别正是用户要求的那条语义：推理服务停机不是这条任务自己的错，
 * 消耗重试次数会让整批任务在 LLM 恢复前就被判成 failed 而永久搁置。
 * 这里只写 message（前端可见「等待 LLM 恢复」），不清 error，保留上一次真实失败的信息。
 */
export async function markWaitingForLlm(jobId: string, message: string): Promise<void> {
  await query(
    `UPDATE ingest_jobs
        SET state = 'pending', progress = 0, message = $2, updated_at = now()
      WHERE id = $1`,
    [jobId, message.slice(0, 500)],
  );
}

/**
 * 崩溃恢复：上次进程被 kill 时会有 job 卡在 running（DB 队列不会自己回收），
 * 这里统一置回 pending，由后续轮询重新消费。返回被恢复的条数。
 */
export async function requeueStale(): Promise<number> {
  const res = await pool.query(
    `UPDATE ingest_jobs
        SET state = 'pending', progress = 0, message = $1, updated_at = now()
      WHERE state = 'running'`,
    ['requeued after worker restart'],
  );
  const count = res.rowCount ?? 0;
  if (count > 0) log.warn('requeued stale running jobs', { count });
  return count;
}