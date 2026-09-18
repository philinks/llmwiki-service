import { readFile } from 'node:fs/promises';
import { Router } from 'express';
import { getConfig } from '../../config';
import { query, queryOne } from '../../db';
import { relatedPages } from '../../graph/relevance';
import { loadGraph } from '../../graph/store';
import type { WikiPageRow } from '../../types';
import { resolveWithinRoot } from '../../worker/extract';
import { ASSET_DIR } from '../../worker/wikiStore';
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

/** 插图文件名：内容哈希前 12 位 + 位图扩展名（与 worker 的 DocImage.name 一致）。 */
const ASSET_FILE_RE = /^[0-9a-f]{12}\.(png|jpg|gif|webp)$/;
/** 来源 id 是 UUID，用来定位 assets 下的子目录。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/**
 * GET /api/wiki-assets/:sourceId/:file —— 读取 wiki/assets 下的一张插图。
 *
 * api 与 worker 挂的是同一个 JuiceFS 卷，所以这里直接读盘即可，不需要额外的对象存储，
 * 也不用把二进制塞进 Postgres。两段路径都按白名单校验（UUID + 内容哈希文件名），
 * 顺带杜绝穿越与目录枚举。
 */
pagesRouter.get('/wiki-assets/:sourceId/:file', async (req, res, next) => {
  try {
    const sourceId = req.params.sourceId;
    const file = req.params.file;
    if (!UUID_RE.test(sourceId) || !ASSET_FILE_RE.test(file)) {
      res.status(400).json({ error: { message: 'invalid asset path' } });
      return;
    }

    const abs = resolveWithinRoot(getConfig().storage.wikiRoot, `${ASSET_DIR}/${sourceId}/${file}`);
    const data = await readFile(abs).catch(() => null);
    if (!data) {
      res.status(404).json({ error: { message: 'asset not found' } });
      return;
    }

    // 文件名是内容哈希，内容永不改变，可以长期强缓存
    res.type(CONTENT_TYPES[file.split('.').pop() as string] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(data);
  } catch (err) {
    next(err);
  }
});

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