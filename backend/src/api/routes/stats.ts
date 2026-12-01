import { Router } from 'express';
import { query, queryOne } from '../../db';
import { resolveProjectScope } from './health';

/** 知识库统计（Dashboard 用）：纯只读聚合，全部按领域范围过滤，不改任何数据。 */

export const statsRouter = Router();

/** 引用榜单长度：再长柱状图就挤成一团了。 */
const TOP_CITED = 20;
/** 产出页面最多的来源条数。 */
const TOP_SOURCES = 12;
/** 来源维度的榜单条数（按 concept 产出 / 按被引用总量）。 */
const TOP_SOURCE_RANK = 15;
/** 更新趋势的窗口（天）。 */
const GROWTH_DAYS = 30;
/** 访问量统计窗口（天）：与页面更新趋势对齐，看板上两段时间轴一致。 */
const VIEW_DAYS = 30;
/** 词条访问排行条数。 */
const VIEW_TOP = 20;

/** 从 query 取字符串字段（空串按未提供处理）。 */
function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

interface TotalsRow {
  pages: number;
  links: number;
  sources: number;
  orphans: number;
  sinks: number;
  avgBodyChars: number | null;
}

interface TopCitedRow {
  id: string;
  path: string;
  title: string | null;
  type: string | null;
  project_id: string;
  inLinks: number;
  outLinks: number;
  bodyChars: number;
}

interface CountRow {
  count: number;
}

interface TypeRow extends CountRow {
  type: string;
}

interface DocTypeRow extends CountRow {
  docType: string;
}

interface StatusRow extends CountRow {
  status: string;
}

interface JobStateRow extends CountRow {
  state: string;
}

interface ProjectRow {
  id: string;
  name: string;
  pages: number;
  sources: number;
}

interface GrowthRow extends CountRow {
  day: string;
}

interface TopSourceRow {
  id: string;
  path: string;
  docType: string | null;
  project_id: string;
  pages: number;
}

/** 来源 × 页面类型构成：一份来源产出了多少 concept / entity / 其他页面。 */
interface SourceTypeRow extends TopSourceRow {
  concept: number;
  entity: number;
  other: number;
}

/** 来源的知识被引用程度：它产出的所有页面累计收到多少入链。 */
interface CitedSourceRow extends TopSourceRow {
  inLinks: number;
}

/** 入链分布分桶：页面按「被引用次数」落在哪个区间。 */
interface BucketRow extends CountRow {
  bucket: string;
}

/** 访问量的总量口径：今日 / 昨日 / 近 7 天 / 窗口内 / 全部历史。 */
interface ViewTotalsRow {
  today: number;
  yesterday: number;
  last7: number;
  window: number;
  total: number;
  pages: number;
}

interface ViewDayRow {
  day: string;
  views: number;
}

interface ViewPageRow {
  project_id: string;
  path: string;
  title: string | null;
  type: string | null;
  views: number;
  today: number;
}

/**
 * GET /api/stats?project=default —— 知识库统计。
 * 支持 cross-domain（project=*）：此时额外返回按领域的对比，以及每行结果所属的领域名。
 */
