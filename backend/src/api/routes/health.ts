import { Router, type Response } from 'express';
import { getConfig } from '../../config';
import { query, queryOne } from '../../db';

export const healthRouter = Router();

/** 领域范围的保留标识：跨领域（全部领域）视图。领域名不允许取这个值。 */
export const ALL_PROJECTS = '*';

export interface ProjectScope {
  /** 单领域时只有一个 id；全部领域时是所有领域。 */
  ids: string[];
  /** project_id → 领域名，用于给跨领域结果标注归属。 */
  nameById: Map<string, string>;
  all: boolean;
}

/**
 * 解析领域范围：
 *   - `*`      → 全部领域（跨领域搜索/图谱/问答）；
 *   - 具体名字 → 该领域；
 *   - 缺省     → 最早创建的那个领域（保留「不传 project 就用默认领域」的老用法）。
 * 领域不存在（或系统里一个领域都没有）返回 null，由调用方回 404。
 */
export async function resolveProjectScope(name: string | null): Promise<ProjectScope | null> {
  const wanted = (name ?? '').trim();

  if (wanted === ALL_PROJECTS) {
    const rows = await query<{ id: string; name: string }>(
      'SELECT id, name FROM projects ORDER BY created_at ASC',
    );
    if (rows.length === 0) return null;
    return { ids: rows.map((r) => r.id), nameById: new Map(rows.map((r) => [r.id, r.name])), all: true };
  }

  const row =
    wanted === ''
      ? await queryOne<{ id: string; name: string }>(
          'SELECT id, name FROM projects ORDER BY created_at ASC LIMIT 1',
        )
      : await queryOne<{ id: string; name: string }>('SELECT id, name FROM projects WHERE name = $1', [
          wanted,
        ]);
  if (!row) return null;
  return { ids: [row.id], nameById: new Map([[row.id, row.name]]), all: false };
}

/**
 * 「必须落到某一个领域」的接口专用：跨领域 `*` 回 400、领域不存在回 404。
 * 返回 null 表示响应已经写过，调用方直接 return 即可。
 */
export async function requireProjectId(name: string | null, res: Response): Promise<string | null> {
  const scope = await resolveProjectScope(name);
  const notFound = (): null => {
    res.status(404).json({ error: { message: `project not found: ${name ?? ''}` } });
    return null;
  };
  if (!scope) return notFound();
  if (scope.all) {
    res.status(400).json({ error: { message: '该接口需要具体领域，project 不能是 *' } });
    return null;
  }
  const [id] = scope.ids;
  return id ?? notFound();
}

/** GET /api/health —— liveness/readiness 探针；DB 探测失败返回 503 + degraded，让 k8s 摘掉该副本。 */
healthRouter.get('/health', async (_req, res) => {
  const cfg = getConfig();
  let db: 'up' | 'down' = 'up';
  try {
    await query('SELECT 1');
  } catch {
    db = 'down';
  }

  res.status(db === 'up' ? 200 : 503).json({
    status: db === 'up' ? 'ok' : 'degraded',
    db,
    llm: { baseUrl: cfg.llm.baseUrl, chatModel: cfg.llm.chatModel },
    storage: { rawRoot: cfg.storage.rawRoot, wikiRoot: cfg.storage.wikiRoot },
    search: { mode: cfg.search.mode, vector: cfg.search.vector },
  });
});