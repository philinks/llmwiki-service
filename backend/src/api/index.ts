import express, { type NextFunction, type Request, type Response } from 'express';
import { getConfig } from '../config';
import { closePool } from '../db';
import { createLogger } from '../logger';
import { chatRouter } from './routes/chat';
import { healthRouter } from './routes/health';
import { ingestRouter } from './routes/ingest';
import { pagesRouter } from './routes/pages';
import { projectsRouter } from './routes/projects';
import { searchRouter } from './routes/search';
import { statsRouter } from './routes/stats';

/**
 * API 服务入口（设计文档 §3.1 / §5.1）：无状态 REST + SSE，可多副本。
 * 这里只做装配：JSON 解析、结构化访问日志、路由挂载、统一错误处理、优雅退出；
 * 业务逻辑都在 src/api/routes/* 内。
 */

const log = createLogger({ mod: 'api' });
const app = express();

app.use(express.json({ limit: '1mb' }));

// 结构化访问日志（JSON 到 stdout，供 Loki/EFK 采集）
app.use((req: Request, res: Response, next: NextFunction) => {
  const startedAt = Date.now();
  res.on('finish', () => {
    log.info('http', {
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      ms: Date.now() - startedAt,
    });
  });
  next();
});

app.use('/api', healthRouter);
app.use('/api', projectsRouter);
app.use('/api', ingestRouter);
app.use('/api', pagesRouter);
app.use('/api', searchRouter);
app.use('/api', statsRouter);
app.use('/api', chatRouter);

// 未命中任何路由
app.use((req: Request, res: Response) => {
  res.status(404).json({ error: { message: `not found: ${req.method} ${req.path}` } });
});

// 统一错误处理：响应体固定为 { error: { message } }，5xx 记 error 日志
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const message = err instanceof Error ? err.message : 'internal error';
  log.error('request failed', { method: req.method, path: req.originalUrl, err: message });
  if (res.headersSent) {
    // SSE 等已建流的响应无法再改状态码，直接结束
    res.end();
    return;
  }
  res.status(500).json({ error: { message } });
});

const { port } = getConfig().api;
const server = app.listen(port, () => {
  log.info('api listening', { port, llmBaseUrl: getConfig().llm.baseUrl });
});

let shuttingDown = false;

/** SIGTERM 优雅退出：停止收新连接 → 关连接池；超时兜底强退（k8s 有 terminationGracePeriod）。 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutdown begin', { signal });

  const drained = new Promise<void>((resolve) => server.close(() => resolve()));
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref());
  await Promise.race([drained, timeout]);

  await closePool().catch((err: unknown) => log.error('close pool failed', { err: String(err) }));
  log.info('shutdown done', { signal });
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));