statsRouter.get('/stats', async (req, res, next) => {
  try {
    const scope = await resolveProjectScope(asString(req.query.project));
    if (!scope) {
      res.status(404).json({ error: { message: `project not found: ${asString(req.query.project) ?? ''}` } });
      return;
    }

    const ids = scope.ids;

    // 全部是独立聚合查询，并发发出去；单领域下 also 只有一次扫描量
    const [
      totals,
      topCited,
      byType,
      byDocType,
      byStatus,
      byJobState,
      byProject,
      growth,
      topSources,
      topConceptSources,
      topCitedSources,
      inLinkBuckets,
      viewTotals,
      viewDaily,
      viewTopPages,
    ] = await Promise.all([
        queryOne<TotalsRow>(
          `SELECT
             (SELECT count(*)::int FROM wiki_pages WHERE project_id = ANY($1::uuid[])) AS pages,
             (SELECT count(*)::int FROM wiki_links l
                JOIN wiki_pages p ON p.id = l.from_page
               WHERE p.project_id = ANY($1::uuid[])) AS links,
             (SELECT count(*)::int FROM sources WHERE project_id = ANY($1::uuid[])) AS sources,
             (SELECT count(*)::int FROM wiki_pages p
               WHERE p.project_id = ANY($1::uuid[])
                 AND NOT EXISTS (SELECT 1 FROM wiki_links l WHERE l.to_page = p.id)) AS orphans,
             (SELECT count(*)::int FROM wiki_pages p
               WHERE p.project_id = ANY($1::uuid[])
                 AND NOT EXISTS (SELECT 1 FROM wiki_links l WHERE l.from_page = p.id)) AS sinks,
             (SELECT coalesce(avg(length(coalesce(body, ''))), 0)::int
                FROM wiki_pages WHERE project_id = ANY($1::uuid[])) AS "avgBodyChars"`,
          [ids],
        ),
        query<TopCitedRow>(
          `SELECT p.id, p.path, p.title, p.type, p.project_id,
                  count(l.from_page)::int AS "inLinks",
                  (SELECT count(*)::int FROM wiki_links o WHERE o.from_page = p.id) AS "outLinks",
                  length(coalesce(p.body, ''))::int AS "bodyChars"
             FROM wiki_pages p
             LEFT JOIN wiki_links l ON l.to_page = p.id
            WHERE p.project_id = ANY($1::uuid[])
            GROUP BY p.id
            ORDER BY count(l.from_page) DESC, p.path ASC
            LIMIT $2`,
          [ids, TOP_CITED],
        ),
        query<TypeRow>(
          `SELECT coalesce(type, 'unknown') AS type, count(*)::int AS count
             FROM wiki_pages
            WHERE project_id = ANY($1::uuid[])
            GROUP BY 1
            ORDER BY count DESC, 1 ASC`,
          [ids],
        ),
        query<DocTypeRow>(
          `SELECT coalesce(doc_type, 'unknown') AS "docType", count(*)::int AS count
             FROM sources
            WHERE project_id = ANY($1::uuid[])
            GROUP BY 1
            ORDER BY count DESC, 1 ASC`,
          [ids],
        ),
        query<StatusRow>(
          `SELECT status, count(*)::int AS count
             FROM sources
            WHERE project_id = ANY($1::uuid[])
            GROUP BY 1
            ORDER BY count DESC, 1 ASC`,
          [ids],
        ),
        query<JobStateRow>(
          `SELECT j.state, count(*)::int AS count
             FROM ingest_jobs j
             JOIN sources s ON s.id = j.source_id
            WHERE s.project_id = ANY($1::uuid[])
            GROUP BY 1
            ORDER BY count DESC, 1 ASC`,
          [ids],
        ),
        query<ProjectRow>(
          `SELECT pr.id, pr.name,
                  (SELECT count(*)::int FROM wiki_pages w WHERE w.project_id = pr.id) AS pages,
                  (SELECT count(*)::int FROM sources s WHERE s.project_id = pr.id) AS sources
             FROM projects pr
            WHERE pr.id = ANY($1::uuid[])
            ORDER BY pr.created_at ASC`,
          [ids],
        ),
        query<GrowthRow>(
          `SELECT to_char(date_trunc('day', updated_at AT TIME ZONE 'Asia/Shanghai'), 'YYYY-MM-DD') AS day,
                  count(*)::int AS count
             FROM wiki_pages
            WHERE project_id = ANY($1::uuid[])
              AND updated_at >= now() - make_interval(days => $2::int)
            GROUP BY 1
            ORDER BY 1 ASC`,
          [ids, GROWTH_DAYS],
        ),
        query<TopSourceRow>(
          `SELECT s.id, s.path, s.doc_type AS "docType", s.project_id, count(p.id)::int AS pages
             FROM sources s
             JOIN wiki_pages p ON p.source_id = s.id
            WHERE s.project_id = ANY($1::uuid[])
            GROUP BY s.id
            ORDER BY count(p.id) DESC, s.path ASC
            LIMIT $2`,
          [ids, TOP_SOURCES],
        ),
        query<SourceTypeRow>(
          `SELECT s.id, s.path, s.doc_type AS "docType", s.project_id,
                  count(*) FILTER (WHERE p.type = 'concept')::int AS concept,
                  count(*) FILTER (WHERE p.type = 'entity')::int AS entity,
                  count(*) FILTER (WHERE p.type IS DISTINCT FROM 'concept'
                                     AND p.type IS DISTINCT FROM 'entity')::int AS other,
                  count(p.id)::int AS pages
             FROM sources s
             JOIN wiki_pages p ON p.source_id = s.id
            WHERE s.project_id = ANY($1::uuid[])
            GROUP BY s.id
            HAVING count(*) FILTER (WHERE p.type = 'concept') > 0
            ORDER BY concept DESC, pages DESC, s.path ASC
            LIMIT $2`,
          [ids, TOP_SOURCE_RANK],
        ),
        query<CitedSourceRow>(
          `WITH indeg AS (
             SELECT l.to_page, count(*)::int AS c FROM wiki_links l GROUP BY l.to_page
           )
           SELECT s.id, s.path, s.doc_type AS "docType", s.project_id,
                  coalesce(sum(indeg.c), 0)::int AS "inLinks",
                  count(p.id)::int AS pages
             FROM sources s
             JOIN wiki_pages p ON p.source_id = s.id
             LEFT JOIN indeg ON indeg.to_page = p.id
            WHERE s.project_id = ANY($1::uuid[])
            GROUP BY s.id
            ORDER BY coalesce(sum(indeg.c), 0) DESC, s.path ASC
            LIMIT $2`,
          [ids, TOP_SOURCE_RANK],
        ),
        // 入链分布：知识网络是「少数枢纽 + 大量长尾」还是相对均匀，一眼能看出来
        query<BucketRow>(
          `WITH indeg AS (
             SELECT p.id, (SELECT count(*) FROM wiki_links l WHERE l.to_page = p.id) AS c
               FROM wiki_pages p
              WHERE p.project_id = ANY($1::uuid[])
           )
           SELECT CASE
                    WHEN c = 0 THEN '0'
                    WHEN c = 1 THEN '1'
                    WHEN c <= 3 THEN '2-3'
                    WHEN c <= 7 THEN '4-7'
                    WHEN c <= 15 THEN '8-15'
                    WHEN c <= 31 THEN '16-31'
                    ELSE '32+'
                  END AS bucket,
                  count(*)::int AS count
             FROM indeg
            GROUP BY 1
            ORDER BY min(c) ASC`,
          [ids],
        ),
        // ---- 访问量（词条被打开的次数，按北京自然日累加） ----
        queryOne<ViewTotalsRow>(
          `WITH b AS (SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today)
           SELECT
             coalesce(sum(v.views) FILTER (WHERE v.day = b.today), 0)::int AS today,
             coalesce(sum(v.views) FILTER (WHERE v.day = b.today - 1), 0)::int AS yesterday,
             coalesce(sum(v.views) FILTER (WHERE v.day >= b.today - 6), 0)::int AS last7,
             coalesce(sum(v.views) FILTER (WHERE v.day >= b.today - ($2::int - 1)), 0)::int AS "window",
             coalesce(sum(v.views), 0)::int AS total,
             count(DISTINCT v.page_path)::int AS pages
           FROM page_views v CROSS JOIN b
          WHERE v.project_id = ANY($1::uuid[])`,
          [ids, VIEW_DAYS],
        ),
        query<ViewDayRow>(
          `SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(views)::int AS views
             FROM page_views
            WHERE project_id = ANY($1::uuid[])
              AND day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - ($2::int - 1)
            GROUP BY 1
            ORDER BY 1 ASC`,
          [ids, VIEW_DAYS],
        ),
        query<ViewPageRow>(
          `WITH b AS (SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today)
           SELECT v.project_id, v.page_path AS path,
                  max(p.title) AS title, max(p.type) AS type,
                  sum(v.views)::int AS views,
                  coalesce(sum(v.views) FILTER (WHERE v.day = b.today), 0)::int AS today
             FROM page_views v
             CROSS JOIN b
             LEFT JOIN wiki_pages p ON p.project_id = v.project_id AND p.path = v.page_path
            WHERE v.project_id = ANY($1::uuid[])
              AND v.day >= b.today - ($2::int - 1)
            GROUP BY v.project_id, v.page_path
            ORDER BY views DESC, path ASC
            LIMIT $3`,
          [ids, VIEW_DAYS, VIEW_TOP],
        ),
      ]);

    const nameOf = (projectId: string) => scope.nameById.get(projectId) ?? null;

    res.json({
      scope: {
        all: scope.all,
        projects: [...scope.nameById].map(([id, name]) => ({ id, name })),
      },
      totals: {
        pages: totals?.pages ?? 0,
        links: totals?.links ?? 0,
        sources: totals?.sources ?? 0,
        orphans: totals?.orphans ?? 0,
        sinks: totals?.sinks ?? 0,
        avgBodyChars: totals?.avgBodyChars ?? 0,
      },
      topCited: topCited.map((r) => ({
        id: r.id,
        path: r.path,
        title: r.title,
        type: r.type,
        projectName: nameOf(r.project_id),
        inLinks: r.inLinks,
        outLinks: r.outLinks,
        bodyChars: r.bodyChars,
      })),
      byType,
      byDocType,
      bySourceStatus: byStatus,
      byJobState,
      byProject,
      growth,
      topSources: topSources.map((r) => ({
        id: r.id,
        path: r.path,
        docType: r.docType,
        projectName: nameOf(r.project_id),
        pages: r.pages,
      })),
      topConceptSources: topConceptSources.map((r) => ({
        id: r.id,
        path: r.path,
        docType: r.docType,
        projectName: nameOf(r.project_id),
        concept: r.concept,
        entity: r.entity,
        other: r.other,
        pages: r.pages,
      })),
      topCitedSources: topCitedSources.map((r) => ({
        id: r.id,
        path: r.path,
        docType: r.docType,
        projectName: nameOf(r.project_id),
        inLinks: r.inLinks,
        pages: r.pages,
      })),
      inLinkBuckets,
      views: {
        days: VIEW_DAYS,
        today: viewTotals?.today ?? 0,
        yesterday: viewTotals?.yesterday ?? 0,
        last7: viewTotals?.last7 ?? 0,
        window: viewTotals?.window ?? 0,
        total: viewTotals?.total ?? 0,
        pages: viewTotals?.pages ?? 0,
        daily: viewDaily,
        topPages: viewTopPages.map((r) => ({
          path: r.path,
          title: r.title,
          type: r.type,
          projectName: nameOf(r.project_id),
          views: r.views,
          today: r.today,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});