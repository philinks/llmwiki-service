import { createHmac } from 'node:crypto';
import { getConfig } from '../config';
import { closePool, query } from '../db';
import { getLlmClient, type ChatMessage } from '../llm';
import { createLogger } from '../logger';

/**
 * 每日知识简报：把「某一天新增的知识」汇总成一条钉钉群消息推出去。
 *
 * 口径：以 `sources.created_at` 落在那一天为准 —— 这就是「当天新入库的原始材料」，
 * 再由它反查产出的 wiki 页面。**不用 wiki_pages.updated_at**：重导同一来源会整页重写
 * 并刷新 updated_at，按它统计会把「改写」误算成「新增」。
 *
 * 默认统计「昨天」整个自然日：脚本挂在 09:00 的 CronJob 上，此刻「今天」才刚开始
 * （且昨天的入库往往还在收尾），统计刚开头的几小时没有信息量。要改成「当天至今」，
 * 把下面的 defaultDate() 换成 cnToday() 即可。
 *
 * 用法：
 *   node dist/worker/briefing.js                     # 统计昨天，发给钉钉
 *   node dist/worker/briefing.js --date=2026-09-30   # 指定日期（北京时间）
 *   node dist/worker/briefing.js --dry-run           # 只打印简报，不发送（可无凭据运行）
 *   node dist/worker/briefing.js --project=光通信    # 限定领域（默认 --all）
 *   node dist/worker/briefing.js --no-llm            # 不调模型，跳过导读段
 *
 * 凭据取自 Secret（env）：DINGTALK_WEBHOOK / DINGTALK_SECRET（加签密钥）。
 */

const log = createLogger({ mod: 'worker', sub: 'briefing' });

/** 北京时间相对 UTC 的固定偏移：中国大陆无夏令时，直接算，不依赖容器的 TZ/ICU 数据。 */
const CN_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 钉钉自定义机器人的单条消息上限是 20000 字节，留出余量。 */
const MAX_MESSAGE_BYTES = 18000;
/** 消息里最多列几个来源。 */
const MAX_SOURCES = 20;
/** 单个来源最多列几个页面标题。 */
const MAX_TITLES_PER_SOURCE = 12;
/** 喂给 LLM 的清单规模上限（导读只需要大致轮廓，不必全量）。 */
const LLM_MAX_SOURCES = 15;
const LLM_MAX_TITLES = 10;

interface SourceRow {
  id: string;
  project_id: string;
  path: string;
  doc_type: string | null;
  status: string;
}

interface PageRow {
  source_id: string;
  path: string;
  title: string | null;
}

interface ProjectRow {
  id: string;
  name: string;
}

/** 简报里的一个来源条目。 */
interface SourceBrief {
  path: string;
  docType: string | null;
  status: string;
  pages: Array<{ title: string; path: string }>;
}

interface ProjectBrief {
  name: string;
  sources: SourceBrief[];
}

interface Args {
  project: string | null;
  all: boolean;
  date: string | null;
  dryRun: boolean;
  llm: boolean;
}

function parseArgs(argv: string[]): Args {
  let project: string | null = null;
  let all = false;
  let date: string | null = null;
  let dryRun = false;
  let llm = true;
  for (const arg of argv) {
    if (arg.startsWith('--project=')) project = arg.slice('--project='.length).trim() || null;
    else if (arg === '--all') all = true;
    else if (arg.startsWith('--date=')) date = arg.slice('--date='.length).trim() || null;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--no-llm') llm = false;
  }
  return { project, all, date, dryRun, llm };
}

/** 北京时间「今天」的 YYYY-MM-DD。 */
function cnToday(): string {
  return new Date(Date.now() + CN_OFFSET_MS).toISOString().slice(0, 10);
}

/** 日期串按天平移（YYYY-MM-DD，纯字符串运算，不受本地时区影响）。 */
function shiftDay(date: string, days: number): string {
  const base = Date.parse(`${date}T00:00:00Z`);
  return new Date(base + days * 86400000).toISOString().slice(0, 10);
}

/** 北京时间某日 00:00 对应的时刻，用于和 timestamptz 比较。 */
function cnDayStart(date: string): Date {
  return new Date(Date.parse(`${date}T00:00:00Z`) - CN_OFFSET_MS);
}

const basename = (p: string): string => p.split('/').pop() ?? p;
const stripMd = (p: string): string => basename(p).replace(/\.md$/i, '');
const byteLen = (s: string): number => Buffer.byteLength(s, 'utf8');

const SOURCE_STATUS_LABELS: Record<string, string> = {
  pending: '待处理',
  ingesting: '摄取中',
  done: '已完成',
  failed: '失败',
};

