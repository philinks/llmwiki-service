import { Router } from 'express';
import { search } from '../../search';
import { resolveProjectId } from './health';

/** 关键词 + 图谱检索（设计文档 §4.4），直接复用 src/search.ts 的实现。 */

export const searchRouter = Router();

/** 从 query 取字符串字段（空串按未提供处理）。 */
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

/** GET /api/search?project=default&q=xxx&limit=20 —— 透传 { hits, related }。 */
searchRouter.get('/search', async (req, res, next) => {
  try {
    const projectName = asString(req.query.project) ?? 'default';
    const keyword = asString(req.query.q) ?? '';
    const limit = asLimit(req.query.limit, 20, 100);

    const projectId = await resolveProjectId(projectName);
    if (!projectId) {
      res.status(404).json({ error: { message: `project not found: ${projectName}` } });
      return;
    }

    if (keyword === '') {
      res.json({ hits: [], related: [] });
      return;
    }

    res.json(await search(projectId, keyword, limit));
  } catch (err) {
    next(err);
  }
});