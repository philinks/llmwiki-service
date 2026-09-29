import { dump as dumpYaml } from 'js-yaml';
import { closePool, query, withTransaction } from '../db';
import { getLlmClient, type ChatMessage } from '../llm';
import { createLogger } from '../logger';
import { rebuildProjectCommunities } from './community-rebuild';
import { isTopicPage, normalizePageKey } from './pageIdentity';
import {
  appendLog,
  extractWikilinks,
  sha256Hex,
  syncLinks,
  upsertPage,
  writeWikiFile,
} from './wikiStore';

/**
 * 灰色（失效）互链的周期性修复（默认 dry-run，加 --apply 才落库）。
 *
 * 现象：正文里保留了 `[[concepts/PAM4]]` 这类 `[[ ]]`，但库里没有对应页面，
 * 后端 syncLinks 解析不到就静默跳过（不写悬空边），前端 WikiMarkdown 解析不到
 * 就渲染成灰色不可点的死链。
 *
 * 三类成因与本脚本的对策：
 *   1. 写法差异（.md/大小写/目录/分隔符）→ 确定性解析后把链接改写成规范 path；
 *   2. 同义不同名（EML调制器 vs EML器件）→ 确定性解析不到的**高频**目标交给 LLM
 *      在候选页清单里找同义页，命中则把该叫法写进那页 frontmatter.aliases 并改写链接；
 *   3. 库里确实没有这个主题（模型编的机构/概念）→ 出现次数 ≥ --stub-threshold 的
 *      自动建「待建」stub 页让链接可点，长尾的去掉 [[ ]] 降级为纯文本。
 *
 * 用法：
 *   node dist/worker/repair-links.js --project=光通信              # dry-run，只看报告
 *   node dist/worker/repair-links.js --project=光通信 --apply      # 真正修复
 *   node dist/worker/repair-links.js --all --apply
 *   node dist/worker/repair-links.js --project=光通信 --apply --no-llm
 *   node dist/worker/repair-links.js --project=光通信 --apply --stub-threshold=10
 *
 * 落库前会检查 ingest 队列是否空闲：在飞任务的 generate 步读的是任务开始时的正文，
 * 此刻改写同一页会被任务结束时的整页覆盖冲掉。队列非空时本脚本**跳过**（不报错），
 * 这样挂成 CronJob 时遇到忙碌的夜晚只会跳过一轮，不会把 job 标成 failed。
 */

const log = createLogger({ mod: 'worker', sub: 'repair-links' });

/** LLM 归并时附在候选页清单里的摘要长度（够判同义即可）。 */
const CANDIDATE_EXCERPT_CHARS = 40;
/** 一次 LLM 请求里塞多少个悬空目标（批量调用，省 token 也省往返）。 */
const LLM_BATCH = 10;
/** 每个悬空目标在提示词里附带的候选页条数（二元组相似度预筛后）。 */
const SHORTLIST_SIZE = 15;

interface PageRow {
  id: string;
  path: string;
  type: string | null;
  title: string | null;
  body: string;
  frontmatter: Record<string, unknown>;
  aliases: string[];
  inlinks: number;
}

interface ProjectRow {
  id: string;
  name: string;
}

/** 悬空目标：以「小写目标名」聚合，count 是全部写法加起来的总出现次数。 */
interface DanglingTarget {
  /** 首次出现的原始写法（报告与写别名时用它）。 */
  name: string;
  count: number;
}

type Plan =
  /** 归并到既有页（LLM 判定的同义页）。 */
  | { kind: 'merge'; path: string }
  /** 建 stub 页让链接可点。 */
  | { kind: 'stub'; path: string; type: string; title: string }
  /** 降级为纯文本。 */
  | { kind: 'degrade' };

interface PageChange {
  id: string;
  path: string;
  body: string;
  frontmatter: Record<string, unknown>;
}

