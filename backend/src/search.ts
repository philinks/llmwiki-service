import { query } from './db';
import { loadGraph } from './graph/store';
import { calculateRelevance, relatedPages } from './graph/relevance';

/**
 * 两段式检索（设计文档 §4.4）：
 *   1) 关键词检索：pg_trgm（ILIKE，中文友好）+ 英文 FTS（to_tsvector/ts_rank）取出候选页；
 *   2) 图谱重排：对候选集叠加 4-信号 relevance，并补充关联页。
 * 第一版不含向量检索（search.vector = false）。
 *
 * 中文没有空格，若把整句（如「什么是概念？」）直接拿去 ILIKE 匹配，几乎必然零召回。
 * 因此这里内置一个「简单分词」：CJK 片段切 2-gram，拉丁片段按词切分，再过滤疑问词，
 * 最终在**同一条 SQL** 里用 OR 展开（而不是发 N 次查询，避免重复载入图谱）。
 */

export interface SearchHit {
  id: string;
  path: string;
  type: string | null;
  title: string | null;
  snippet: string;
  keywordScore: number;
  graphScore: number;
  score: number;
  sourceId: string | null;
  /** 所属领域：跨领域检索时前端用它分组/标注，单领域时也照常返回。 */
  projectId: string;
}

export interface SearchResult {
  hits: SearchHit[];
  related: Array<{ id: string; path: string; title: string | null; score: number; projectId: string | null }>;
}

/** 一次检索最多展开多少个词（约束 SQL 体积与命中噪声）。 */
const MAX_TERMS = 8;

/** 疑问/功能词：作为检索词没有区分度。 */
const STOPWORDS = new Set([
  '什么', '么是', '为什么', '为何', '怎么', '如何', '是否', '哪些', '哪个', '请问',
  '介绍', '说明', '解释', '可以', '应该', '需要', '我们', '你们', '这个', '那个',
  '以及', '并且', '但是', '的', '是', '了', '和', '与', '或',
]);

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

/**
 * 简单内置分词：
 *   - CJK 连续片段 → 相邻 2-gram（如「检索增强」→ 检索/索增/增强），覆盖无空格语言；
 *   - 拉丁/数字片段 → 原词（长度 ≥ 2）；
 *   - 过滤疑问词与去重，限量 MAX_TERMS。
 */
export function extractSearchTerms(query: string): string[] {
  const terms: string[] = [];
  // 按非字母数字非 CJK 的字符切段（保留 CJK 连续段以便做 2-gram）
  const segments = query.split(/[^\p{L}\p{N}]+/u).filter((s) => s !== '');

  for (const seg of segments) {
    if (!CJK_RE.test(seg)) {
      if (seg.length >= 2) terms.push(seg.toLowerCase());
      continue;
    }
    // CJK 段内可能有混排，逐字符扫描：CJK 走 2-gram，拉丁字母数字攒成词
    let latin = '';
    const flushLatin = (): void => {
      if (latin.length >= 2) terms.push(latin.toLowerCase());
      latin = '';
    };
    let prevCjk = '';
    for (const ch of seg) {
      if (CJK_RE.test(ch)) {
        flushLatin();
        if (prevCjk !== '') terms.push(prevCjk + ch);
        prevCjk = ch;
      } else {
        prevCjk = '';
        latin += ch;
      }
    }
    flushLatin();
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const t of terms) {
    if (t.length < 2 || STOPWORDS.has(t) || seen.has(t)) continue;
    seen.add(t);
    result.push(t);
    if (result.length >= MAX_TERMS) break;
  }
  return result;
}

interface CandidateRow {
  id: string;
  path: string;
  type: string | null;
  title: string | null;
  body: string | null;
  source_id: string | null;
  project_id: string;
  keyword_score: string | number;
}

/**
 * $1 原始查询（用于英文 FTS 与整句精确短语加分）
 * $2 整句 ILIKE 模式
 * $3 project_id 数组（单领域一个元素，跨领域是全部领域）
 * $4 分词后的 ILIKE 模式数组（OR 展开）
 * $5 limit
 */
const CANDIDATE_SQL = `
  SELECT p.id, p.path, p.type, p.title, p.body, p.source_id, p.project_id,
         ( CASE WHEN p.title ILIKE $2 THEN 2.0 ELSE 0 END
         + CASE WHEN p.path  ILIKE $2 THEN 1.5 ELSE 0 END
         + CASE WHEN p.body  ILIKE $2 THEN 1.0 ELSE 0 END
         + COALESCE(ts_rank(to_tsvector('simple', coalesce(p.title, '') || ' ' || coalesce(p.body, '')),
                            plainto_tsquery('simple', $1)), 0)
         + 2.0 * ( SELECT count(*) FROM unnest($4::text[]) AS t(term) WHERE p.title ILIKE t.term )
         + 1.5 * ( SELECT count(*) FROM unnest($4::text[]) AS t(term) WHERE p.path  ILIKE t.term )
         + 0.5 * ( SELECT count(*) FROM unnest($4::text[]) AS t(term) WHERE p.body  ILIKE t.term )
         ) AS keyword_score
    FROM wiki_pages p
   WHERE p.project_id = ANY($3::uuid[])
     AND ( EXISTS ( SELECT 1 FROM unnest($4::text[]) AS t(term)
                     WHERE p.title ILIKE t.term OR p.path ILIKE t.term OR p.body ILIKE t.term )
        OR to_tsvector('simple', coalesce(p.title, '') || ' ' || coalesce(p.body, ''))
             @@ plainto_tsquery('simple', $1) )
   ORDER BY keyword_score DESC
   LIMIT $5`;

