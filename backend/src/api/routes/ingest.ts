import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, normalize } from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { getConfig } from '../../config';
import { query, queryOne, withTransaction } from '../../db';
import { createLogger } from '../../logger';
import { resolveProjectId } from './health';

/** 来源上传 + ingest job 队列相关路由（设计文档 §3.2 ingest 流）。 */

export const ingestRouter = Router();

const log = createLogger({ mod: 'api.ingest' });

/** 单文件上限 100MB；memoryStorage 便于先算 sha256 再落盘，避免留下半截文件。 */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES } });

/** 从 query/body 取字符串字段（空串按未提供处理）。 */
function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** 解析 limit，非法或越界时回落到 fallback。 */
function asLimit(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

/**
 * 修正 multipart 文件名编码。
 *
 * multer 1.x 构造 busboy 时没传 defParamCharset，busboy 便用 nullDecoder 完全不解码，
 * 于是 Content-Disposition 里 UTF-8 的文件名被按 latin1 逐字节映射，中文名变成
 * `超节点.pdf` → `è¶\x85è\x8a\x82ç\x82¹.pdf` 这种乱码。
 *
 * 修法是把这个「latin1 字符串」还原成原始字节再按 UTF-8 解一次。两道保护：
 *  - 只有出现 U+0080~U+00FF 才可能是被误解码的 UTF-8，纯 ASCII 直接放行；
 *  - 解出来含替换符 U+FFFD 说明它本来就是正常的名字（例如已经带 é），保留原值。
 */
function decodeUploadName(name: string): string {
  if (!/[\u0080-\u00ff]/.test(name)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? name : decoded;
}

/**
 * 相对路径校验：拒绝绝对路径与含 `..` 的路径，防止写到 rawRoot 之外。
 * 合法则返回规范化后的相对路径，否则返回 null（由调用方回 400）。
 */
function safeRelativePath(input: string): string | null {
  const raw = input.trim().replace(/\\/g, '/');
  if (raw === '' || isAbsolute(raw) || /^[a-zA-Z]:\//.test(raw)) return null;
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  const rel = parts.join('/');
  // 兜底：规范化后若仍以 .. 开头说明试图穿越
  return normalize(rel).startsWith('..') ? null : rel;
}

/** 按扩展名推断 sources.doc_type。 */
function docTypeOf(fileName: string): string {
  switch (extname(fileName).toLowerCase()) {
    case '.pdf':
      return 'pdf';
    case '.md':
    case '.markdown':
      return 'md';
    case '.txt':
      return 'txt';
    case '.doc':
    case '.docx':
      return 'docx';
    case '.xls':
    case '.xlsx':
    case '.csv':
      return 'xlsx';
    default:
      return 'other';
  }
}

/** job id 是 BIGSERIAL，非数字直接 400，避免把脏参数丢给 DB。 */
function asJobId(value: string | undefined): string | null {
  return value !== undefined && /^\d+$/.test(value) ? value : null;
}

interface SourceListRow {
  id: string;
  path: string;
  doc_type: string | null;
  status: string;
  size_bytes: string | null;
  created_at: Date;
}

interface JobListRow {
  id: string;
  source_id: string;
  state: string;
  retries: number;
  progress: number;
  message: string | null;
  error: string | null;
  source_path: string;
  updated_at: Date;
}

/**
 * POST /api/sources —— multipart 上传原始材料：
 * 校验路径 → 落盘 raw/sources（不可变）→ sources upsert → 入队 ingest_jobs。
 */
ingestRouter.post(
  '/sources',
  (req: Request, res: Response, next: NextFunction) => {
    upload.single('file')(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      // 上传类错误回 4xx，不落到统一错误处理（那里统一按 5xx 记日志）
      const tooLarge = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
      const message = err instanceof Error ? err.message : 'upload failed';
      log.warn('upload rejected', { err: message });
      res.status(tooLarge ? 413 : 400).json({ error: { message } });
    });
  },
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: { message: 'file is required (multipart field "file")' } });
        return;
      }

      const body = req.body as Record<string, unknown>;
      const projectName = asString(body.project) ?? 'default';
      const relPath = safeRelativePath(asString(body.path) ?? decodeUploadName(file.originalname));
      if (!relPath) {
        res.status(400).json({ error: { message: 'invalid path: must be relative and must not contain ".."' } });
        return;
      }

      const projectId = await resolveProjectId(projectName);
      if (!projectId) {
        res.status(404).json({ error: { message: `project not found: ${projectName}` } });
        return;
      }

      // 1) 原始来源落盘（raw/sources 只读参与 ingest，永不改写）
      const absPath = join(getConfig().storage.rawRoot, relPath);
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, file.buffer);

      // 2) 元数据 upsert：同 project 同 path 视为同一来源，sha256 供增量判断
      const sha256 = createHash('sha256').update(file.buffer).digest('hex');
      const docType = docTypeOf(relPath);
      const created = await withTransaction(async (client) => {
        const source = await client.query<{ id: string }>(
          `INSERT INTO sources (project_id, path, doc_type, sha256, size_bytes, status)
                VALUES ($1, $2, $3, $4, $5, 'pending')
           ON CONFLICT (project_id, path) DO UPDATE
                  SET doc_type = EXCLUDED.doc_type,
                      sha256 = EXCLUDED.sha256,
                      size_bytes = EXCLUDED.size_bytes,
                      status = 'pending'
             RETURNING id`,
          [projectId, relPath, docType, sha256, file.size],
        );
        const sourceId = source.rows[0]?.id;
        if (!sourceId) throw new Error('insert source returned no row');

        const job = await client.query<{ id: string }>(
          'INSERT INTO ingest_jobs (source_id) VALUES ($1) RETURNING id',
          [sourceId],
        );
        const jobId = job.rows[0]?.id;
        if (!jobId) throw new Error('insert ingest_job returned no row');

        return { sourceId, jobId };
      });

      log.info('source uploaded', { sourceId: created.sourceId, jobId: created.jobId, path: relPath });
      res.status(201).json({ sourceId: created.sourceId, jobId: created.jobId, path: relPath });
    } catch (err) {
      next(err);
    }
  },
);