function parseArgs(argv: string[]): {
  project: string | null;
  all: boolean;
  apply: boolean;
  force: boolean;
  llm: boolean;
  stubThreshold: number;
  llmMin: number;
  llmLimit: number;
} {
  let project: string | null = null;
  let all = false;
  let apply = false;
  let force = false;
  let llm = true;
  let stubThreshold = 5;
  let llmMin = 3;
  let llmLimit = 100;
  for (const arg of argv) {
    if (arg.startsWith('--project=')) project = arg.slice('--project='.length).trim() || null;
    else if (arg === '--all') all = true;
    else if (arg === '--apply') apply = true;
    else if (arg === '--force') force = true;
    else if (arg === '--no-llm') llm = false;
    else if (arg.startsWith('--stub-threshold=')) stubThreshold = Number(arg.slice(17)) || 0;
    else if (arg.startsWith('--llm-min=')) llmMin = Number(arg.slice(10)) || 0;
    else if (arg.startsWith('--llm-limit=')) llmLimit = Number(arg.slice(12)) || 0;
  }
  return { project, all, apply, force, llm, stubThreshold, llmMin, llmLimit };
}

async function loadProjects(project: string | null, all: boolean): Promise<ProjectRow[]> {
  if (project) {
    const row = await query<ProjectRow>(
      `SELECT id, name FROM projects WHERE name = $1 OR id::text = $1`,
      [project],
    );
    if (!row[0]) throw new Error(`project 不存在: ${project}`);
    return [row[0]];
  }
  if (!all) throw new Error('请指定 --project=<领域名或 id>，或 --all');
  return query<ProjectRow>(`SELECT id, name FROM projects ORDER BY name`);
}

async function loadPages(projectId: string): Promise<PageRow[]> {
  const rows = await query<Omit<PageRow, 'inlinks' | 'aliases'> & { inlinks: string }>(
    `SELECT p.id, p.path, p.type, p.title, coalesce(p.body, '') AS body,
            coalesce(p.frontmatter, '{}'::jsonb) AS frontmatter,
            (SELECT count(*) FROM wiki_links l WHERE l.to_page = p.id) AS inlinks
       FROM wiki_pages p
      WHERE p.project_id = $1
      ORDER BY p.path`,
    [projectId],
  );
  return rows.map((r) => {
    const raw = r.frontmatter?.aliases;
    const aliases = Array.isArray(raw) ? raw.filter((a): a is string => typeof a === 'string') : [];
    return { ...r, aliases, inlinks: Number(r.inlinks) };
  });
}

const stripMd = (value: string): string => value.replace(/\.md$/i, '');

