/**
 * 页面身份（page identity）：判定「本文提到的主题」与「wiki 里已有页面」是不是同一个东西。
 *
 * 背景：页面在 DB 里靠 (project_id, path) 唯一，path 是大小写敏感、目录敏感的字面量，
 * 于是同一主题很容易被编译成多页：`entities/Coherent.md` 与 `entities/coherent.md`、
 * `concepts/微环调制器.md` 与 `entities/微环调制器.md`、`concepts/共封装光学.md` 与 `concepts/CPO.md`。
 * 前三类（大小写、目录、分隔符差异）可以用归一化键确定性识别；最后一类（同义不同名）
 * 只能靠把「已有页面清单（带摘要/别名/入链）」喂给 LLM 来判断，本文件负责前者，
 * prompts.ts 负责后者。
 */

/** 一个已有页面在提示词里的画像：LLM 靠它判断「清单里这页讲的是不是本文的同一个主题」。 */
export interface PageCandidate {
  path: string;
  title: string | null;
  type: string | null;
  /** 正文开头若干字符（已折叠空白），是 LLM 判同义的主要依据。 */
  excerpt: string;
  /** frontmatter.aliases：同一主题的其它叫法（如 CPO / co-packaged optics）。 */
  aliases: string[];
  /** 入链数：既是「这页有多重要」的信号，也是候选清单的排序依据。 */
  inlinks: number;
}

/** 候选页清单条数上限：入链数降序取前 N 条，兼顾提示词体积与「枢纽页必在清单里」。 */
export const MAX_PAGE_CANDIDATES = 400;

