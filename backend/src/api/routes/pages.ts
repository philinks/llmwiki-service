import { readFile } from 'node:fs/promises';
import { Router } from 'express';
import { query, queryOne } from '../../db';
import { relatedPages } from '../../graph/relevance';
import { loadGraph } from '../../graph/store';
import { projectWikiRoot } from '../../storagePaths';
import type { WikiPageRow } from '../../types';
import { resolveWithinRoot } from '../../worker/extract';
import { ASSET_DIR } from '../../worker/wikiStore';
import { resolveProjectScope, requireProjectId } from './health';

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
  project_id: string;
}

interface PageMetaLite {
  id: string;
  path: string;
  title: string | null;
}

/**
 * GET /api/pages?project=default —— 页面列表（知识树用），按 path 升序保证树形稳定。
 * project=* 时返回全部领域，每行带上所属领域，前端据此按领域分组。
 */
pagesRouter.get('/pages', async (req, res, next) => {
  try {
    const scope = await resolveProjectScope(asString(req.query.project));
    if (!scope) {
      res.status(404).json({ error: { message: `project not found: ${asString(req.query.project) ?? ''}` } });
      return;
    }

    const rows = await query<PageListRow>(
      `SELECT id, path, type, title, updated_at, project_id
         FROM wiki_pages
        WHERE project_id = ANY($1::uuid[])
        ORDER BY path ASC`,
      [scope.ids],
    );

    res.json(
      rows.map((r) => ({
        id: r.id,
        path: r.path,
        type: r.type,
        title: r.title,
        updatedAt: r.updated_at,
        // 跨领域视图下必须知道这页属于哪个领域，否则点开时会去错的领域查
        projectId: r.project_id,
        projectName: scope.nameById.get(r.project_id) ?? null,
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
    const wikiPath = asString(req.query.path);
    if (!wikiPath) {
      res.status(400).json({ error: { message: 'path is required' } });
      return;
    }

    // 单页必须落到具体领域：不同领域的同路径页面是不同页面，跨领域视图下无法确定要哪一页
    const projectId = await requireProjectId(asString(req.query.project), res);
    if (!projectId) return;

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

/**
 * POST /api/pages/view —— 记录一次词条访问（按「领域 + 页面 + 北京自然日」累加）。
 *
 * 单独一个写接口而不是塞进 GET /pages/content：读接口保持无副作用，
 * 统计也只统计「用户真的打开了这一页」，抓取/预取不会被算进来。
 * 前端是 fire-and-forget，这里的失败不影响阅读，所以校验失败直接 4xx 由前端忽略。
 */
pagesRouter.post('/pages/view', async (req, res, next) => {
  try {
    const projectId = await requireProjectId(asString(req.body?.project), res);
    if (!projectId) return;

    const wikiPath = asString(req.body?.path);
    if (!wikiPath) {
      res.status(400).json({ error: { message: 'path is required' } });
      return;
    }

    // 只统计真实存在的页面：路径写错（或页面已删）不该在统计里留下幽灵条目
    const page = await queryOne<{ id: string }>(
      'SELECT id FROM wiki_pages WHERE project_id = $1 AND path = $2',
      [projectId, wikiPath],
    );
    if (!page) {
      res.status(404).json({ error: { message: `page not found: ${wikiPath}` } });
      return;
    }

    await query(
      `INSERT INTO page_views (project_id, page_path, day, views)
       VALUES ($1, $2, (now() AT TIME ZONE 'Asia/Shanghai')::date, 1)
       ON CONFLICT (project_id, page_path, day)
       DO UPDATE SET views = page_views.views + 1, updated_at = now()`,
      [projectId, wikiPath],
    );

    res.json({ ok: true });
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
  project_id: string;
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
 * GET /api/wiki-assets/:sourceId/:file —— 读取某张插图。
 *
 * api 与 worker 挂的是同一个卷，所以这里直接读盘即可，不需要额外的对象存储，
 * 也不用把二进制塞进 Postgres。两段路径都按白名单校验（UUID + 内容哈希文件名），
 * 顺带杜绝穿越与目录枚举。
 * 插图落在所属领域的目录下，而 URL 只有 sourceId，所以先反查 project_id 再拼路径 ——
 * 前端因此不需要知道领域分区规则。
 */
pagesRouter.get('/wiki-assets/:sourceId/:file', async (req, res, next) => {
  try {
    const sourceId = req.params.sourceId;
    const file = req.params.file;
    if (!UUID_RE.test(sourceId) || !ASSET_FILE_RE.test(file)) {
      res.status(400).json({ error: { message: 'invalid asset path' } });
      return;
    }

    const owner = await queryOne<{ project_id: string }>('SELECT project_id FROM sources WHERE id = $1', [
      sourceId,
    ]);
    if (!owner) {
      res.status(404).json({ error: { message: 'asset not found' } });
      return;
    }

    const abs = resolveWithinRoot(
      projectWikiRoot(owner.project_id),
      `${ASSET_DIR}/${sourceId}/${file}`,
    );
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
 * project=* 时返回全部领域：节点带所属领域，前端据此做「领域 → 来源」两级分簇。
 */
pagesRouter.get('/graph', async (req, res, next) => {
  try {
    const scope = await resolveProjectScope(asString(req.query.project));
    if (!scope) {
      res.status(404).json({ error: { message: `project not found: ${asString(req.query.project) ?? ''}` } });
      return;
    }

    const nodes = await query<GraphNodeRow>(
      `SELECT p.id, p.path, p.type, p.title, p.source_id, p.project_id, s.path AS source_path
         FROM wiki_pages p
         LEFT JOIN sources s ON s.id = p.source_id
        WHERE p.project_id = ANY($1::uuid[])
        ORDER BY p.path ASC
        LIMIT $2`,
      [scope.ids, GRAPH_NODE_LIMIT],
    );

    const communities = await query<{ page_id: string; community_id: number }>(
      'SELECT page_id, community_id FROM wiki_communities WHERE project_id = ANY($1::uuid[])',
      [scope.ids],
    );
    const communityByPage = new Map(communities.map((c) => [c.page_id, c.community_id]));

    const edges = await query<GraphEdgeRow>(
      `SELECT l.from_page, l.to_page
         FROM wiki_links l
         JOIN wiki_pages p ON p.id = l.from_page
        WHERE p.project_id = ANY($1::uuid[])
        LIMIT $2`,
      [scope.ids, GRAPH_EDGE_LIMIT],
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
        // 领域：跨领域视图下作为一级分簇，比来源簇大一层
        projectId: n.project_id,
        projectName: scope.nameById.get(n.project_id) ?? null,
      })),
      edges: edges
        .filter((e) => visible.has(e.from_page) && visible.has(e.to_page))
        .map((e) => ({ from: e.from_page, to: e.to_page })),
    });
  } catch (err) {
    next(err);
  }
});