/** 去掉 ./ 前缀、反斜杠与 #锚点，与前端 resolveLink / 后端 syncLinks 同口径。 */
function cleanTarget(target: string): string {
  return target.trim().replace(/^\.\//, '').replace(/\\/g, '/').split('#')[0]?.trim() ?? '';
}

/** 后端解析索引：五种查法（与 syncLinks 一致，另加归一化键，用于抹平分隔符差异）。 */
interface ResolveIndex {
  byPath: Map<string, string>;
  byTitle: Map<string, string>;
  byBasename: Map<string, string>;
  byKey: Map<string, string>;
  byAlias: Map<string, string>;
}

/**
 * 建索引。pages 必须按入链降序传入：同一查法撞车时（跨目录同名、大小写重复页）
 * 先出现的那页胜出，让链接收敛到图谱枢纽上而不是冷门页。
 */
function buildResolveIndex(pages: PageRow[]): ResolveIndex {
  const index: ResolveIndex = {
    byPath: new Map(),
    byTitle: new Map(),
    byBasename: new Map(),
    byKey: new Map(),
    byAlias: new Map(),
  };
  for (const page of pages) {
    const pathLower = page.path.toLowerCase();
    if (!index.byPath.has(pathLower)) index.byPath.set(pathLower, page.path);

    const basename = stripMd(page.path.split('/').pop() ?? page.path).toLowerCase();
    if (basename && !index.byBasename.has(basename)) index.byBasename.set(basename, page.path);

    if (isTopicPage(page.type, page.path)) {
      // 归一化键忽略目录/大小写/分隔符：entities/PAM4 与 concepts/PAM-4 视为同一主题
      const key = normalizePageKey(page.path);
      if (key && !index.byKey.has(key)) index.byKey.set(key, page.path);
    }
    for (const name of [page.title ?? '', ...page.aliases]) {
      const lower = name.trim().toLowerCase();
      if (lower && !index.byTitle.has(lower)) index.byTitle.set(lower, page.path);
    }
    for (const alias of page.aliases) {
      const lower = alias.trim().toLowerCase();
      if (lower && !index.byAlias.has(lower)) index.byAlias.set(lower, page.path);
    }
  }
  return index;
}

/** 后端口径解析：命中返回目标页的规范 path，解析不到返回 null。 */
function resolveTarget(target: string, index: ResolveIndex): string | null {
  const cleaned = cleanTarget(target);
  if (!cleaned) return null;
  const stem = stripMd(cleaned).toLowerCase();
  const lower = cleaned.toLowerCase();
  const direct =
    index.byPath.get(lower) ??
    index.byPath.get(`${lower}.md`) ??
    index.byPath.get(stem) ??
    index.byTitle.get(lower) ??
    index.byBasename.get(stem) ??
    index.byKey.get(normalizePageKey(stem)) ??
    index.byAlias.get(lower);
  if (direct) return direct;
  // 目标带了目录前缀，但库里其实按标题/主干命名：如正文写 [[concepts/光路交换 (OCS)]]，
  // 实际页面是 concepts/OCS.md（title 恰为「光路交换 (OCS)」）。此时按整串查不到，
  // 剥掉目录前缀只留最后一段，再按 title / 文件名主干 / 归一化键试一次。
  // 命中后由确定性改写把链接写成规范 path，前端口径（只认 path/主干/title）即可解析。
  if (stem.includes('/')) {
    const last = stem.split('/').pop() ?? '';
    if (last) {
      return (
        index.byTitle.get(last) ??
        index.byBasename.get(last) ??
        index.byKey.get(normalizePageKey(last)) ??
        null
      );
    }
  }
  return null;
}

/**
 * 前端口径能否解析（WikiMarkdown.resolveLink）：path / path.md / title / 文件名主干。
 * 前端**不认识 aliases**，所以「只有后端别名能解析」的链接在前端仍是灰的，必须改写正文。
 */
function makeFrontendChecker(pages: PageRow[]): (target: string) => boolean {
  const paths = new Set<string>();
  const bases = new Set<string>();
  const titles = new Set<string>();
  for (const page of pages) {
    paths.add(stripMd(page.path));
    bases.add(stripMd(page.path.split('/').pop() ?? page.path));
    if (page.title) titles.add(page.title);
  }
  return (target: string) => {
    const raw = target.trim();
    const stem = stripMd(raw);
    return paths.has(stem) || bases.has(stem) || titles.has(raw);
  };
}

/** 保留页最终落盘的 Markdown：frontmatter（YAML）+ 正文。 */
function renderPage(frontmatter: Record<string, unknown>, body: string): string {
  if (Object.keys(frontmatter).length === 0) return body;
  const yaml = dumpYaml(frontmatter, { lineWidth: 200 }).trimEnd();
  return `---\n${yaml}\n---\n\n${body}`;
}

/** 已知目录 → 页面类型；stub 页的 type 由目标路径的目录决定。 */
const KNOWN_DIRS: Record<string, string> = {
  concepts: 'concept',
  entities: 'entity',
  sources: 'source',
  query: 'query',
  synthesis: 'synthesis',
  comparison: 'comparison',
};

/** 悬空目标 → stub 页的 path/type/title（无目录前缀时默认放 concepts/）。 */
function stubFor(target: string): { path: string; type: string; title: string } | null {
  const cleaned = cleanTarget(target);
  if (!cleaned) return null;
  const stem = stripMd(cleaned);
  const slash = stem.indexOf('/');
  let dir = 'concepts';
  let name = stem;
  if (slash !== -1) {
    const head = stem.slice(0, slash).toLowerCase();
    if (KNOWN_DIRS[head]) {
      dir = head;
      name = stem.slice(slash + 1);
    }
  }
  name = name.trim();
  if (!name) return null;
  return { path: `${dir}/${name}.md`, type: KNOWN_DIRS[dir] ?? 'concept', title: name };
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** 从 LLM 输出里取出 JSON 数组（允许被 ```json 包裹或前后带解释文字）。 */
function parseJsonArray(text: string): Array<Record<string, unknown>> {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object');
  } catch {
    return [];
  }
}

/**
 * 字符二元组（bigram）：中英文混排下算「候选短名单」相似度用的。
 * 中文没有词边界，二元组是无需分词的通用近似；英文/型号（EML、PAM4）会自然切出字母二元组。
 */
function bigrams(value: string): Set<string> {
  const text = value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const out = new Set<string>();
  if (text.length === 0) return out;
  if (text.length === 1) {
    out.add(text);
    return out;
  }
  for (let i = 0; i + 2 <= text.length; i += 1) out.add(text.slice(i, i + 2));
  return out;
}

/** 二元组余弦相似度：只用来排序候选，判定同义仍然交给 LLM。 */
function bigramCosine(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return shared / Math.sqrt(a.size * b.size);
}

/**
 * 为一个悬空目标挑出候选短名单。
 *
 * 早期做法是把全部 415 个主题页一次性喂给模型，让它自己找 —— 实测模型在长清单里
 * 经常「看不见」`concepts/EML器件.md` 这种冷门页，同一批输入两次跑出的结果都不一样。
 * 这里先用二元组相似度做确定性预筛（只排序、不做判定），把清单压到十几条，模型只需在
 * 少量高度相关的候选里做「是/不是」判断，结果稳定得多，token 也省一个数量级。
 */
function shortlistFor(
  target: string,
  candidates: PageRow[],
  grams: Map<string, Set<string>>,
  size: number,
): PageRow[] {
  const targetGrams = bigrams(stripMd(cleanTarget(target)));
  const scored = candidates
    .map((page) => ({ page, score: bigramCosine(targetGrams, grams.get(page.path) ?? new Set()) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.page.inlinks - a.page.inlinks);
  return scored.slice(0, size).map((item) => item.page);
}

function buildMergeMessages(
  targets: DanglingTarget[],
  shortlists: Map<string, PageRow[]>,
): ChatMessage[] {
  const blocks: string[] = [];
  targets.forEach((target, i) => {
    const options = shortlists.get(target.name.toLowerCase()) ?? [];
    const lines = options.map((page) => {
      const alias = page.aliases.length > 0 ? `｜别名: ${page.aliases.join('、')}` : '';
      const excerpt = page.body.replace(/\s+/g, ' ').slice(0, CANDIDATE_EXCERPT_CHARS);
      return `  - ${page.path}｜标题: ${page.title ?? ''}${alias}｜摘要: ${excerpt}`;
    });
    blocks.push(
      `### ${i + 1}. ${target.name}`,
      ...(lines.length > 0 ? lines : ['  （没有名字相近的既有页面）']),
      '',
    );
  });

  const system = [
    '你是 wiki 维护助手，负责判断「悬空链接的目标名」是否其实指的是「候选页面」里的某一页。',
    '只有两者是**同一主题的不同叫法**时才算命中：中英文全称/缩写、型号写法、别名、标点与分隔符差异、目录放错（concept 与 entity 混用）。',
    '以下情况**不算**命中，一律给 null：',
    '  - 一个是上位通用概念、另一个是它下面的具体实现/厂商专有设计或产品型号'
      + '（如「行波电极」是通用概念，「Trail行波电极」是某厂商的专有设计，不能并）；',
    '  - 只是名字里含有相同的词但讲的是不同主题（如「行波电极」与「Coherent 行波电极高速 EML 方案」）；',
    '  - 目标名是候选页的下位细分主题（该细分应当自己成页，不能并进上位页）。',
    '候选清单是机器按名字相似度预筛的，**必然包含不相干的页面**，宁缺勿滥。',
    '',
    '【示例】',
    '  目标 concepts/EML调制器，候选含 concepts/EML器件.md（EML 电吸收调制激光器）→ 命中，'
      + '两者是同一器件的不同叫法。',
    '  目标 concepts/硅光技术，候选含 concepts/硅光子学.md（Silicon Photonics）→ 命中，中英文/简称差异。',
    '  目标 concepts/行波电极，候选含 concepts/Trail行波电极.md（某厂商 TFLN 专有电极设计）→ null，上位概念。',
    '  目标 entities/浙江大学，候选里没有同义机构页 → null，库里确实没有。',
    '只输出 JSON 数组，不要输出任何解释、前后缀或 Markdown 代码围栏。',
  ].join('\n');

  const user = [
    '【待判断的悬空链接目标及其候选页面】',
    ...blocks,
    '【输出要求】',
    '为上面每一个目标输出一项，形如：',
    '  {"target": "<原样照抄该目标名>", "match": "<候选里的 path>" 或 null, "confidence": "high"|"low"}',
    'target 必须是上面 ### 标题里的字符串本身，不要加编号、括号等任何附加文字。',
    '只有当你**确定**目标名与某个候选是同一主题时才给 match 且 confidence 填 high；',
    '任何犹豫、部分相似、上位/下位关系，都请给 null 或 confidence 填 low（low 会被忽略）。',
    'match 必须是候选里出现过的 path 原文，绝不编造候选之外的路径。',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * 归一化模型回抄的目标名：去掉可能被一并抄进来的「（出现 N 次）」之类括号后缀与首尾空白。
 * 实测模型会把「1. concepts/EML调制器（出现 34 次）」整行抄进 target，
 * 于是 target 与我们的目标名对不上、归并结果全部作废（悄悄退化成建 stub）。
 */
function normalizeEcho(value: string): string {
  return value
    .replace(/[（(][^）)]*[）)]\s*$/u, '')
    .replace(/^\d+[.、)]\s*/, '')
    .trim()
    .toLowerCase();
}