async function loadProjects(args: Args): Promise<ProjectRow[]> {
  if (args.project) {
    const rows = await query<ProjectRow>(`SELECT id, name FROM projects WHERE name = $1 OR id::text = $1`, [
      args.project,
    ]);
    if (!rows[0]) throw new Error(`project 不存在: ${args.project}`);
    return [rows[0]];
  }
  if (!args.all) throw new Error('请指定 --project=<领域名或 id>，或 --all');
  return query<ProjectRow>(`SELECT id, name FROM projects ORDER BY created_at ASC`);
}

/** 收集某一天的新增来源及其产出的页面，按领域分组。 */
async function collect(projects: ProjectRow[], date: string): Promise<ProjectBrief[]> {
  const start = cnDayStart(date);
  const end = cnDayStart(shiftDay(date, 1));
  const projectIds = projects.map((p) => p.id);

  const sources = await query<SourceRow>(
    `SELECT id, project_id, path, doc_type, status
       FROM sources
      WHERE created_at >= $1 AND created_at < $2
        AND project_id = ANY($3::uuid[])
      ORDER BY path ASC`,
    [start, end, projectIds],
  );
  if (sources.length === 0) return projects.map((p) => ({ name: p.name, sources: [] }));

  const pages = await query<PageRow>(
    `SELECT source_id, path, title
       FROM wiki_pages
      WHERE source_id = ANY($1::uuid[])
      ORDER BY path ASC`,
    [sources.map((s) => s.id)],
  );

  const pagesBySource = new Map<string, Array<{ title: string; path: string }>>();
  for (const page of pages) {
    const list = pagesBySource.get(page.source_id) ?? [];
    list.push({ title: page.title?.trim() || stripMd(page.path), path: page.path });
    pagesBySource.set(page.source_id, list);
  }

  const briefById = new Map<string, SourceBrief[]>();
  for (const project of projects) briefById.set(project.id, []);

  for (const source of sources) {
    const owner = briefById.get(source.project_id);
    const brief: SourceBrief = {
      path: source.path,
      docType: source.doc_type,
      status: source.status,
      pages: pagesBySource.get(source.id) ?? [],
    };
    if (owner) owner.push(brief);
    else briefById.set(source.project_id, [brief]);
  }

  return projects.map((project) => {
    const list = briefById.get(project.id) ?? [];
    // 产出多的排前面，读者先看到信息量大的那几份
    list.sort((a, b) => b.pages.length - a.pages.length || a.path.localeCompare(b.path));
    return { name: project.name, sources: list };
  });
}

/** 让模型写一段 2-3 句的中文导读。失败不致命：简报照发，只是少这段。 */
async function writeSummary(date: string, briefs: ProjectBrief[]): Promise<string | null> {
  const lines: string[] = [];
  let sourceCount = 0;
  let pageCount = 0;
  for (const brief of briefs) {
    for (const source of brief.sources) {
      sourceCount += 1;
      pageCount += source.pages.length;
    }
  }

  for (const brief of briefs) {
    for (const source of brief.sources.slice(0, LLM_MAX_SOURCES)) {
      const titles = source.pages
        .slice(0, LLM_MAX_TITLES)
        .map((p) => p.title)
        .join('、');
      lines.push(`- ${basename(source.path)}（${source.pages.length} 页）${titles ? `：${titles}` : '：暂无页面'}`);
    }
  }

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content:
        '你是知识库运营助手。用户会给你某一天新入库的来源文档及其生成的页面标题。'
        + '请用中文写一段 2-3 句的导读，概括这批新知识集中在哪些主题、有什么值得注意的动向。'
        + '要求：不要罗列清单，不要用 Markdown 标题或列表符号，直接输出一段正文，总长不超过 150 字。',
    },
    {
      role: 'user',
      content: `日期：${date}\n新增来源 ${sourceCount} 份，新增页面 ${pageCount} 个\n\n${lines.join('\n')}`,
    },
  ];

  try {
    // 导读是短文本，关掉思考省时间也省 token（思考与正文共用 max_tokens 预算）
    const text = await getLlmClient().chat(messages, {
      thinking: false,
      maxTokens: 400,
      temperature: 0.4,
    });
    return text.trim() || null;
  } catch (err) {
    log.warn('导读生成失败，简报将不含导读段', { err: String(err) });
    return null;
  }
}

