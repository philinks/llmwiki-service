import { Router } from 'express';
import { query, queryOne } from '../../db';
import { relatedPages } from '../../graph/relevance';
import { loadGraph } from '../../graph/store';
import type { WikiPageRow } from '../../types';
import { resolveProjectId } from './health';

/** wiki 页面浏览 + 知识图谱（设计文档 §4.1.2 / §4.4）。 */

export const pagesRouter = Router();

/** 单页关联页上限 */
const RELATED_LIMIT = 20;
/** 图谱规模上限：避免超大图拖垮前端渲染 */
const GRAPH_NODE_LIMIT = 2000;
const GRAPH_EDGE_LIMIT = 5000;

/** 从 query 取字符串字段（空串按未提供处理）。 */
function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

interface PageListRow {
  id: string;
  path: string;
  type: string | null;
  title: string | null;
  updated_at: Date;
}

interface PageMetaLite {
  id: string;
  path: string;
  title: string | null;
}

/** GET /api/pages?project=default —— 页面列表（知识树用），按 path 升序保证树形稳定。 */
pagesRouter.get('/pages', async (req, res, next) => {
  try {
    const projectName = asString(req.query.project) ?? 'default';

    const projectId = await resolveProjectId(projectName);
    if (!projectId) {
      res.status(404).json({ error: { message: `project not found: ${projectName}` } });
      return;
    }

    const rows = await query<PageListRow>(
      `SELECT id, path, type, title, updated_at
         FROM wiki_pages
        WHERE project_id = $1
        ORDER BY path ASC`,
      [projectId],
    );

    res.json(
      rows.map((r) => ({
        id: r.id,
        path: r.path,
        type: r.type,
        title: r.title,
        updatedAt: r.updated_at,
      })),
    );
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/pages/content?project=default&path=<wiki 相对路径>
 * 正文 + 来源追溯 + 图谱关联页（出向相关）+ 入链（wiki_links 反查）。
 */
pagesRouter.get('/pages/content', async (req, res, next) => {
  try {
    const projectName = asString(req.query.project) ?? 'default';
    const wikiPath = asString(req.query.path);
    if (!wikiPath) {
      res.status(400).json({ error: { message: 'path is required' } });
      return;
    }

    const projectId = await resolveProjectId(projectName);
    if (!projectId) {
      res.status(404).json({ error: { message: `project not found: ${projectName}` } });
      return;
    }

    const page = await queryOne<WikiPageRow>(
      `SELECT id, project_id, path, type, title, frontmatter, body, checksum, source_id, updated_at
         FROM wiki_pages
        WHERE project_id = $1 AND path = $2`,
      [projectId, wikiPath],
    );
    if (!page) {
      res.status(404).json({ error: { message: `page not found: ${wikiPath}` } });
      return;
    }

    // 来源追溯：wiki 页 → 原始来源
    const source = page.source_id
      ? await queryOne<{ id: string; path: string }>('SELECT id, path FROM sources WHERE id = $1', [page.source_id])
      : null;

    // 关联页：4-信号 relevance（含「共享来源但无直接链接」的页面）
    const graph = await loadGraph(projectId);
    const ranked = relatedPages(graph, page.id, RELATED_LIMIT);
    const metaById = new Map<string, PageMetaLite>();
    if (ranked.length > 0) {
      const metas = await query<PageMetaLite>(
        'SELECT id, path, title FROM wiki_pages WHERE id = ANY($1::uuid[])',
        [ranked.map((r) => r.id)],
      );
      for (const m of metas) metaById.set(m.id, m);
    }
    const related = ranked.flatMap((r) => {
      const meta = metaById.get(r.id);
      return meta ? [{ id: r.id, path: meta.path, title: meta.title, score: r.score }] : [];
    });

    // 入链：谁链接到本页
    const incoming = await query<PageMetaLite>(
      `SELECT p.id, p.path, p.title
         FROM wiki_links l
         JOIN wiki_pages p ON p.id = l.from_page
        WHERE l.to_page = $1
        ORDER BY p.path ASC`,
      [page.id],
    );

    res.json({
      id: page.id,
      path: page.path,
      type: page.type,
      title: page.title,
      frontmatter: page.frontmatter,
      body: page.body,
      source: source ? { id: source.id, path: source.path } : null,
      related,
      incoming: incoming.map((p) => ({ id: p.id, path: p.path, title: p.title })),
    });
  } catch (err) {
    next(err);
  }
});

interface GraphNodeRow {
  id: string;
  path: string;
  type: string | null;
  title: string | null;
  source_id: string | null;
  source_path: string | null;
}

interface GraphEdgeRow {
  from_page: string;
  to_page: string;
}

/**
 * GET /api/graph?project=default —— 全图（节点 + 边）。
 * community 取自 wiki_communities（Louvain 产物，由 CronJob 生成）；表为空时为 null。
 */
pagesRouter.get('/graph', async (req, res, next) => {
  try {
    const projectName = asString(req.query.project) ?? 'default';

    const projectId = await resolveProjectId(projectName);
    if (!projectId) {
      res.status(404).json({ error: { message: `project not found: ${projectName}` } });
      return;
    }

    const nodes = await query<GraphNodeRow>(
      `SELECT p.id, p.path, p.type, p.title, p.source_id, s.path AS source_path
         FROM wiki_pages p
         LEFT JOIN sources s ON s.id = p.source_id
        WHERE p.project_id = $1
        ORDER BY p.path ASC
        LIMIT $2`,
      [projectId, GRAPH_NODE_LIMIT],
    );

    const communities = await query<{ page_id: string; community_id: number }>(
      'SELECT page_id, community_id FROM wiki_communities WHERE project_id = $1',
      [projectId],
    );
    const communityByPage = new Map(communities.map((c) => [c.page_id, c.community_id]));

    const edges = await query<GraphEdgeRow>(
      `SELECT l.from_page, l.to_page
         FROM wiki_links l
         JOIN wiki_pages p ON p.id = l.from_page
        WHERE p.project_id = $1
        LIMIT $2`,
      [projectId, GRAPH_EDGE_LIMIT],
    );

    // 截断后可能落到节点集合之外，先过滤掉，避免前端出现孤立端点
    const visible = new Set(nodes.map((n) => n.id));

    res.json({
      nodes: nodes.map((n) => ({
        id: n.id,
        path: n.path,
        type: n.type,
        title: n.title,
        community: communityByPage.get(n.id) ?? null,
        // 来源文档：前端按它做力导向分簇（同来源的页面聚在一起），
        // sourcePath 用于给簇打可读的标签。同一次 ingest 产出的页面共享这个 id，
        // 天然形成「知识主题簇」。
        sourceId: n.source_id,
        sourcePath: n.source_path,
      })),
      edges: edges
        .filter((e) => visible.has(e.from_page) && visible.has(e.to_page))
        .map((e) => ({ from: e.from_page, to: e.to_page })),
    });
  } catch (err) {
    next(err);
  }
});