/**
 * 让 LLM 在候选页清单里为高频悬空目标找同义页，返回「小写目标名 → 既有页 path」。
 * 只对出现次数 ≥ llmMin 的目标调用（长尾交给 stub/降级，避免把 token 花在一次性名词上）。
 */
async function llmMergeTargets(
  targets: DanglingTarget[],
  pages: PageRow[],
  llmMin: number,
  llmLimit: number,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const eligible = targets.filter((t) => t.count >= llmMin).slice(0, llmLimit);
  if (eligible.length === 0) return result;

  const candidates = pages.filter((page) => isTopicPage(page.type, page.path));
  const pathByLower = new Map(candidates.map((page) => [page.path.toLowerCase(), page.path]));
  const grams = new Map(candidates.map((page) => [page.path, bigrams(stripMd(page.path))]));

  const llm = getLlmClient();
  for (const batch of chunk(eligible, LLM_BATCH)) {
    // 归一化回抄名 → 我们的目标键：模型偶尔会把编号/次数抄进 target，这里做一次兜底还原
    const keyByEcho = new Map(batch.map((t) => [normalizeEcho(t.name), t.name.toLowerCase()]));
    const shortlists = new Map(
      batch.map((t) => [t.name.toLowerCase(), shortlistFor(t.name, candidates, grams, SHORTLIST_SIZE)]),
    );
    let text: string;
    try {
      text = await llm.chat(buildMergeMessages(batch, shortlists), {
        maxTokens: 2048,
        // temperature 0：同一份输入要能得出同一份结论，否则「归并 or 建重复页」会在两次运行间摇摆
        temperature: 0,
        thinking: false,
      });
    } catch (err) {
      log.warn('llm merge batch failed, skipped', { err: String(err) });
      continue;
    }
    for (const item of parseJsonArray(text)) {
      const echo = typeof item.target === 'string' ? item.target : '';
      const match = typeof item.match === 'string' ? item.match.trim() : '';
      if (!echo || !match) continue;
      // 只接受 high：模型对「上位/下位」这类近似关系常常给 low，静默采纳会把链接并错页
      if (item.confidence !== 'high') {
        log.debug('llm merge low confidence, ignored', { target: echo.slice(0, 80), match });
        continue;
      }
      const key = keyByEcho.get(normalizeEcho(echo));
      if (!key) {
        log.warn('llm returned unknown target, ignored', { target: echo.slice(0, 80) });
        continue;
      }
      // 只接受清单里真实存在的 path：模型偶尔会编一个「看起来合理」的路径
      const canonical = pathByLower.get(match.toLowerCase());
      if (canonical) result.set(key, canonical);
    }
  }
  return result;
}

