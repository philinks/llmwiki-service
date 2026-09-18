import { rm } from 'node:fs/promises';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { query, queryOne } from '../../db';
import { createLogger } from '../../logger';
import { projectRawRoot, projectWikiRoot } from '../../storagePaths';
import { ensureGlobalGuidance } from '../../worker/wikiStore';
import { ALL_PROJECTS } from './health';

/**
 * 领域（= projects 表）管理：新建 / 改名 / 删除，以及领域自己的 purpose 与 schema。
 *
 * 「领域」就是项目的用户可见名字：一个领域一份 knowledge base，页面、来源、图谱、
 * 问答全部按 project_id 隔离；不选具体领域时走 `project=*` 的跨领域视图。
 */

export const projectsRouter = Router();

const log = createLogger({ mod: 'api.projects' });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** purpose / schema 是喂给 LLM 的规则文本，给个上限避免被塞进整本书。 */
const MAX_GUIDANCE_CHARS = 20_000;
/** 领域名上限，超出直接拒绝（而不是静默截断，否则用户以为存的是全名）。 */
const MAX_NAME_CHARS = 64;

interface ProjectListRow {
  id: string;
  name: string;
  page_count: string;
  source_count: string;
}

/** 领域名规范化：去首尾空白；空名与保留标识 `*` 视为非法。 */
function normalizeName(value: unknown): { name: string } | { error: string } {
  if (typeof value !== 'string') return { error: 'name is required' };
  const name = value.trim();
  if (name === '') return { error: 'name is required' };
  if (name === ALL_PROJECTS) return { error: `name 不能是保留标识 ${ALL_PROJECTS}` };
  if (name.length > MAX_NAME_CHARS) return { error: `name 过长（最多 ${MAX_NAME_CHARS} 字）` };
  return { name };
}

/** 可选文本字段：空串/空白一律存为 null（表示「用全局默认」）。 */
function asOptionalText(value: unknown): { text: string | null } | { error: string } {
  if (value === undefined || value === null) return { text: null };
  if (typeof value !== 'string') return { error: 'purpose/schema 必须是字符串' };
  const text = value.trim();
  if (text === '') return { text: null };
  if (text.length > MAX_GUIDANCE_CHARS) {
    return { error: `purpose/schema 过长（最多 ${MAX_GUIDANCE_CHARS} 字）` };
  }
  return { text };
}

/** GET /api/projects —— 领域列表（带页面/来源数量，供前端展示与删除前判断是否为空）。 */
projectsRouter.get('/projects', async (_req, res, next) => {
  try {
    const rows = await query<ProjectListRow>(
      `SELECT p.id, p.name,
              (SELECT count(*) FROM wiki_pages w WHERE w.project_id = p.id) AS page_count,
              (SELECT count(*) FROM sources s WHERE s.project_id = p.id)   AS source_count
         FROM projects p
        ORDER BY p.created_at ASC`,
    );
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        // count(*) 是 BIGINT，pg 返回字符串
        pageCount: Number(r.page_count),
        sourceCount: Number(r.source_count),
      })),
    );
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/projects —— 新建领域 body: { name, purpose?, schema? }。
 * purpose/schema 留空表示沿用全局默认（读取时回退），不强制新领域复制一份默认文本。
 */
