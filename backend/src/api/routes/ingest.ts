import { createHash } from 'node:crypto';
import { mkdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { ARTICLE_ASSETS_MANIFEST, articleAssetsDir } from '../../articleAssets';
import { query, queryOne, withTransaction } from '../../db';
import { createLogger } from '../../logger';
import { projectRawRoot, projectWikiRoot } from '../../storagePaths';
import { rebuildProjectCommunities } from '../../worker/community-rebuild';
import { detectDocType, resolveWithinRoot } from '../../worker/extract';
import { ASSET_DIR } from '../../worker/wikiStore';
import {
  ArticleFetchError,
  articlePath,
  fetchArticle,
  pdfArticlePath,
  type FetchedArticle,
  type FetchedImage,
} from '../fetchArticle';
import { requireProjectId } from './health';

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
  origin_url: string | null;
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

interface QueuedSource {
  sourceId: string;
  jobId: string;
  path: string;
}

/**
 * 原始材料落盘 + sources upsert + 入队 ingest_jobs（文件上传与 URL 导入共用）。
 *
 * 顺序刻意是「先落盘、再写 DB」：最坏只留下一个没被引用的文件，
 * 反之则会出现「DB 有来源、磁盘无材料」，ingest 必然失败且无法自愈。
 */
async function persistSource(opts: {
  projectId: string;
  relPath: string;
  docType: string;
  content: Buffer;
  originUrl?: string | null;
  /** 正文内嵌的插图（URL 导入的网页文章），与正文一起作为原始材料落盘。 */
  images?: FetchedImage[];
}): Promise<QueuedSource> {
  // 1) 原始来源落盘（raw/sources 只读参与 ingest，永不改写）
  //    按领域 id 分目录：两个领域下同名文件是合法且常见的，平铺会互相覆盖
  const absPath = resolveWithinRoot(projectRawRoot(opts.projectId), opts.relPath);
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, opts.content);

  // 1b) 插图旁挂在正文同级目录（见 articleAssets.ts）。先清空再写：
  //     同一篇文章重新导入时旧图已被新内容取代，留着会成为没人引用的垃圾。
  //     清单最后写 —— worker 读不到清单只会当作「这篇文章没有插图」，不会读到半截目录。
  if (opts.images && opts.images.length > 0) {
    const dir = articleAssetsDir(absPath);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    for (const image of opts.images) {
      await writeFile(join(dir, image.file), image.data);
    }
    await writeFile(
      join(dir, ARTICLE_ASSETS_MANIFEST),
      JSON.stringify(opts.images.map(({ file, near }) => ({ file, near }))),
      'utf8',
    );
  }

  // 2) 元数据 upsert：同 project 同 path 视为同一来源，sha256 供增量判断。
  //    origin_url 用 COALESCE：文件上传不传该字段时保留已有值（URL 导入过的来源再被覆盖上传也不会丢链接）。
  const sha256 = createHash('sha256').update(opts.content).digest('hex');
  const created = await withTransaction(async (client) => {
    const source = await client.query<{ id: string }>(
      `INSERT INTO sources (project_id, path, doc_type, sha256, size_bytes, status, origin_url)
            VALUES ($1, $2, $3, $4, $5, 'pending', $6)
       ON CONFLICT (project_id, path) DO UPDATE
              SET doc_type = EXCLUDED.doc_type,
                  sha256 = EXCLUDED.sha256,
                  size_bytes = EXCLUDED.size_bytes,
                  status = 'pending',
                  origin_url = COALESCE(EXCLUDED.origin_url, sources.origin_url)
         RETURNING id`,
      [opts.projectId, opts.relPath, opts.docType, sha256, opts.content.byteLength, opts.originUrl ?? null],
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

  return { ...created, path: opts.relPath };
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
      const relPath = safeRelativePath(asString(body.path) ?? decodeUploadName(file.originalname));
      if (!relPath) {
        res.status(400).json({ error: { message: 'invalid path: must be relative and must not contain ".."' } });
        return;
      }

      // 上传必须落到具体领域：来源与页面都按 project_id 归属，跨领域视图下无从下手
      const projectId = await requireProjectId(asString(body.project), res);
      if (!projectId) return;

      const created = await persistSource({
        projectId,
        relPath,
        // 类型判断复用 worker 的 detectDocType：两处各写一份必然会在新增格式时漏改
        docType: detectDocType(relPath),
        content: file.buffer,
      });

      log.info('source uploaded', { sourceId: created.sourceId, jobId: created.jobId, path: relPath });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * 同名路径已被别的来源占用时，用 URL 哈希补后缀，避免两篇文章互相覆盖。
 * 同一 URL 重复导入走原路径（视为同一来源，交给增量缓存判断是否需要重跑）。
 */
async function resolveUrlPath(projectId: string, basePath: string, url: string): Promise<string> {
  const existing = await queryOne<{ origin_url: string | null }>(
    'SELECT origin_url FROM sources WHERE project_id = $1 AND path = $2',
    [projectId, basePath],
  );
  if (!existing || existing.origin_url === url) return basePath;
  const suffix = createHash('sha256').update(url).digest('hex').slice(0, 6);
  // URL 导入有两种落盘形态（网页 .md / 直链 PDF），后缀要跟着原扩展名走，不能写死 .md
  return basePath.replace(/\.(md|pdf)$/i, `-${suffix}.$1`);
}

/**
 * POST /api/sources/url —— 粘贴 URL 导入：
 * 服务端抓取网页 → 正文转 Markdown 落到 raw/sources → 复用文件上传那条 ingest 链路（worker 无需改动）。
 * 链接本身就是 PDF（如 arXiv 的 /pdf/xxxx）时，直接保存原始 PDF 字节，走 worker 已有的 PDF 解析。
 * body: { url, project?, path? }
 */
ingestRouter.post('/sources/url', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = req.body as Record<string, unknown>;
    const rawUrl = asString(body.url);
    if (!rawUrl) {
      res.status(400).json({ error: { message: 'url is required' } });
      return;
    }

    const projectId = await requireProjectId(asString(body.project), res);
    if (!projectId) return;

    // 抓取失败都是可解释的（超时/403/内网地址/正文过短），按 4xx 直接回给用户
    let article: FetchedArticle;
    try {
      article = await fetchArticle(rawUrl);
    } catch (err) {
      if (err instanceof ArticleFetchError) {
        log.warn('url import rejected', { url: rawUrl, err: err.message });
        res.status(err.status).json({ error: { message: err.message } });
        return;
      }
      throw err;
    }

    const provided = asString(body.path);
    let relPath: string;
    if (provided) {
      const safe = safeRelativePath(provided);
      if (!safe) {
        res.status(400).json({ error: { message: 'invalid path: must be relative and must not contain ".."' } });
        return;
      }
      relPath = safe;
    } else {
      const basePath = article.kind === 'pdf'
        ? pdfArticlePath(article.url, article.title)
        : articlePath(article.url, article.title);
      relPath = await resolveUrlPath(projectId, basePath, article.url);
    }

    // PDF 直链与上传 PDF 等价：原样落盘，交给 worker 的 PDF 抽取/OCR 链路；
    // 网页则落 Markdown，插图旁挂在正文旁。
    const created = await persistSource({
      projectId,
      relPath,
      docType: article.kind === 'pdf' ? 'pdf' : 'md',
      content: article.kind === 'pdf' ? article.data : Buffer.from(article.markdown, 'utf8'),
      originUrl: article.url,
      images: article.kind === 'pdf' ? [] : article.images,
    });

    log.info('source imported from url', {
      sourceId: created.sourceId,
      jobId: created.jobId,
      path: relPath,
      url: article.url,
      kind: article.kind,
      images: article.kind === 'pdf' ? 0 : article.images.length,
      bytes: article.kind === 'pdf' ? article.bytes : undefined,
    });
    res.status(201).json({ ...created, title: article.title, url: article.url });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/sources?project=default&limit=100
 *
 * 上限放到 5000：前端的「源文件」列表要一次取全整个领域的来源（光互联已有 983 个），
 * 500 会把一半文件悄悄截掉。来源行很轻（约 200 字节），一次取几千条仍是百 KB 量级。
 */
ingestRouter.get('/sources', async (req, res, next) => {
  try {
    const limit = asLimit(req.query.limit, 100, 5000);

    const projectId = await requireProjectId(asString(req.query.project), res);
    if (!projectId) return;

    const rows = await query<SourceListRow>(
      `SELECT id, path, doc_type, status, size_bytes, origin_url, created_at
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
        // 仅 URL 导入的来源非空，前端据此渲染可点击的原文链接
        originUrl: r.origin_url,
        createdAt: r.created_at,
      })),
    );
  } catch (err) {
    next(err);
  }
});

/**
 * 浏览器能安全内联渲染的原始来源类型；其余一律按附件下载。
 *
 * 内联白名单必须显式列：raw 目录里放的是用户上传的文件，若把 .html/.svg 按原类型内联返回，
 * 就等于在本站源上托管了任意脚本（存储型 XSS）。其余格式浏览器本来也只能下载。
 */
const INLINE_RAW_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * GET /api/sources/:id/file —— 取原始来源文件本身（wiki 页「来源追溯」的落点）。
 *
 * 追溯的目标是「原文」，不是某个 wiki 页：早前前端拿 sources.path（如 65页PPT….pdf）
 * 去当 wiki 页路径打开，必然 404 page not found。
 */
ingestRouter.get('/sources/:id/file', async (req, res, next) => {
  try {
    const id = req.params.id ?? '';
    if (!UUID_RE.test(id)) {
      res.status(400).json({ error: { message: 'invalid source id' } });
      return;
    }

    const row = await queryOne<{ path: string; project_id: string }>(
      'SELECT path, project_id FROM sources WHERE id = $1',
      [id],
    );
    if (!row) {
      res.status(404).json({ error: { message: `source not found: ${id}` } });
      return;
    }

    // path 来自 DB，但仍按防穿越解析一次：DB 被写入过异常路径时不该读出任意外面的文件
    const abs = resolveWithinRoot(projectRawRoot(row.project_id), row.path);
    const info = await stat(abs).catch(() => null);
    if (!info?.isFile()) {
      res.status(404).json({ error: { message: `原始文件不存在：${row.path}` } });
      return;
    }

    const ext = extname(row.path).slice(1).toLowerCase();
    const inlineType = INLINE_RAW_TYPES[ext];
    // 中文文件名必须用 RFC 5987 的 filename*，否则 header 里的非 ASCII 会乱码
    const name = encodeURIComponent(basename(row.path));
    res.setHeader(
      'Content-Disposition',
      `${inlineType ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`,
    );
    res.type(inlineType ?? 'application/octet-stream');
    res.sendFile(abs, (err) => {
      // 头已发出时 sendFile 的回调仍可能被调用，交给 express 默认处理
      if (err) next(err);
    });
  } catch (err) {
    next(err);
  }
});

/** GET /api/jobs?project=default&limit=50 —— ingest 队列进度（join sources 取来源路径）。 */
ingestRouter.get('/jobs', async (req, res, next) => {
  try {
    const limit = asLimit(req.query.limit, 50, 500);

    const projectId = await requireProjectId(asString(req.query.project), res);
    if (!projectId) return;

    // running 必须置顶：worker 是「最旧优先」claim（见 worker/queue.ts 的 CLAIM_SQL），
    // 而这里只取最新 limit 条 —— 两者方向相反时，唯一在跑的任务（最旧的那个）
    // 会被一堆更新的 pending 挤出窗口，界面看起来就变成「全是排队中」。
    const rows = await query<JobListRow>(
      `SELECT j.id, j.source_id, j.state, j.retries, j.progress, j.message, j.error,
              s.path AS source_path, j.updated_at
         FROM ingest_jobs j
         JOIN sources s ON s.id = j.source_id
        WHERE s.project_id = $1
        ORDER BY (j.state = 'running') DESC, j.created_at DESC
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

/** 只有终态任务可删除：pending/running 时 worker 可能正在写页面，删来源会让它的写入失败。 */
const DELETABLE_STATES = new Set(['done', 'failed', 'cancelled']);

interface JobSourceRow {
  state: string;
  source_id: string;
  project_id: string;
  path: string;
}

/**
 * 尽力删除文件：ENOENT（页面只存在于 DB、文件早已不在）与权限问题都不该让整单失败，
 * 因为此时 DB 已经删干净了，只剩一个没人引用的孤儿文件（无害）。
 */
async function removeQuietly(absPath: string): Promise<boolean> {
  try {
    await unlink(absPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('delete file failed', { path: absPath, err: String(err) });
    }
    return false;
  }
}

/**
 * DELETE /api/jobs/:id —— 删除任务，并连带删除该来源、该来源产出的全部 wiki 页面及磁盘文件。
 *
 * DB 与文件必须一起删：只删 DB 会留下没人引用的文件，只删文件则页面读出来是空的。
 * 顺序是先 DB（事务内）再文件 —— 中途失败只留孤儿文件，不会出现「有记录没内容」。
 * 页面行删除会级联清掉 wiki_links 与 wiki_communities；其它页面里指向这些页面的 [[wikilink]]
 * 会变成未解析的普通文本（图谱与引用不报错，只是不再可跳转）。
 */
ingestRouter.delete('/jobs/:id', async (req, res, next) => {
  try {
    const id = asJobId(req.params.id);
    if (!id) {
      res.status(400).json({ error: { message: 'invalid job id' } });
      return;
    }

    const job = await queryOne<JobSourceRow>(
      `SELECT j.state, s.id AS source_id, s.project_id, s.path
         FROM ingest_jobs j
         JOIN sources s ON s.id = j.source_id
        WHERE j.id = $1`,
      [id],
    );
    if (!job) {
      res.status(404).json({ error: { message: `job not found: ${id}` } });
      return;
    }
    if (!DELETABLE_STATES.has(job.state)) {
      res.status(409).json({
        error: { message: `任务正在${job.state === 'running' ? '处理中' : '排队'}，请先取消并等它结束再删除` },
      });
      return;
    }

    // 先取页面路径：落盘文件要靠它删；随后删页面行会级联清掉 links / communities
    const pages = await query<{ path: string }>(`SELECT path FROM wiki_pages WHERE source_id = $1`, [
      job.source_id,
    ]);
    await withTransaction(async (client) => {
      await client.query(`DELETE FROM wiki_pages WHERE source_id = $1`, [job.source_id]);
      // sources 上的 ingest_jobs 是 ON DELETE CASCADE，该来源的其它历史任务会一起消失
      await client.query(`DELETE FROM sources WHERE id = $1`, [job.source_id]);
    });

    const targets = [
      resolveWithinRoot(projectRawRoot(job.project_id), job.path),
      ...pages.map((page) => resolveWithinRoot(projectWikiRoot(job.project_id), page.path)),
    ];
    let deletedFiles = 0;
    for (const target of targets) {
      if (await removeQuietly(target)) deletedFiles += 1;
    }

    // URL 导入的文章插图旁挂在正文旁（<正文>.assets/），正文删了它就没有意义，整目录清掉。
    // 上传的 PDF/Office 走文件内嵌图，没有这个目录，force 让它成为无副作用的空操作。
    await rm(articleAssetsDir(resolveWithinRoot(projectRawRoot(job.project_id), job.path)), {
      recursive: true,
      force: true,
    }).catch((err: unknown) => {
      log.warn('delete article assets dir failed', { path: job.path, err: String(err) });
    });

    // 该来源的插图整目录删掉：assets 按来源 id 分目录，所以这里不会误伤别的来源的图
    const assetsDir = resolveWithinRoot(
      projectWikiRoot(job.project_id),
      `${ASSET_DIR}/${job.source_id}`,
    );
    await rm(assetsDir, { recursive: true, force: true }).catch((err: unknown) => {
      log.warn('delete assets dir failed', { dir: assetsDir, err: String(err) });
    });

    // 页面少了一批，旧社区划分的 size/cohesion 已经失准，重建一次让图谱立刻自洽
    // （与 ingest 收尾同样处理：社区只是展示层增强，失败不影响删除结果，交给 CronJob 兜底）
    try {
      await rebuildProjectCommunities(job.project_id);
    } catch (err) {
      log.warn('community rebuild failed; clustering stays stale', { error: String(err) });
    }

    log.info('job deleted with its source', {
      jobId: id,
      path: job.path,
      pages: pages.length,
      files: deletedFiles,
    });
    res.json({ ok: true, path: job.path, deletedPages: pages.length, deletedFiles });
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