/** 路径/标题归一化时要抹掉的字符：空白与各类分隔符、成对括号。 */
const SEPARATOR_RE = /[\s\-_·・.,，。、:：;；!！?？'"“”‘’()（）[\]【】{}<>《》/\\|]+/g;

/**
 * 归一化键：大小写、扩展名、目录、空白与分隔符差异全部抹平后剩下的名字。
 *
 * 刻意**忽略目录**：`concepts/微环调制器.md` 与 `entities/微环调制器.md` 属于「同一主题被
 * 判成了不同类型」，也应该收敛到一页（保留先存在的那页的类型），而不是共存两页。
 * 也刻意**不**做同义词/缩写归并（CPO vs 共封装光学）——那需要语义判断，交给 LLM。
 */
export function normalizePageKey(pathOrTitle: string): string {
  const base = pathOrTitle.replace(/\\/g, '/').split('/').pop() ?? pathOrTitle;
  const stem = base.replace(/\.md$/i, '');
  return stem.toLowerCase().replace(SEPARATOR_RE, '');
}

/** 标题归一化：与路径同规则（标题里没有目录，等价于对 basename 归一化）。 */
export function normalizeTitleKey(title: string): string {
  return normalizePageKey(title);
}

/**
 * 是不是「主题页」（concept/entity）。只有主题页才允许跨目录归并：
 * source/query/synthesis 这类页即便与概念页同名也是不同的东西
 * （sources/CPO.md 是本来源的摘要页，不该被并进 concepts/CPO.md）。
 */
export function isTopicPage(type: string | null, path: string): boolean {
  return type === 'concept' || type === 'entity'
    || path.startsWith('concepts/')
    || path.startsWith('entities/');
}

/** 已有页面的索引：三种查法，供「LLM 给的路径 → 实际落库路径」的校验与回填使用。 */
export interface PageIndex {
  byKey: Map<string, PageCandidate>;
  byPath: Map<string, PageCandidate>;
  byTitle: Map<string, PageCandidate>;
}

/**
 * 建立索引。candidates 必须按「入链数降序」传入：同一归一化键撞车时（如大小写重复页），
 * 先出现的那页被当成正主，让入链多的那页胜出，避免把链接收敛到冷门页上。
 */
export function buildPageIndex(candidates: PageCandidate[]): PageIndex {
  const byKey = new Map<string, PageCandidate>();
  const byPath = new Map<string, PageCandidate>();
  const byTitle = new Map<string, PageCandidate>();
  for (const c of candidates) {
    // 任意页面都能按「整条路径忽略大小写」命中（entities/Coherent.md 与 entities/coherent.md）
    byPath.set(c.path.toLowerCase(), c);
    // 跨目录归并只对主题页生效，避免把 sources/CPO.md 之类的同名摘要页也并进概念页
    if (!isTopicPage(c.type, c.path)) continue;
    const key = normalizePageKey(c.path);
    if (key && !byKey.has(key)) byKey.set(key, c);
    const titleKeys = [c.title ?? '', ...c.aliases].map(normalizeTitleKey).filter((k) => k !== '');
    for (const k of titleKeys) if (!byTitle.has(k)) byTitle.set(k, c);
  }
  return { byKey, byPath, byTitle };
}

/** LLM 在分析阶段给出的页面：必须声明是新建还是复用既有页。 */
export interface SuggestedPage {
  /** 落库路径；action=existing 时是既有页的确切路径。 */
  path: string;
  type: string;
  title: string;
  action: 'new' | 'existing';
}

export interface ReconcileResult {
  pages: SuggestedPage[];
  /** LLM 原始路径 → 校正后的落库路径（含「两页并成一页」的合并）。 */
  remap: Map<string, string>;
}

/**
 * 校验并回填 suggested_pages：LLM 说的路径必须真的对应一页，且不能是既有页的「另一种写法」。
 *
 * 逐条按以下顺序判定（命中即停）：
 *   1. 路径忽略大小写后精确命中既有页 → existing（大小写/前缀差异不该另建页）；
 *   2. action=existing 但路径对不上 → 退化为按归一化键、再按标题/别名找（LLM 抄错路径的兜底）；
 *   3. action=new 时若归一化键或标题命中既有页 → 改判 existing（目录/分隔符差异导致的重复建页）；
 *   4. 都不命中 → 保持 new。
 * 多条 suggested_pages 收敛到同一页时只保留第一条，其余记为 remap（图片归属等引用一并跟过去）。
 */
export function reconcileSuggestedPages(
  pages: SuggestedPage[],
  index: PageIndex,
): ReconcileResult {
  const remap = new Map<string, string>();
  const out: SuggestedPage[] = [];
  const takenPaths = new Set<string>();

  const find = (path: string, title: string): PageCandidate | undefined =>
    index.byPath.get(path.trim().toLowerCase())
    ?? index.byKey.get(normalizePageKey(path))
    ?? (title ? index.byTitle.get(normalizeTitleKey(title)) : undefined);

  for (const page of pages) {
    const hit = find(page.path, page.title);
    const canonical = hit
      ? { path: hit.path, type: hit.type ?? page.type, title: hit.title ?? page.title, action: 'existing' as const }
      : { ...page, action: 'new' as const };

    if (canonical.path !== page.path) remap.set(page.path, canonical.path);
    // 同一批里两页收敛到同一路径：保留先到的，后来者只登记 remap
    if (takenPaths.has(canonical.path)) continue;
    takenPaths.add(canonical.path);
    out.push(canonical);
  }

  return { pages: out, remap };
}

/**
 * 校正生成阶段实际写出的 block 路径：若它与既有页同键（大小写/目录/分隔符差异），
 * 一律改写为既有页路径，避免落库时凭空多出一页。
 *
 * 这是最后一道确定性防线 —— 提示词已经要求 LLM 只用 suggested_pages 里的路径，
 * 但实测模型仍会写出 `concepts/CPO技术.md` 这类「自认为不重名」的新路径。
 */
export function canonicalizeBlockPath(path: string, index: PageIndex): string {
  const exact = index.byPath.get(path.trim().toLowerCase());
  if (exact) return exact.path;
  const byKey = index.byKey.get(normalizePageKey(path));
  return byKey ? byKey.path : path;
}