projectsRouter.post('/projects', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;

    const named = normalizeName(body.name);
    if ('error' in named) {
      res.status(400).json({ error: { message: named.error } });
      return;
    }
    const purpose = asOptionalText(body.purpose);
    if ('error' in purpose) {
      res.status(400).json({ error: { message: purpose.error } });
      return;
    }
    const schema = asOptionalText(body.schema);
    if ('error' in schema) {
      res.status(400).json({ error: { message: schema.error } });
      return;
    }

    const row = await queryOne<{ id: string }>(
      `INSERT INTO projects (name, purpose_md, schema_md)
            VALUES ($1, $2, $3)
       ON CONFLICT (name) DO NOTHING
         RETURNING id`,
      [named.name, purpose.text, schema.text],
    );
    // 走 ON CONFLICT DO NOTHING 而不是先 SELECT 再 INSERT：并发同名请求下只有一个能插入成功
    if (!row) {
      res.status(409).json({ error: { message: `领域已存在：${named.name}` } });
      return;
    }

    log.info('project created', { project: named.name, id: row.id });
    res.status(201).json({ id: row.id, name: named.name, pageCount: 0, sourceCount: 0 });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/projects/:id —— 改名与/或更新 purpose、schema；只改传进来的字段。
 * 改名只影响展示，磁盘分区用的是 id，所以不必搬动任何文件。
 */
projectsRouter.put('/projects/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id ?? '';
    if (!UUID_RE.test(id)) {
      res.status(400).json({ error: { message: 'invalid project id' } });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;

    const sets: string[] = [];
    const params: unknown[] = [];
    const push = (column: string, value: unknown): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };

    if (body.name !== undefined) {
      const named = normalizeName(body.name);
      if ('error' in named) {
        res.status(400).json({ error: { message: named.error } });
        return;
      }
      const dup = await queryOne<{ id: string }>('SELECT id FROM projects WHERE name = $1 AND id <> $2', [
        named.name,
        id,
      ]);
      if (dup) {
        res.status(409).json({ error: { message: `领域名已被占用：${named.name}` } });
        return;
      }
      push('name', named.name);
    }

    for (const field of ['purpose', 'schema'] as const) {
      if (body[field] === undefined) continue;
      const text = asOptionalText(body[field]);
      if ('error' in text) {
        res.status(400).json({ error: { message: text.error } });
        return;
      }
      push(field === 'purpose' ? 'purpose_md' : 'schema_md', text.text);
    }

    if (sets.length === 0) {
      res.status(400).json({ error: { message: '没有需要更新的字段（name / purpose / schema）' } });
      return;
    }

    params.push(id);
    const updated = await queryOne<{ id: string; name: string }>(
      `UPDATE projects SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, name`,
      params,
    );
    if (!updated) {
      res.status(404).json({ error: { message: `project not found: ${id}` } });
      return;
    }

    log.info('project updated', { id, fields: sets.map((s) => s.split(' = ')[0]).join(',') });
    res.json({ ok: true, id: updated.id, name: updated.name });
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /api/projects/:id —— 只允许删除空领域。
 *
 * 领域下还有来源或页面时必须先逐个删除来源：那是有内容的删除，风险和代价都不该藏在
 * 「删一个领域」这么一个轻量动作后面。最后剩下的一个领域也不允许删（否则系统没有落点）。
 */
projectsRouter.delete('/projects/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id ?? '';
    if (!UUID_RE.test(id)) {
      res.status(400).json({ error: { message: 'invalid project id' } });
      return;
    }

    const row = await queryOne<{ name: string }>('SELECT name FROM projects WHERE id = $1', [id]);
    if (!row) {
      res.status(404).json({ error: { message: `project not found: ${id}` } });
      return;
    }

    const counts = await queryOne<{ pages: string; sources: string; total: string }>(
      `SELECT (SELECT count(*) FROM wiki_pages WHERE project_id = $1) AS pages,
              (SELECT count(*) FROM sources    WHERE project_id = $1) AS sources,
              (SELECT count(*) FROM projects)                        AS total`,
      [id],
    );
    const pages = Number(counts?.pages ?? 0);
    const sources = Number(counts?.sources ?? 0);
    if (pages > 0 || sources > 0) {
      res.status(409).json({
        error: { message: `领域「${row.name}」下还有 ${sources} 个来源、${pages} 个页面，请先在「导入」里删除来源` },
      });
      return;
    }
    if (Number(counts?.total ?? 0) <= 1) {
      res.status(409).json({ error: { message: '至少保留一个领域' } });
      return;
    }

    // 先删 DB（wiki_pages / sources / wiki_communities 均按 project_id 级联），再删磁盘目录
    await query('DELETE FROM projects WHERE id = $1', [id]);
    for (const dir of [projectWikiRoot(id), projectRawRoot(id)]) {
      await rm(dir, { recursive: true, force: true }).catch((err: unknown) => {
        log.warn('delete project dir failed', { dir, err: String(err) });
      });
    }

    log.info('project deleted', { id, name: row.name });
    res.json({ ok: true, name: row.name });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/projects/:id/guidance —— 该领域生效的 purpose / schema。
 * 领域自身留空时回退全局默认，并把「当前用的是默认值」告诉前端（表单里会加提示）。
 */
projectsRouter.get('/projects/:id/guidance', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id ?? '';
    if (!UUID_RE.test(id)) {
      res.status(400).json({ error: { message: 'invalid project id' } });
      return;
    }

    const row = await queryOne<{ name: string; purpose_md: string | null; schema_md: string | null }>(
      'SELECT name, purpose_md, schema_md FROM projects WHERE id = $1',
      [id],
    );
    if (!row) {
      res.status(404).json({ error: { message: `project not found: ${id}` } });
      return;
    }

    const fallback = await ensureGlobalGuidance();
    const purpose = row.purpose_md?.trim() ? row.purpose_md : fallback.purpose;
    const schema = row.schema_md?.trim() ? row.schema_md : fallback.schema;

    res.json({
      id,
      name: row.name,
      purpose,
      schema,
      usingDefault: { purpose: !row.purpose_md?.trim(), schema: !row.schema_md?.trim() },
    });
  } catch (err) {
    next(err);
  }
});

/** GET /api/projects/defaults —— 全局默认 guidance，供「新建领域」表单预填。 */
projectsRouter.get('/projects/defaults', async (_req, res, next) => {
  try {
    const fallback = await ensureGlobalGuidance();
    res.json({ purpose: fallback.purpose, schema: fallback.schema });
  } catch (err) {
    next(err);
  }
});