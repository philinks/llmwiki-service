import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { dump as dumpYaml } from 'js-yaml';
import { closePool, query, withTransaction } from '../db';
import { getLlmClient, type ChatMessage } from '../llm';
import { createLogger } from '../logger';
import { projectWikiRoot } from '../storagePaths';
import { rebuildProjectCommunities } from './community-rebuild';
import { resolveWithinRoot } from './extract';
import { isTopicPage, normalizePageKey, normalizeTitleKey } from './pageIdentity';
import {
  appendLog,
  extractWikilinks,
  sha256Hex,
  syncLinks,
  writeWikiFile,
} from './wikiStore';

/**
 * 存量重复页合并（一次性运维脚本，默认 dry-run，加 --apply 才落库）。
 *
 * 用于收拾「同一主题被编译成多页」的历史包袱，例如：
 *   concepts/共封装光学.md、concepts/CPO.md、concepts/CPO共封装光学.md …
 *   entities/Coherent.md 与 entities/coherent.md（纯大小写重复）
 *   concepts/微环调制器.md 与 entities/微环调制器.md（同一主题被判成两种类型）
 *
 * 判定分两层：
 *   1. 确定性聚类（路径/标题/别名的归一化键相同），收拾大小写/目录/分隔符差异；
 *   2. 语义归并（--llm，即「路线 A」）：把全部主题页压成一行一条的清单让 LLM 找
 *      「同义不同名」的页对（共封装光学 与 CPO、NVIDIA 与 英伟达），再附正文摘要
 *      逐对复核，只采纳 confidence=high 的判定。默认关闭，需显式加 --llm。
 *
 * 每个簇保留「入链最多」的那页（图谱枢纽就是该主题的主页），其余并入：
 *   1. 正文：把被并入页的正文按小节追加到保留页末尾（不丢素材）；
 *   2. 别名：被并入页的标题/路径名写进保留页 frontmatter.aliases，后续 [[链接]] 仍能命中；
 *   3. 入链：把其它页面正文里的 [[被并入页]] 改写为 [[保留页]]，再重算这些页的出链；
 *   4. 删除被并入页（DB 行 + 磁盘文件）。
 *
 * 合并不可逆（JuiceFS 未开回收站）：--apply 时先把每个被并入页的完整 Markdown
 * 备份到 <wikiRoot>/.merge-backup/<时间戳>/<原 path>，出问题可人工恢复。
 *
 * 用法：
 *   node dist/worker/merge-duplicates.js --project=光通信            # 只看自动聚类的计划
 *   node dist/worker/merge-duplicates.js --project=光通信 --apply    # 真正合并
 *   node dist/worker/merge-duplicates.js --project=光通信 --llm      # 叠加 LLM 语义归并（dry-run）
 *   node dist/worker/merge-duplicates.js --project=光通信 --llm --apply
 *   node dist/worker/merge-duplicates.js --project=光通信 \
 *     --pair="concepts/CPO.md=>concepts/共封装光学.md"               # 显式指定同义页（可重复）
 *   node dist/worker/merge-duplicates.js --project=光通信 --resync-links --apply
 *     # 修复悬空互链 + 全量重算出链（合并后如果发现入链变少就跑一次）
 *   node dist/worker/merge-duplicates.js --all --llm --apply
 *
 * --apply 前会检查 ingest 队列是否空闲（在飞任务会整页覆盖、冲掉合并结果）；
 * 队列非空时本脚本**跳过本轮**（不报错），这样挂成 CronJob 遇到忙碌的夜晚只会少并一轮；
 * 已停 worker（replicas=0）时加 --force 放行。
 */

const log = createLogger({ mod: 'worker', sub: 'merge-duplicates' });

/** 轮 2 判定时每个候选页附带的正文摘要长度（够判同义即可，与 repair-links 同量级）。 */
const PAIR_EXCERPT_CHARS = 40;
/** 轮 2 一次 LLM 请求里塞多少对候选页（批量调用，省 token 也省往返）。 */
const PAIR_BATCH = 20;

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

interface MergePlan {
  survivor: PageRow;
  dups: PageRow[];
}

interface ProjectRow {
  id: string;
  name: string;
}