/** 组装钉钉 markdown 正文；超长时按字节预算截断并说明还剩多少未列出。 */
function renderMarkdown(date: string, briefs: ProjectBrief[], summary: string | null): string {
  const sourceCount = briefs.reduce((sum, b) => sum + b.sources.length, 0);
  const pageCount = briefs.reduce(
    (sum, b) => sum + b.sources.reduce((n, s) => n + s.pages.length, 0),
    0,
  );
  const domainNames = briefs.map((b) => b.name).join('、');

  const head: string[] = [`#### 知识库日报 · ${date}`, ''];
  if (sourceCount === 0) {
    head.push(`本日没有新增知识（领域：${domainNames}）。`);
    return head.join('\n');
  }
  head.push(`**概览**：新增来源 ${sourceCount} 份 · 新增页面 ${pageCount} 个（领域：${domainNames}）`, '');

  let body = head.join('\n');
  if (summary) body += `**今日导读**\n${summary}\n\n`;
  body += '**新增来源与产出**\n';

  let listed = 0;
  let omitted = 0;
  for (const brief of briefs) {
    for (const source of brief.sources) {
      if (listed >= MAX_SOURCES) {
        omitted += 1;
        continue;
      }
      const status = source.status === 'done' ? '' : ` · ${SOURCE_STATUS_LABELS[source.status] ?? source.status}`;
      const titles = source.pages.slice(0, MAX_TITLES_PER_SOURCE).map((p) => p.title);
      const more = source.pages.length > titles.length ? ` …等 ${source.pages.length} 页` : '';
      const line =
        `${listed + 1}. **${basename(source.path)}**（${source.pages.length} 页${status}）\n`
        + `   ${titles.length > 0 ? titles.join(' · ') + more : '暂无页面产出'}\n`;

      // 逐条累加，超预算就停下，避免钉钉整条拒收
      if (byteLen(body + line) > MAX_MESSAGE_BYTES) {
        omitted += 1;
        continue;
      }
      body += line;
      listed += 1;
    }
  }

  if (omitted > 0) {
    body += `\n（另有 ${omitted} 份来源未列出，完整清单见 wiki 站点）\n`;
  }
  return body;
}

/** 加签并推送。加签规则：stringToSign = timestamp + "\n" + secret。 */
async function sendDingTalk(webhook: string, secret: string, title: string, text: string): Promise<void> {
  const url = new URL(webhook);
  if (secret) {
    const timestamp = Date.now();
    const sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
    url.searchParams.set('timestamp', String(timestamp));
    url.searchParams.set('sign', sign);
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`钉钉 HTTP ${res.status}: ${raw.slice(0, 300)}`);

  // 钉钉即使鉴权/参数错误也返回 HTTP 200，必须看 body 里的 errcode
  const parsed = JSON.parse(raw) as { errcode?: number; errmsg?: string };
  if (parsed.errcode !== 0) {
    throw new Error(`钉钉返回 errcode=${parsed.errcode} errmsg=${parsed.errmsg ?? ''}`);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const date = args.date ?? shiftDay(cnToday(), -1);

  const projects = await loadProjects(args);
  const briefs = await collect(projects, date);
  const sourceCount = briefs.reduce((sum, b) => sum + b.sources.length, 0);
  const pageCount = briefs.reduce(
    (sum, b) => sum + b.sources.reduce((n, s) => n + s.pages.length, 0),
    0,
  );

  const summary = args.llm && sourceCount > 0 ? await writeSummary(date, briefs) : null;
  const title = `知识库日报 · ${date}`;
  const text = renderMarkdown(date, briefs, summary);

  if (args.dryRun) {
    process.stdout.write(`[briefing] dry-run，不发送。将推送 ${byteLen(text)} 字节：\n\n${text}\n`);
    return;
  }

  const cfg = getConfig().notify;
  if (!cfg.dingtalkWebhook) {
    // 开源/单机部署默认没有钉钉机器人：静默跳过（退出码 0），避免每天产生一条失败 Job。
    log.warn('DINGTALK_WEBHOOK 未配置，跳过本次推送（可用 --dry-run 预览内容）');
    process.stdout.write('[briefing] 未配置 DINGTALK_WEBHOOK，跳过推送\n');
    return;
  }
  await sendDingTalk(cfg.dingtalkWebhook, cfg.dingtalkSecret, title, text);
  log.info('briefing sent', { date, sources: sourceCount, pages: pageCount, bytes: byteLen(text) });
  process.stdout.write(
    `[briefing] 已推送 ${date}：来源 ${sourceCount} 份、页面 ${pageCount} 个（${byteLen(text)} 字节）\n`,
  );
}

if (require.main === module) {
  main()
    .then(async () => {
      await closePool().catch(() => undefined);
      process.exit(0);
    })
    .catch(async (err: unknown) => {
      process.stderr.write(`[briefing] failed: ${String(err)}\n`);
      await closePool().catch(() => undefined);
      process.exit(1);
    });
}