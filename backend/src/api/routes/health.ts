import { Router } from 'express';
import { getConfig } from '../../config';
import { getProjectIdByName, query } from '../../db';
import type { ProjectRow } from '../../types';

export const healthRouter = Router();

/**
 * 项目解析：复用 db.ts 的 getProjectIdByName。
 * 该函数在项目不存在时抛错，这里统一转成 null，由调用方返回 404（而不是 500）。
 */
export async function resolveProjectId(name: string): Promise<string | null> {
  try {
    return await getProjectIdByName(name);
  } catch {
    return null;
  }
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

/** GET /api/projects —— 项目列表（第一版只有 default，为多项目预留）。 */
healthRouter.get('/projects', async (_req, res, next) => {
  try {
    const rows = await query<ProjectRow>('SELECT id, name FROM projects ORDER BY name ASC');
    res.json(rows.map((r) => ({ id: r.id, name: r.name })));
  } catch (err) {
    next(err);
  }
});