function parseArgs(argv: string[]): {
  project: string | null;
  all: boolean;
  apply: boolean;
  force: boolean;
  resyncLinks: boolean;
  llm: boolean;
  llmLimit: number;
  pairs: Array<{ dup: string; survivor: string }>;
} {
  let project: string | null = null;
  let all = false;
  let apply = false;
  let force = false;
  let resyncLinks = false;
  let llm = false;
  let llmLimit = 200;
  const pairs: Array<{ dup: string; survivor: string }> = [];
  for (const arg of argv) {
    if (arg.startsWith('--project=')) project = arg.slice('--project='.length).trim() || null;
    else if (arg === '--all') all = true;
    else if (arg === '--apply') apply = true;
    else if (arg === '--force') force = true;
    else if (arg === '--resync-links') resyncLinks = true;
    // 路线 A：叠加 LLM 语义归并（默认关闭，避免误并；CronJob 显式传 --llm）
    else if (arg === '--llm') llm = true;
    else if (arg.startsWith('--llm-limit=')) llmLimit = Number(arg.slice('--llm-limit='.length)) || 0;
    else if (arg.startsWith('--pair=')) {
      // 显式指定「被并入页 => 保留页」：用于归一化键认不出的同义页（CPO 与 共封装光学）
      const [dup, survivor] = arg.slice('--pair='.length).split('=>').map((s) => s.trim());
      if (dup && survivor) pairs.push({ dup, survivor });
    }
  }
  return { project, all, apply, force, resyncLinks, llm, llmLimit, pairs };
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
  const rows = await query<Omit<PageRow, 'inlinks'> & { inlinks: string }>(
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

/** concept/entity 页才有「同一主题」的语义；source/query 等页即便同名也是不同的东西。 */
function isTopicRow(page: PageRow): boolean {
  return isTopicPage(page.type, page.path);
}

/** 归一化键 → 该页所有「身份线索」；键相同即认为指向同一主题。 */
function identityKeys(page: PageRow): string[] {
  const keys = isTopicRow(page)
    // 主题页：忽略目录（concepts/ 与 entities/ 同名要并）、忽略大小写与分隔符
    ? [`topic:${normalizePageKey(page.path)}`]
    // 其它页：只认「整条路径忽略大小写」这种纯大小写重复
    : [`path:${page.path.toLowerCase()}`];
  if (isTopicRow(page)) {
    for (const name of [page.title ?? '', ...page.aliases]) {
      const key = normalizeTitleKey(name);
      if (key) keys.push(`title:${key}`);
    }
  }
  return keys.filter((k) => !k.endsWith(':'));
}

/**
 * 按身份线索聚类（并查集）。返回的每个簇都含 2 页以上，且已按「保留页 + 被并入页」排好。
 * 保留页的选择：入链多者优先（图谱枢纽就是这个主题的主页），其次正文更长者，最后路径字典序。
 *
 * extraPairs 是 LLM 判定的同义页对（按页 id 表示的无向边），与确定性身份键一起并进同一张并查集，
 * 这样「NVIDIA 与 英伟达」这类同义不同名也能与「大小写/目录重复」的簇收敛到一起。
 */
function planMerges(pages: PageRow[], extraPairs: Array<[string, string]> = []): MergePlan[] {
  const parent = new Map<number, number>();
  const find = (i: number): number => {
    let root = i;
    while (parent.get(root) !== root) root = parent.get(root) ?? root;
    while (parent.get(i) !== root) {
      const next = parent.get(i) ?? root;
      parent.set(i, root);
      i = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  pages.forEach((_, i) => parent.set(i, i));
  const byKey = new Map<string, number>();
  pages.forEach((page, i) => {
    for (const key of identityKeys(page)) {
      const seen = byKey.get(key);
      if (seen === undefined) byKey.set(key, i);
      else union(seen, i);
    }
  });

  const indexById = new Map(pages.map((page, i) => [page.id, i]));
  for (const [aId, bId] of extraPairs) {
    const a = indexById.get(aId);
    const b = indexById.get(bId);
    if (a !== undefined && b !== undefined) union(a, b);
  }

  const groups = new Map<number, PageRow[]>();
  pages.forEach((page, i) => {
    const root = find(i);
    const list = groups.get(root) ?? [];
    list.push(page);
    groups.set(root, list);
  });

  const plans: MergePlan[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) =>
      b.inlinks - a.inlinks || b.body.length - a.body.length || a.path.localeCompare(b.path));
    const [survivor, ...dups] = sorted;
    if (!survivor) continue;
    plans.push({ survivor, dups });
  }
  return plans.sort((a, b) => b.dups.length - a.dups.length);
}

/**
 * 显式指定合并（--pair）：归一化键认不出的同义页（CPO 与 共封装光学）只能由人工判断，
 * 判断结果通过参数交进来，脚本负责执行合并本身。
 */
function planExplicitMerges(
  pages: PageRow[],
  pairs: Array<{ dup: string; survivor: string }>,
): MergePlan[] {
  const byPath = new Map(pages.map((p) => [p.path.toLowerCase(), p]));
  const groups = new Map<string, MergePlan>();
  for (const pair of pairs) {
    const dup = byPath.get(pair.dup.toLowerCase());
    const survivor = byPath.get(pair.survivor.toLowerCase());
    if (!dup) throw new Error(`--pair 指定的被并入页不存在: ${pair.dup}`);
    if (!survivor) throw new Error(`--pair 指定的保留页不存在: ${pair.survivor}`);
    if (dup.id === survivor.id) throw new Error(`--pair 的保留页与被并入页相同: ${pair.dup}`);
    const plan = groups.get(survivor.path);
    if (plan) plan.dups.push(dup);
    else groups.set(survivor.path, { survivor, dups: [dup] });
  }
  return [...groups.values()];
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

/** 候选页在提示词里的一行画像：path｜标题｜别名。 */
function profileLine(page: PageRow): string {
  const alias = page.aliases.length > 0 ? `｜别名: ${page.aliases.join('、')}` : '';
  return `${page.path}｜标题: ${page.title ?? ''}${alias}`;
}

/** 正文开头若干字符（折叠空白），是 LLM 判同义的主要依据。 */
function excerptOf(page: PageRow): string {
  return page.body.replace(/\s+/g, ' ').slice(0, PAIR_EXCERPT_CHARS);
}

/**
 * 轮 1（高召回）：把全部主题页压成「索引 path｜标题｜别名」清单，一次调用让模型挑出
 * 「同一主题的不同叫法」的页对。清单不带摘要，这一轮只看名字层面的可疑关系，
 * 允许误报（精度交给轮 2）。输出用**整数索引**而不是路径，避开模型回抄路径时的格式噪声。
 */
function buildPairListMessages(topicPages: PageRow[]): ChatMessage[] {
  const lines = topicPages.map((page, i) => `[${i + 1}] ${profileLine(page)}`);
  const system = [
    '你是 wiki 维护助手。下面是一份主题页清单（每行一个：索引、路径、标题、别名）。',
    '你的任务是找出**指向同一主题、却被建成了两页**的页对（同义不同名）。典型情形：',
    '  - 中英文/全称与缩写：共封装光学 与 CPO、硅光子学 与 Silicon Photonics；',
    '  - 厂商名与其中文名：NVIDIA 与 英伟达、Coherent 与 相干；',
    '  - 型号写法、标点/分隔符差异、目录放错（concept 与 entity 混用）。',
    '以下**不算**同一主题，不要输出：',
    '  - 上位通用概念与其下的具体实现/厂商专有设计或产品型号'
      + '（「行波电极」与「Trail行波电极」是两个主题）；',
    '  - 名字里含有相同词但讲的是不同东西（「行波电极」与「Coherent 行波电极高速 EML 方案」）。',
    '宁可少报也不要错报：拿不准的一律不要输出。',
    '只输出 JSON 数组，不要输出任何解释、前后缀或 Markdown 代码围栏。',
  ].join('\n');
  const user = [
    '【主题页清单】',
    ...lines,
    '【输出要求】',
    '输出形如：[{"a": 12, "b": 37}, {"a": 5, "b": 88}]',
    'a、b 是清单里方括号中的整数索引，且 a < b。没有同义页对时输出 []。',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * 轮 2（高精度）：对轮 1 挑出的候选页对逐对附正文摘要，让模型判定是否同一主题并给置信度。
 * 只采纳 confidence=high —— 合并不可逆，模型对「上位/下位」这类近似关系常给 low。
 */
function buildPairJudgeMessages(pairs: Array<{ a: PageRow; b: PageRow }>): ChatMessage[] {
  const blocks: string[] = [];
  pairs.forEach((pair, i) => {
    blocks.push(
      `### ${i + 1}`,
      `  A: ${profileLine(pair.a)}｜摘要: ${excerptOf(pair.a)}`,
      `  B: ${profileLine(pair.b)}｜摘要: ${excerptOf(pair.b)}`,
      '',
    );
  });
  const system = [
    '你是 wiki 维护助手，负责判断两页是否讲的是**同一个主题**（同一主题被建成了两页）。',
    '只有同一主题的不同叫法才算同一：中英文全称/缩写、厂商名与中文名、型号写法、'
      + '标点分隔符差异、目录放错（concept 与 entity 混用）。',
    '以下**不算**同一主题，一律给 same=false：',
    '  - 上位通用概念与其下的具体实现/厂商专有设计或产品型号（如「行波电极」与「Trail行波电极」）；',
    '  - 名字里含相同词但讲的是不同主题；',
    '  - 一方是另一方的下位细分主题（细分应当自己成页）。',
    '只输出 JSON 数组，不要输出任何解释、前后缀或 Markdown 代码围栏。',
  ].join('\n');
  const user = [
    '【待判定的页对】',
    ...blocks,
    '【输出要求】',
    '为每一对输出一项，形如：',
    '  {"id": 1, "same": true, "confidence": "high"}',
    'id 是上面 ### 后的整数。',
    '只有当两页**确实是同一主题**时才给 same=true 且 confidence="high"；',
    '任何犹豫、部分相似、上位/下位关系，都请给 same=false 或 confidence="low"（low 会被忽略）。',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * 路线 A：LLM 页对级语义归并，解决「同一概念被建成了两个都已存在的页面」
 * （entities/NVIDIA.md 与 entities/英伟达.md 并存，归一化键认不出、确定性聚类并不到一起）。
 *
 * 两轮调用：
 *   轮 1 高召回：全部主题页压成一行一条的清单，一次调用挑出可疑页对（整数索引对）；
 *   轮 2 高精度：对候选页对附正文摘要逐对判定，只采纳 confidence=high。
 * 返回按页 id 表示的无向边，交给 planMerges 的并查集与确定性聚类一起收敛。
 */
async function llmSynonymPairs(
  topicPages: PageRow[],
  llmLimit: number,
): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  if (topicPages.length < 2 || llmLimit <= 0) return out;
  const llm = getLlmClient();

  // ---- 轮 1：全量清单 → 可疑页对（索引对） ----
  const rawPairs: Array<[number, number]> = [];
  try {
    const text = await llm.chat(buildPairListMessages(topicPages), {
      maxTokens: 4096,
      // temperature 0：同一份输入要能得出同一份结论，否则「并 or 不并」会在两次运行间摇摆
      temperature: 0,
      thinking: false,
    });
    for (const item of parseJsonArray(text)) {
      const a = Number(item.a);
      const b = Number(item.b);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) continue;
      const lo = Math.min(a, b) - 1;
      const hi = Math.max(a, b) - 1;
      if (lo < 0 || hi >= topicPages.length) continue;
      rawPairs.push([lo, hi]);
    }
  } catch (err) {
    log.warn('llm pair list failed, skipped', { err: String(err) });
    return out;
  }

  const seen = new Set<string>();
  const unique: Array<[number, number]> = [];
  for (const [lo, hi] of rawPairs) {
    const key = `${lo}:${hi}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push([lo, hi]);
  }
  const limited = unique.slice(0, llmLimit);
  process.stdout.write(
    `[merge-duplicates] LLM 轮1：主题页 ${topicPages.length} 页 → 可疑页对 ${unique.length} 对`
      + `${unique.length > limited.length ? `（按 --llm-limit=${llmLimit} 截断）` : ''}\n`,
  );
  if (limited.length === 0) return out;

  // ---- 轮 2：附摘要逐对判定，只收 high ----
  const pairRows: Array<{ a: PageRow; b: PageRow }> = [];
  for (const [lo, hi] of limited) {
    const a = topicPages[lo];
    const b = topicPages[hi];
    if (a && b) pairRows.push({ a, b });
  }
  let accepted = 0;
  for (const batch of chunk(pairRows, PAIR_BATCH)) {
    let text: string;
    try {
      text = await llm.chat(buildPairJudgeMessages(batch), {
        maxTokens: 2048,
        temperature: 0,
        thinking: false,
      });
    } catch (err) {
      log.warn('llm pair judge batch failed, skipped', { err: String(err) });
      continue;
    }
    for (const item of parseJsonArray(text)) {
      const id = Number(item.id);
      if (!Number.isInteger(id) || id < 1 || id > batch.length) continue;
      // 只接受 high：模型对「上位/下位」这类近似关系常常给 low，静默采纳会把页并错
      if (item.same !== true || item.confidence !== 'high') continue;
      const pair = batch[id - 1];
      if (!pair) continue;
      out.push([pair.a.id, pair.b.id]);
      accepted += 1;
      process.stdout.write(`    ~ 同义页对：${pair.a.path} ⟷ ${pair.b.path}（high）\n`);
    }
  }
  process.stdout.write(`[merge-duplicates] LLM 轮2：采纳 ${accepted} 对（confidence=high）\n`);
  return out;
}

/**
 * 把正文里指向被并入页的 [[链接]] 改写成指向保留页。
 * 匹配目标包含路径、无扩展名路径、标题与别名（忽略大小写），只替换 target 部分，
 * `[[target|别名]]` 的展示别名原样保留。
 */
function rewriteWikilinks(
  body: string,
  targets: Map<string, string>,
): { body: string; changed: number } {
  if (targets.size === 0) return { body, changed: 0 };
  let changed = 0;
  const out = body.replace(/\[\[([^[\]]+?)\]\]/g, (whole, inner: string) => {
    const bar = inner.indexOf('|');
    const targetRaw = (bar === -1 ? inner : inner.slice(0, bar)).trim();
    const rest = bar === -1 ? '' : inner.slice(bar);
    const hit = targets.get(targetRaw.toLowerCase());
    if (!hit || targetRaw === hit) return whole;
    changed += 1;
    return `[[${hit}${rest}]]`;
  });
  return { body: out, changed };
}

/** 被并入页的所有叫法 → 保留页路径（供 [[链接]] 改写用）。 */
function targetMap(dup: PageRow, survivorPath: string): Map<string, string> {
  const map = new Map<string, string>();
  const stem = dup.path.split('/').pop()?.replace(/\.md$/i, '') ?? '';
  const names = [
    dup.path,
    dup.path.replace(/\.md$/i, ''),
    // 正文里最常见的其实是「文件名主干」短写（[[CPO技术]]），漏了它就会出现
    // 「页删了、链接还指着旧名字」的悬空互链，前端渲染成失效链接
    stem,
    dup.title ?? '',
    ...dup.aliases,
  ];
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed) map.set(trimmed.toLowerCase(), survivorPath);
  }
  return map;
}

/** 保留页最终落盘的 Markdown：frontmatter（YAML）+ 正文。 */
function renderPage(frontmatter: Record<string, unknown>, body: string): string {
  // frontmatter 解析失败时是空对象，此时别往文件里塞一个 `{}`，保持原文不动
  if (Object.keys(frontmatter).length === 0) return body;
  const yaml = dumpYaml(frontmatter, { lineWidth: 200 }).trimEnd();
  return `---\n${yaml}\n---\n\n${body}`;
}

/** 被并入页在保留页里的归档小节标题（带上原路径，便于人工追溯）。 */
function mergedSectionTitle(dup: PageRow): string {
  return `## 合并自《${dup.title ?? dup.path}》（原 ${dup.path}）`;
}

/** 归档小节标题的逆解析：取出被并入页的标题与文件名主干（就是它当初进 aliases 的那两个名字）。 */
const MERGED_SECTION_RE = /^## 合并自《(.+?)》（原 (.+?)）$/gm;

function absorbedNames(body: string): string[] {
  const names: string[] = [];
  for (const m of body.matchAll(MERGED_SECTION_RE)) {
    const title = (m[1] ?? '').trim();
    const stem = (m[2] ?? '').split('/').pop()?.replace(/\.md$/i, '').trim() ?? '';
    if (title) names.push(title);
    if (stem) names.push(stem);
  }
  return names;
}

function describe(page: PageRow): string {
  return `${page.path}（入链 ${page.inlinks}，正文 ${page.body.length} 字）`;
}

/** 前端 WikiMarkdown 自己能解析的写法（path / path.md / title / 文件名主干），这些不必改写正文。 */
function frontendResolvable(target: string, pages: PageRow[]): boolean {
  const withMd = target.endsWith('.md') ? target : `${target}.md`;
  const withoutMd = target.replace(/\.md$/i, '');
  return pages.some((page) => {
    const base = page.path.split('/').pop() ?? page.path;
    return (
      page.path === target ||
      page.path === withMd ||
      page.path === withoutMd ||
      (page.title ?? '') === target ||
      base === target ||
      base.replace(/\.md$/i, '') === target
    );
  });
}

/** 与后端 syncLinks 一致的解析顺序（path → path+.md → title → aliases），命中则返回该页路径。 */
function resolveTarget(target: string, pages: PageRow[]): string | null {
  const cleaned = target.trim().replace(/^\.\//, '').replace(/\\/g, '/');
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  return (
    pages.find((p) => p.path === cleaned)?.path ??
    pages.find((p) => p.path === `${cleaned}.md`)?.path ??
    pages.find((p) => (p.title ?? '').toLowerCase() === lower)?.path ??
    pages.find((p) => p.aliases.some((a) => a.toLowerCase() === lower))?.path ??
    null
  );
}

/**
 * 全量重算出链，顺带把「只靠别名才认得回」的 [[链接]] 改写成目标页的规范路径。
 *
 * 用于修复合并不彻底留下的悬空互链：重复页被删除时，指向它的 wiki_links 行由外键级联清掉，
 * 若引用页不在改写集合里就不会重算，那些边便在图谱里凭空消失（入链被低估、节点半径变小）。
 * 同时把 `[[CPO技术]]` 这类前端解析不了、只有后端别名解析能命中的写法改写成规范路径。
 * 幂等：跑第二遍不会有任何改动。
 */
async function resyncLinks(project: ProjectRow, apply: boolean): Promise<void> {
  const pages = await loadPages(project.id);

  // 别名自愈：保留页的 aliases 可能被后续 re-ingest 覆盖（模型没写 aliases 时整段 frontmatter 被替换），
  // 而归档小节「## 合并自《标题》（原 路径）」里留了被并入页的名字，正好可以把别名补回来。
  const frontmatterUpdates = new Map<string, Record<string, unknown>>();
  for (const page of pages) {
    const names = absorbedNames(page.body);
    if (names.length === 0) continue;
    const merged = [...new Set([...page.aliases, ...names])];
    if (merged.length === page.aliases.length) continue;
    page.aliases = merged; // 下面的链接解析要用到补回来的别名
    frontmatterUpdates.set(page.id, { ...page.frontmatter, aliases: merged });
  }

  const rewritten = new Map<string, string>();
  let rewrittenCount = 0;
  for (const page of pages) {
    const out = page.body.replace(/\[\[([^[\]]+?)\]\]/g, (whole, inner: string) => {
      const bar = inner.indexOf('|');
      const targetRaw = (bar === -1 ? inner : inner.slice(0, bar)).trim();
      const rest = bar === -1 ? '' : inner.slice(bar);
      if (!targetRaw || frontendResolvable(targetRaw, pages)) return whole;
      const hit = resolveTarget(targetRaw, pages);
      if (!hit || hit === targetRaw) return whole;
      rewrittenCount += 1;
      return `[[${hit}${rest}]]`;
    });
    if (out !== page.body) rewritten.set(page.id, out);
  }

  process.stdout.write(
    `[merge-duplicates] project=${project.name} pages=${pages.length} `
      + `补回别名=${frontmatterUpdates.size} 页 待改写链接=${rewrittenCount}（只靠别名解析的悬空写法）\n`,
  );
  if (!apply) {
    process.stdout.write('[merge-duplicates] 这是 dry-run，未做任何修改（加 --apply 才会重算）\n');
    return;
  }

  let edges = 0;
  await withTransaction(async (client) => {
    for (const page of pages) {
      const body = rewritten.get(page.id);
      const frontmatter = frontmatterUpdates.get(page.id);
      if (body !== undefined || frontmatter !== undefined) {
        const nextBody = body ?? page.body;
        const nextFrontmatter = frontmatter ?? page.frontmatter;
        await client.query(
          `UPDATE wiki_pages SET body = $2, frontmatter = $3::jsonb, checksum = $4, updated_at = now()
            WHERE id = $1`,
          [page.id, nextBody, JSON.stringify(nextFrontmatter), sha256Hex(renderPage(nextFrontmatter, nextBody))],
        );
      }
      edges += await syncLinks(client, project.id, page.id, extractWikilinks(body ?? page.body));
    }
  });

  for (const page of pages) {
    const body = rewritten.get(page.id);
    const frontmatter = frontmatterUpdates.get(page.id);
    if (body === undefined && frontmatter === undefined) continue;
    await writeWikiFile(
      project.id,
      page.path,
      renderPage(frontmatter ?? page.frontmatter, body ?? page.body),
    );
  }

  await appendLog(
    project.id,
    `resync-links → 补回 ${frontmatterUpdates.size} 页别名、改写 ${rewrittenCount} 处链接、`
      + `重算 ${pages.length} 页出链（${edges} 条边）`,
  );
  const stats = await rebuildProjectCommunities(project.id).catch((err: unknown) => {
    log.warn('community rebuild failed', { err: String(err) });
    return null;
  });
  process.stdout.write(
    `[merge-duplicates] 完成：补回 ${frontmatterUpdates.size} 页别名，改写 ${rewrittenCount} 处链接，`
      + `重算出链 ${edges} 条`
      + `${stats ? `，社区重建 nodes=${stats.nodes} communities=${stats.communities}` : ''}\n`,
  );
}

/**
 * 合并不可逆：JuiceFS 未开回收站，上次 CPO 合并丢过约 5900 字无法找回。
 * 落库前把每个被并入页的完整 Markdown（frontmatter + 正文）按原路径备份到
 * <wikiRoot>/.merge-backup/<时间戳>/，出问题可人工从备份恢复。
 */
async function backupDups(project: ProjectRow, dups: PageRow[]): Promise<string> {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const root = join(projectWikiRoot(project.id), '.merge-backup', ts);
  for (const dup of dups) {
    const dest = join(root, dup.path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, renderPage(dup.frontmatter, dup.body), 'utf8');
  }
  return root;
}

async function mergeProject(
  project: ProjectRow,
  opts: ReturnType<typeof parseArgs>,
): Promise<void> {
  const { apply, pairs } = opts;
  const pages = await loadPages(project.id);
  // 路线 A：LLM 语义归并（--llm）只在自动聚类模式下叠加；显式 --pair 时以人工指定为准
  const extraPairs = opts.llm && pairs.length === 0
    ? await llmSynonymPairs(
      pages.filter(isTopicRow).sort((a, b) => a.path.localeCompare(b.path)),
      opts.llmLimit,
    )
    : [];
  const plans = pairs.length > 0 ? planExplicitMerges(pages, pairs) : planMerges(pages, extraPairs);
  const dupCount = plans.reduce((sum, p) => sum + p.dups.length, 0);
  process.stdout.write(
    `[merge-duplicates] project=${project.name} pages=${pages.length} `
      + `clusters=${plans.length} dups=${dupCount}`
      + `${pairs.length > 0
        ? '（仅处理 --pair 显式指定的组合）'
        : `（自动聚类：路径/标题归一化键${opts.llm ? ' + LLM 语义归并' : ''}）`}\n`,
  );
  if (plans.length === 0) {
    process.stdout.write('[merge-duplicates] 没有发现可合并的重复页\n');
    return;
  }

  for (const plan of plans) {
    process.stdout.write(`  保留 ${describe(plan.survivor)}\n`);
    for (const dup of plan.dups) process.stdout.write(`    并入 ${describe(dup)}\n`);
  }
  if (!apply) {
    process.stdout.write('[merge-duplicates] 这是 dry-run，未做任何修改（加 --apply 才会合并）\n');
    return;
  }

  // ---- 0. 备份：合并不可逆，先把被并入页的完整 Markdown 落盘 ----
  const backupRoot = await backupDups(project, plans.flatMap((p) => p.dups));
  process.stdout.write(`[merge-duplicates] 已备份 ${dupCount} 个被并入页 → ${backupRoot}\n`);

  // ---- 1. 先把所有引用页的正文改写出来（含保留页自身、以及被并入页之间的互链） ----
  const rewritten = new Map<string, string>();
  const bodyOf = (page: PageRow): string => rewritten.get(page.id) ?? page.body;
  let linkRewrites = 0;
  for (const plan of plans) {
    for (const dup of plan.dups) {
      const targets = targetMap(dup, plan.survivor.path);
      for (const page of pages) {
        const res = rewriteWikilinks(bodyOf(page), targets);
        if (res.changed > 0) {
          rewritten.set(page.id, res.body);
          linkRewrites += res.changed;
        }
      }
    }
  }

  // ---- 2. 计算每个保留页的最终正文与别名 ----
  const finalBody = new Map<string, string>();
  const finalFrontmatter = new Map<string, Record<string, unknown>>();
  const finalType = new Map<string, string | null>();
  const finalTitle = new Map<string, string | null>();
  for (const plan of plans) {
    const { survivor, dups } = plan;
    const parts = [bodyOf(survivor).trimEnd()];
    const aliases = new Set(survivor.aliases);
    for (const dup of dups) {
      parts.push(`${mergedSectionTitle(dup)}\n\n${bodyOf(dup).trim()}`);
      // 被并入页的叫法（标题/文件名/别名）全部转成保留页的别名，[[CPO]] 之类链接才不会断
      for (const name of [dup.title ?? '', dup.path.split('/').pop()?.replace(/\.md$/i, '') ?? '', ...dup.aliases]) {
        const trimmed = name.trim();
        if (trimmed && trimmed !== survivor.title) aliases.add(trimmed);
      }
    }
    finalBody.set(survivor.id, parts.join('\n\n'));
    finalFrontmatter.set(survivor.id, { ...survivor.frontmatter, aliases: [...aliases] });
    // 保留页本身缺 type/title 时，用被并入页的值补齐（避免合并后出现无类型页）
    finalType.set(survivor.id, survivor.type ?? dups.find((d) => d.type)?.type ?? null);
    finalTitle.set(survivor.id, survivor.title ?? dups.find((d) => d.title)?.title ?? null);
  }

  const dupIds = new Set(plans.flatMap((p) => p.dups.map((d) => d.id)));
  const survivorIds = new Set(plans.map((p) => p.survivor.id));
  // 需要重写文件与重算出链的页面：保留页（正文变了）+ 正文被改写的引用页（被并入页即将删除，跳过）
  const touched = pages.filter(
    (p) => !dupIds.has(p.id) && (survivorIds.has(p.id) || rewritten.has(p.id)),
  );

  // ---- 3. 先 DB（事务）后磁盘：与 ingest 相反的顺序，因为这里是删除语义 ----
  await withTransaction(async (client) => {
    for (const plan of plans) {
      const { survivor } = plan;
      const body = finalBody.get(survivor.id) ?? survivor.body;
      const frontmatter = finalFrontmatter.get(survivor.id) ?? survivor.frontmatter;
      await client.query(
        `UPDATE wiki_pages
            SET body = $2, frontmatter = $3::jsonb, type = $4, title = $5,
                checksum = $6, updated_at = now()
          WHERE id = $1`,
        [
          survivor.id,
          body,
          JSON.stringify(frontmatter),
          finalType.get(survivor.id) ?? null,
          finalTitle.get(survivor.id) ?? null,
          sha256Hex(renderPage(frontmatter, body)),
        ],
      );
    }
    for (const page of touched) {
      if (survivorIds.has(page.id)) continue; // 保留页上面已更新
      const body = rewritten.get(page.id);
      if (body === undefined) continue;
      await client.query(
        `UPDATE wiki_pages SET body = $2, checksum = $3, updated_at = now() WHERE id = $1`,
        [page.id, body, sha256Hex(renderPage(page.frontmatter, body))],
      );
    }
    // 删除被并入页：wiki_links / wiki_communities 由外键级联清理
    if (dupIds.size > 0) {
      await client.query(`DELETE FROM wiki_pages WHERE id = ANY($1::uuid[])`, [[...dupIds]]);
    }
    // 正文变了，出链必须重算（否则 DB 里还留着指向已删除页的边、或缺少新指向保留页的边）
    for (const page of touched) {
      const body = survivorIds.has(page.id) ? finalBody.get(page.id) : rewritten.get(page.id);
      if (body === undefined) continue;
      await syncLinks(client, project.id, page.id, extractWikilinks(body));
    }
  });

  // ---- 4. 磁盘：写回保留页与引用页，删除被并入页的文件 ----
  for (const page of touched) {
    const isSurvivor = survivorIds.has(page.id);
    const body = isSurvivor ? finalBody.get(page.id) : rewritten.get(page.id);
    if (body === undefined) continue;
    const frontmatter = isSurvivor
      ? finalFrontmatter.get(page.id) ?? page.frontmatter
      : page.frontmatter;
    await writeWikiFile(project.id, page.path, renderPage(frontmatter, body));
  }
  for (const plan of plans) {
    for (const dup of plan.dups) {
      await rm(resolveWithinRoot(projectWikiRoot(project.id), dup.path), { force: true })
        .catch((err: unknown) => {
          log.warn('delete duplicate page file failed', { path: dup.path, err: String(err) });
        });
    }
  }

  await appendLog(
    project.id,
    `merge-duplicates → ${plans.length} 组、删除 ${dupIds.size} 个重复页、改写 ${linkRewrites} 处链接`,
  );
  const stats = await rebuildProjectCommunities(project.id).catch((err: unknown) => {
    log.warn('community rebuild failed', { err: String(err) });
    return null;
  });
  process.stdout.write(
    `[merge-duplicates] 完成：删除 ${dupIds.size} 页，改写 ${linkRewrites} 处链接`
      + `${stats ? `，社区重建 nodes=${stats.nodes} communities=${stats.communities}` : ''}\n`,
  );
}

/**
 * 队列必须空闲才能落库：在飞任务的 generate 步是在任务开始时读的正文，
 * 若此刻合并/重写改动了同一页，任务结束时整页覆盖会把改动冲掉（实测踩过）。
 * 队列非空时**跳过本轮**（返回 false），不抛错 —— 挂成 CronJob 时只会少并一轮，不会把 job 标失败。
 * 已停 worker 时可用 --force 放行（此时残留的 running 任务不会再写回）。
 */
async function queueIdle(force: boolean): Promise<boolean> {
  const rows = await query<{ n: string }>(
    `SELECT count(*) AS n FROM ingest_jobs WHERE state IN ('pending', 'running')`,
  );
  const pending = Number(rows[0]?.n ?? 0);
  if (pending === 0) return true;
  if (force) {
    process.stdout.write(
      `[merge-duplicates] 警告：队列仍有 ${pending} 个 pending/running，已按 --force 继续（确认 worker 已停）\n`,
    );
    return true;
  }
  process.stdout.write(
    `[merge-duplicates] ingest 队列非空（${pending} 个 pending/running），本轮跳过（避免被在飞任务整页覆盖）\n`,
  );
  return false;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.apply && !(await queueIdle(args.force))) return;
  const projects = await loadProjects(args.project, args.all);
  for (const project of projects) {
    if (args.resyncLinks) await resyncLinks(project, args.apply);
    else await mergeProject(project, args);
  }
}

if (require.main === module) {
  main()
    .then(async () => {
      await closePool().catch(() => undefined);
      process.exit(0);
    })
    .catch(async (err: unknown) => {
      process.stderr.write(`[merge-duplicates] failed: ${String(err)}\n`);
      await closePool().catch(() => undefined);
      process.exit(1);
    });
}