/** 摘要定位：优先用「真正命中的词」去定位，整句命中不了时也能取到相关片段。 */
function snippetOf(body: string | null, keyword: string, terms: string[]): string {
  if (!body) return '';
  const lower = body.toLowerCase();
  const probes = [keyword, ...terms];
  for (const p of probes) {
    if (p === '') continue;
    const idx = lower.indexOf(p.toLowerCase());
    if (idx === -1) continue;
    const start = Math.max(0, idx - 80);
    return body.slice(start, start + 240);
  }
  return body.slice(0, 240);
}

export async function search(
  projectIds: string | string[],
  keyword: string,
  limit = 20,
): Promise<SearchResult> {
  const ids = Array.isArray(projectIds) ? projectIds : [projectIds];
  const q = keyword.trim();
  if (!q || ids.length === 0) return { hits: [], related: [] };

  // 分词：中文整句切 2-gram，英文按词；全部为空时退回整句
  const extracted = extractSearchTerms(q);
  const terms = extracted.length > 0 ? extracted : [q];
  const patterns = terms.map((t) => `%${t}%`);

  const candidates = await query<CandidateRow>(CANDIDATE_SQL, [q, `%${q}%`, ids, patterns, limit * 4]);
  if (candidates.length === 0) return { hits: [], related: [] };

  const graph = await loadGraph(ids);

  // 图谱重排：一个候选页与其它候选页的互相关注度，作为命中质量的补充信号。
  // 注意 4-信号 relevance 是「与某一个页面」的成对分数：在候选集里两两求和会随候选数量线性放大，
  // 实测候选 15 页、图较密时 graphScore 可达 ~120，而 keywordScore 只有 1.5，
  // 排序因此退化成「按连接度」，把精确命中的页面挤到后面。
  // 取两两平均把它压回与 keywordScore 同量级，恢复「图谱只做重排」的定位（设计文档 §4.4）。
  const hits: SearchHit[] = candidates.map((c) => {
    const keywordScore = Number(c.keyword_score);
    let graphSum = 0;
    for (const other of candidates) {
      if (other.id === c.id) continue;
      graphSum += calculateRelevance(graph, c.id, other.id);
    }
    const graphScore = candidates.length > 1 ? graphSum / (candidates.length - 1) : 0;
    return {
      id: c.id,
      path: c.path,
      type: c.type,
      title: c.title,
      snippet: snippetOf(c.body, q, terms),
      keywordScore,
      graphScore,
      score: keywordScore + graphScore,
      sourceId: c.source_id,
      projectId: c.project_id,
    };
  });

  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, limit);

  // 关联页：从 Top 命中出发沿图谱扩展（含「共享来源」的页面）
  const relatedMap = new Map<
    string,
    { id: string; path: string; title: string | null; score: number; projectId: string | null }
  >();
  const titleById = new Map(
    candidates.map((c) => [c.id, { path: c.path, title: c.title, projectId: c.project_id }]),
  );
  for (const hit of top.slice(0, 5)) {
    for (const rel of relatedPages(graph, hit.id, 5)) {
      if (top.some((h) => h.id === rel.id)) continue;
      const known = titleById.get(rel.id);
      const existing = relatedMap.get(rel.id);
      if (existing && existing.score >= rel.score) continue;
      relatedMap.set(rel.id, {
        id: rel.id,
        path: known?.path ?? '',
        title: known?.title ?? null,
        score: rel.score,
        projectId: known?.projectId ?? null,
      });
    }
  }

  // 关联页可能来自候选集之外（如「共享来源但不含关键词」的页），需补全 path/title/project，
  // 否则前端拿到的是一条无法跳转的空链接（跨领域视图下还会去错的领域找）。
  const missing = [...relatedMap.values()].filter((r) => r.path === '').map((r) => r.id);
  if (missing.length > 0) {
    const filled = await query<{ id: string; path: string; title: string | null; project_id: string }>(
      'SELECT id, path, title, project_id FROM wiki_pages WHERE id = ANY($1)',
      [missing],
    );
    for (const row of filled) {
      const entry = relatedMap.get(row.id);
      if (entry) {
        entry.path = row.path;
        entry.title = row.title;
        entry.projectId = row.project_id;
      }
    }
  }

  return {
    hits: top,
    related: [...relatedMap.values()].sort((a, b) => b.score - a.score).slice(0, 10),
  };
}