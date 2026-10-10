import { getConfig } from '../config';
import { closePool, pool } from '../db';
import { getLlmClient, isLlmUnavailableError } from '../llm';
import { createLogger } from '../logger';
import { processJob } from './ingest';
import { claimNextJob, markRetry, markWaitingForLlm, requeueStale, type ClaimedJob } from './queue';

/**
 * Ingest Worker 入口（设计文档 §5.4：StatefulSet 单副本串行；队列在 DB，可安全扩副本）。
 *
 * 结构：启动 requeueStale() 做崩溃恢复 → 启动 N 个「顺序轮询循环」
 * （claimNextJob → processJob，无任务则 sleep）。每个循环内部 try/catch，
 * 保证「单个任务失败」不会打死循环，也不会影响其它副本/循环。
 */

const log = createLogger({ mod: 'worker' });

/** 等待当前任务收尾的上限（k8s terminationGracePeriodSeconds=120，这里留 60s 给 closePool/退出）。 */
const DRAIN_TIMEOUT_MS = 60_000;
const DRAIN_POLL_MS = 200;

let stopping = false;
let activeJobs = 0;

/**
 * LLM 可达性闸门（全 worker 共享）。
 *
 * 初始乐观地视为可达：让第一条任务去暴露真实情况，比启动时先探测更省事——
 * 真的不可达时第一条任务会立刻拿到连接错误，随即置 false 并进入退避。
 */
let llmReachable = true;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runLoop(workerId: number): Promise<void> {
  const cfg = getConfig();
  const wlog = log.child({ worker: workerId });

  while (!stopping) {
    // LLM 闸门：推理服务不可达时不认领任何任务，job 一律留在 pending。
    // 按 llmProbeIntervalMs 退避重探，探测到恢复后自动继续消费——
    // 这样停机期间不会把整批任务打成 failed，也不需要人工重新拉起。
    if (!llmReachable) {
      await sleep(cfg.ingest.llmProbeIntervalMs);
      if (stopping) break;
      if (await getLlmClient().ping()) {
        llmReachable = true;
        wlog.info('llm reachable again; resuming job consumption');
      }
      continue;
    }

    let job: ClaimedJob | null = null;
    try {
      job = await claimNextJob();
    } catch (err) {
      // DB 抖动/连接中断：只记日志等下一轮，不能因为一次取任务失败就退出进程
      wlog.error('claimNextJob failed', { err: String(err) });
      await sleep(cfg.ingest.pollIntervalMs);
      continue;
    }

    if (!job) {
      await sleep(cfg.ingest.pollIntervalMs);
      continue;
    }

    activeJobs += 1;
    try {
      await processJob(job);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isLlmUnavailableError(err)) {
        // LLM 不可达：这是推理服务的问题，不是任务本身的问题。
        // 退回 pending 且**不递增 retries**，同时拉下闸门，避免停机期间把整批任务打成 failed。
        llmReachable = false;
        try {
          await markWaitingForLlm(job.id, `等待 LLM 恢复：${message}`);
          await pool.query(`UPDATE sources SET status = 'pending' WHERE id = $1`, [job.source.id]);
          wlog.warn('llm unavailable; job returned to pending (retry not consumed)', {
            job: job.id,
            err: message,
          });
        } catch (updateErr) {
          wlog.error('failed to record llm-unavailable state', { job: job.id, err: String(updateErr) });
        }
      } else {
        // 失败收尾：job 状态（还可重试 → pending，用尽次数 → failed）+ 来源状态
        const nextState: 'pending' | 'failed' =
          job.retries + 1 < cfg.ingest.retryMax ? 'pending' : 'failed';
        try {
          await markRetry(job.id, message, nextState);
          await pool.query(`UPDATE sources SET status = $2 WHERE id = $1`, [
            job.source.id,
            nextState === 'failed' ? 'failed' : 'pending',
          ]);
          wlog.error('job failed', {
            job: job.id,
            retries: job.retries + 1,
            nextState,
            err: message,
          });
        } catch (updateErr) {
          // 连失败状态都写不进去（多为 DB 不可用）：只记日志，继续循环
          wlog.error('failed to record job failure', { job: job.id, err: String(updateErr) });
        }
      }
    } finally {
      activeJobs -= 1;
    }
  }

  wlog.info('polling loop exited');
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info('shutdown signal received, draining current job', { signal, activeJobs });

  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  while (activeJobs > 0 && Date.now() < deadline) {
    await sleep(DRAIN_POLL_MS);
  }
  if (activeJobs > 0) {
    // 超时：直接退出。残留的 running job 会在下次启动 requeueStale() 时被恢复
    log.warn('drain timeout, exiting with job still running', { activeJobs });
  }
  await closePool().catch((err) => log.warn('closePool failed', { err: String(err) }));
  log.info('worker stopped');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
// 未捕获异常/未处理 rejection 只记日志，不主动退出：worker 应尽力存活并继续消费队列
process.on('uncaughtException', (err) =>
  log.error('uncaughtException', { err: String(err), stack: err.stack }),
);
process.on('unhandledRejection', (reason) =>
  log.error('unhandledRejection', { err: String(reason) }),
);

async function main(): Promise<void> {
  const cfg = getConfig();
  log.info('ingest worker starting', {
    llmBaseUrl: cfg.llm.baseUrl,
    chatModel: cfg.llm.chatModel,
    ingestModel: cfg.llm.ingestModel,
    rawRoot: cfg.storage.rawRoot,
    wikiRoot: cfg.storage.wikiRoot,
    schemaRoot: cfg.storage.schemaRoot,
    concurrency: cfg.ingest.concurrency,
    pollIntervalMs: cfg.ingest.pollIntervalMs,
    retryMax: cfg.ingest.retryMax,
    incrementalCache: cfg.ingest.incrementalCache,
    llmProbeIntervalMs: cfg.ingest.llmProbeIntervalMs,
  });

  // 崩溃恢复：把上次进程残留的 running 任务放回队列
  const recovered = await requeueStale();
  log.info('crash recovery done', { requeued: recovered });

  const loops: Array<Promise<void>> = [];
  for (let i = 0; i < Math.max(1, cfg.ingest.concurrency); i += 1) {
    loops.push(runLoop(i));
  }
  await Promise.all(loops);
}

main().catch((err) => {
  log.error('worker exited with fatal error', {
    err: String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  void closePool().finally(() => process.exit(1));
});