async function repairProject(
  project: ProjectRow,
  opts: ReturnType<typeof parseArgs>,
): Promise<void> {
  const pages = await loadPages(project.id);
  // 入链降序：索引撞车时让枢纽页胜出（与 pageIdentity.buildPageIndex 同约定）
  const sorted = [...pages].sort(
    (a, b) => b.inlinks - a.inlinks || a.path.localeCompare(b.path),
  );
  const index = buildResolveIndex(sorted);
  const frontendResolvable = makeFrontendChecker(pages);

  // ---- 1. 确定性校正：能解析的直接改写成规范 path；解析不到的登记为悬空 ----
  const dangling = new Map<string, DanglingTarget>();
  const firstPass = new Map<string, string>();
  let canonicalized = 0;
  for (const page of pages) {
    const out = page.body.replace(/\[\[([^[\]]+?)\]\]/g, (whole, inner: string) => {
      const bar = inner.indexOf('|');
      const targetRaw = (bar === -1 ? inner : inner.slice(0, bar)).trim();
      const rest = bar === -1 ? '' : inner.slice(bar);
      if (!targetRaw) return whole;
      // 前端本来就能解析的写法不必动（改动正文有成本，也会让 diff 变吵）
      if (frontendResolvable(targetRaw)) return whole;
      const hit = resolveTarget(targetRaw, index);
      if (hit) {
        canonicalized += 1;
        return `[[${hit}${rest}]]`;
      }
      const key = targetRaw.toLowerCase();
      const seen = dangling.get(key);
      if (seen) seen.count += 1;
      else dangling.set(key, { name: targetRaw, count: 1 });
      return whole;
    });
    if (out !== page.body) firstPass.set(page.id, out);
  }

  // ---- 2. LLM 归并：高频悬空目标里挑同义页 ----
  const targets = [...dangling.values()].sort((a, b) => b.count - a.count);
  const merged = opts.llm
    ? await llmMergeTargets(targets, sorted, opts.llmMin, opts.llmLimit)
    : new Map<string, string>();

  // ---- 3. 剩余悬空目标：高频建 stub，长尾降级纯文本 ----
  const plan = new Map<string, Plan>();
  const stubPages = new Map<string, { path: string; type: string; title: string }>();
  let stubCount = 0;
  let degradeCount = 0;
  for (const target of targets) {
    const key = target.name.toLowerCase();
    const hit = merged.get(key);
    if (hit) {
      plan.set(key, { kind: 'merge', path: hit });
      continue;
    }
    const stub = target.count >= opts.stubThreshold ? stubFor(target.name) : null;
    // path 已被占用说明索引漏了（例如目标带了未知目录前缀），不重复建页，降级处理
    if (stub && !index.byPath.has(stub.path.toLowerCase())) {
      plan.set(key, { kind: 'stub', ...stub });
      if (!stubPages.has(stub.path)) stubPages.set(stub.path, stub);
      stubCount += 1;
    } else {
      plan.set(key, { kind: 'degrade' });
      degradeCount += 1;
    }
  }

  // ---- 4. 应用计划：改写正文；归并命中时把该叫法写进目标页 aliases ----
  const aliasAdditions = new Map<string, Set<string>>();
  const finalBody = new Map<string, string>();
  let mergedRefs = 0;
  let stubbedRefs = 0;
  let degradedRefs = 0;
  for (const page of pages) {
    // 在第 1 遍（确定性改写）的结果上继续处理，否则同一页里两类链接会互相覆盖
    const base = firstPass.get(page.id) ?? page.body;
    const out = base.replace(/\[\[([^[\]]+?)\]\]/g, (whole, inner: string) => {
      const bar = inner.indexOf('|');
      const targetRaw = (bar === -1 ? inner : inner.slice(0, bar)).trim();
      const rest = bar === -1 ? '' : inner.slice(bar);
      if (!targetRaw) return whole;
      const entry = plan.get(targetRaw.toLowerCase());
      if (!entry) return whole;
      if (entry.kind === 'merge') {
        mergedRefs += 1;
        // 把该叫法写进目标页别名：下次别处再用这个名字也能直接解析
        const set = aliasAdditions.get(entry.path) ?? new Set<string>();
        set.add(targetRaw);
        aliasAdditions.set(entry.path, set);
        return `[[${entry.path}${rest}]]`;
      }
      if (entry.kind === 'stub') {
        stubbedRefs += 1;
        return `[[${entry.path}${rest}]]`;
      }
      degradedRefs += 1;
      const label = rest ? rest.slice(1).trim() : stripMd(targetRaw.split('/').pop() ?? targetRaw);
      return label || targetRaw;
    });
    if (out !== page.body) finalBody.set(page.id, out);
  }

  const changes: PageChange[] = [];
  for (const page of pages) {
    const body = finalBody.get(page.id);
    const added = aliasAdditions.get(page.path);
    if (body === undefined && !added) continue;
    let frontmatter = page.frontmatter;
    if (added) {
      const seen = new Set(page.aliases.map((a) => a.toLowerCase()));
      const nextAliases = [...page.aliases];
      for (const name of added) {
        if (seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        nextAliases.push(name);
      }
      frontmatter = { ...page.frontmatter, aliases: nextAliases };
    }
    changes.push({ id: page.id, path: page.path, body: body ?? page.body, frontmatter });
  }

  // ---- 5. 报告 ----
  const danglingRefs = targets.reduce((sum, t) => sum + t.count, 0);
  process.stdout.write(
    `[repair-links] project=${project.name} pages=${pages.length} `
      + `悬空链接=${danglingRefs} 处（${targets.length} 个不同目标）`
      + ` 确定性改写=${canonicalized} LLM归并=${merged.size} 建stub=${stubCount} 降级=${degradeCount}\n`,
  );
  for (const target of targets.slice(0, 30)) {
    const entry = plan.get(target.name.toLowerCase());
    const action =
      entry?.kind === 'merge' ? `→ 归并到 ${entry.path}`
        : entry?.kind === 'stub' ? `→ 建 stub ${entry.path}`
          : '→ 降级纯文本';
    process.stdout.write(`    ${target.count}× ${target.name} ${action}\n`);
  }
  if (targets.length > 30) process.stdout.write(`    …另有 ${targets.length - 30} 个长尾目标\n`);
  for (const [name, path] of merged) process.stdout.write(`    ~ 归并 ${name} → ${path}\n`);
  for (const stub of stubPages.values()) {
    process.stdout.write(`    + 新建 ${stub.path}（${stub.type}，${stub.title}）\n`);
  }

  if (!opts.apply) {
    process.stdout.write(
      '[repair-links] 这是 dry-run，未做任何修改（加 --apply 才会修复）\n',
    );
    return;
  }

  // ---- 6. 落库：先建 stub（后面的 syncLinks 需要能查到它们），再逐页乐观更新 ----
  const byId = new Map(pages.map((p) => [p.id, p]));
  const succeeded: PageChange[] = [];
  let skipped = 0;
  let edges = 0;
  await withTransaction(async (client) => {
    for (const stub of stubPages.values()) {
      const frontmatter = { type: stub.type, title: stub.title, tags: ['待建'] };
      await upsertPage(client, {
        projectId: project.id,
        path: stub.path,
        frontmatter,
        body: stubBody(stub.title),
        type: stub.type,
        title: stub.title,
        sourceId: null,
      });
    }
    for (const change of changes) {
      // 乐观并发：以「读到的旧正文 + 旧 frontmatter」为条件，避免覆盖并发写入的新内容。
      // 不能用 updated_at 比对 —— PG 是微秒精度、node-postgres 返回毫秒 Date，必然落空。
      const old = byId.get(change.id);
      if (!old) continue;
      const res = await client.query(
        `UPDATE wiki_pages
            SET body = $2, frontmatter = $3::jsonb, checksum = $4, updated_at = now()
          WHERE id = $1 AND body = $5 AND frontmatter = $6::jsonb`,
        [
          change.id,
          change.body,
          JSON.stringify(change.frontmatter),
          sha256Hex(renderPage(change.frontmatter, change.body)),
          old.body,
          JSON.stringify(old.frontmatter),
        ],
      );
      if ((res.rowCount ?? 0) === 0) {
        skipped += 1;
        log.warn('page changed concurrently, skipped', { path: change.path });
        continue;
      }
      succeeded.push(change);
      edges += await syncLinks(client, project.id, change.id, extractWikilinks(change.body));
    }
  });

  // ---- 7. 磁盘：DB 提交后再写文件（与 ingest 同序，文件是可重建的产物） ----
  for (const change of succeeded) {
    await writeWikiFile(project.id, change.path, renderPage(change.frontmatter, change.body));
  }
  for (const stub of stubPages.values()) {
    const frontmatter = { type: stub.type, title: stub.title, tags: ['待建'] };
    await writeWikiFile(project.id, stub.path, renderPage(frontmatter, stubBody(stub.title)));
  }

  await appendLog(
    project.id,
    `repair-links → 改写 ${canonicalized} 处写法、归并 ${mergedRefs} 处、建 ${stubPages.size} 个 stub 页`
      + `（${stubbedRefs} 处链接）、降级 ${degradedRefs} 处为纯文本`
      + `（跳过 ${skipped} 页并发冲突，重算 ${edges} 条边）`,
  );
  const stats = await rebuildProjectCommunities(project.id).catch((err: unknown) => {
    log.warn('community rebuild failed', { err: String(err) });
    return null;
  });
  process.stdout.write(
    `[repair-links] 完成：确定性改写 ${canonicalized} 处、归并 ${mergedRefs} 处、`
      + `建 ${stubPages.size} 个 stub 页、降级 ${degradedRefs} 处、重算 ${edges} 条边`
      + `（跳过 ${skipped} 页）`
      + `${stats ? `，社区重建 nodes=${stats.nodes} communities=${stats.communities}` : ''}\n`,
  );
}

/** stub 页正文：只有标题与「待补充」提示，明确标注是自动创建的占位页。 */
function stubBody(title: string): string {
  return `# ${title}\n\n> 待补充：本页由链接修复任务自动创建，尚无正文。\n`;
}

/**
 * 队列必须空闲才能落库：在飞任务的 generate 步是在任务开始时读的正文，
 * 此刻改写同一页，任务结束时的整页覆盖会把改动冲掉（实测踩过）。
 * 队列非空时**跳过本轮**（返回 false），不抛错 —— 挂成 CronJob 时只会少修一轮，不会把 job 标失败。
 */
async function queueIdle(force: boolean): Promise<boolean> {
  const rows = await query<{ n: string }>(
    `SELECT count(*) AS n FROM ingest_jobs WHERE state IN ('pending', 'running')`,
  );
  const pending = Number(rows[0]?.n ?? 0);
  if (pending === 0) return true;
  if (force) {
    process.stdout.write(
      `[repair-links] 警告：队列仍有 ${pending} 个 pending/running，已按 --force 继续（确认 worker 已停）\n`,
    );
    return true;
  }
  process.stdout.write(
    `[repair-links] ingest 队列非空（${pending} 个 pending/running），本轮跳过（避免被在飞任务整页覆盖）\n`,
  );
  return false;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.apply && !(await queueIdle(args.force))) return;
  const projects = await loadProjects(args.project, args.all);
  for (const project of projects) await repairProject(project, args);
}

if (require.main === module) {
  main()
    .then(async () => {
      await closePool().catch(() => undefined);
      process.exit(0);
    })
    .catch(async (err: unknown) => {
      process.stderr.write(`[repair-links] failed: ${String(err)}\n`);
      await closePool().catch(() => undefined);
      process.exit(1);
    });
}
