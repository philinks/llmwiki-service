import { Router } from 'express';
import { search } from '../../search';
import { resolveProjectScope } from './health';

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

/**
 * GET /api/search?project=default&q=xxx&limit=20 —— 透传 { hits, related }。
 * project=* 时跨全部领域检索：命中与关联页都带上所属领域名，前端才能跳对地方。
 */
searchRouter.get('/search', async (req, res, next) => {
  try {
    const requested = asString(req.query.project);
    const keyword = asString(req.query.q) ?? '';
    const limit = asLimit(req.query.limit, 20, 100);

    const scope = await resolveProjectScope(requested);
    if (!scope) {
      res.status(404).json({ error: { message: `project not found: ${requested ?? ''}` } });
      return;
    }

    if (keyword === '') {
      res.json({ hits: [], related: [] });
      return;
    }

    const result = await search(scope.ids, keyword, limit);
    const nameOf = (projectId: string | null): string | null =>
      projectId ? scope.nameById.get(projectId) ?? null : null;

    res.json({
      hits: result.hits.map((h) => ({ ...h, projectName: nameOf(h.projectId) })),
      related: result.related.map((r) => ({ ...r, projectName: nameOf(r.projectId) })),
    });
  } catch (err) {
    next(err);
  }
});