/** GET /api/sources?project=default&limit=100 */
ingestRouter.get('/sources', async (req, res, next) => {
  try {
    const projectName = asString(req.query.project) ?? 'default';
    const limit = asLimit(req.query.limit, 100, 500);

    const projectId = await resolveProjectId(projectName);
    if (!projectId) {
      res.status(404).json({ error: { message: `project not found: ${projectName}` } });
      return;
    }

    const rows = await query<SourceListRow>(
      `SELECT id, path, doc_type, status, size_bytes, created_at
         FROM sources
        WHERE project_id = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [projectId, limit],
    );

    res.json(
      rows.map((r) => ({
        id: r.id,
        path: r.path,
        docType: r.doc_type,
        status: r.status,
        // BIGINT 经 pg 返回字符串，转数字方便前端展示
        sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
        createdAt: r.created_at,
      })),
    );
  } catch (err) {
    next(err);
  }
});

/** GET /api/jobs?project=default&limit=50 —— ingest 队列进度（join sources 取来源路径）。 */
ingestRouter.get('/jobs', async (req, res, next) => {
  try {
    const projectName = asString(req.query.project) ?? 'default';
    const limit = asLimit(req.query.limit, 50, 500);

    const projectId = await resolveProjectId(projectName);
    if (!projectId) {
      res.status(404).json({ error: { message: `project not found: ${projectName}` } });
      return;
    }

    const rows = await query<JobListRow>(
      `SELECT j.id, j.source_id, j.state, j.retries, j.progress, j.message, j.error,
              s.path AS source_path, j.updated_at
         FROM ingest_jobs j
         JOIN sources s ON s.id = j.source_id
        WHERE s.project_id = $1
        ORDER BY j.created_at DESC
        LIMIT $2`,
      [projectId, limit],
    );

    res.json(
      rows.map((r) => ({
        id: r.id,
        sourceId: r.source_id,
        state: r.state,
        retries: r.retries,
        progress: r.progress,
        message: r.message,
        error: r.error,
        sourcePath: r.source_path,
        updatedAt: r.updated_at,
      })),
    );
  } catch (err) {
    next(err);
  }
});

/** POST /api/jobs/:id/retry —— 仅 failed / cancelled 可重放；其余状态 409。 */
ingestRouter.post('/jobs/:id/retry', async (req, res, next) => {
  try {
    const id = asJobId(req.params.id);
    if (!id) {
      res.status(400).json({ error: { message: 'invalid job id' } });
      return;
    }

    const row = await queryOne<{ id: string }>(
      `UPDATE ingest_jobs
          SET state = 'pending', retries = 0, error = NULL, progress = 0, message = NULL, updated_at = now()
        WHERE id = $1 AND state IN ('failed', 'cancelled')
    RETURNING id`,
      [id],
    );
    if (!row) {
      res.status(409).json({ error: { message: 'job is not retryable: only failed/cancelled jobs can be retried' } });
      return;
    }

    log.info('job retried', { jobId: id });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** POST /api/jobs/:id/cancel —— 仅 pending / running 可取消；其余状态 409。 */
ingestRouter.post('/jobs/:id/cancel', async (req, res, next) => {
  try {
    const id = asJobId(req.params.id);
    if (!id) {
      res.status(400).json({ error: { message: 'invalid job id' } });
      return;
    }

    const row = await queryOne<{ id: string }>(
      `UPDATE ingest_jobs
          SET state = 'cancelled', updated_at = now()
        WHERE id = $1 AND state IN ('pending', 'running')
    RETURNING id`,
      [id],
    );
    if (!row) {
      res.status(409).json({ error: { message: 'job is not cancellable: only pending/running jobs can be cancelled' } });
      return;
    }

    log.info('job cancelled', { jobId: id });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});