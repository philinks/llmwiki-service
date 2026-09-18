import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { load as parseYaml } from 'js-yaml';
import type { PoolClient } from 'pg';
import { getConfig } from '../config';
import { queryOne } from '../db';
import { createLogger } from '../logger';
import { projectWikiRoot } from '../storagePaths';
import { resolveWithinRoot } from './extract';

/**
 * Wiki 层落盘 + DB 元数据同步（设计文档 §4.1.2）。
 * 文件是「编译产物」（Obsidian 可直接打开），DB 是索引/图邻接，两者必须保持一致：
 * 先原子写文件，再在事务里 upsert 页面与边（顺序与原因见 ingest.ts）。
 */

const log = createLogger({ mod: 'worker', sub: 'wikiStore' });

export const DEFAULT_PURPOSE = [
  '# purpose',
  '',
  '把原始文档编译为持久、互相链接的知识库。',
  '',
  '- 原始来源（raw/sources）只读不可变，wiki 是可由来源重建的编译产物。',
  '- 页面之间用 [[wikilink]] 互相链接，便于检索与回源。',
  '',
].join('\n');

export const DEFAULT_SCHEMA = [
  '# schema',
  '',
  '## 页面类型（frontmatter.type）',
  '',
  '- entity：人物/组织/产品等具体实体',
  '- concept：理论/方法/技术等概念',
  '- source：单个原始来源的摘要页',
  '- query：保存的问答/研究结果',
  '- synthesis：跨来源的综合分析',
  '- comparison：并排比较',
  '',
  '## frontmatter 字段',
  '',
  '- type：页面类型（上面六种之一，必填）',
  '- title：页面标题（必填，字符串）',
  '- tags：标签数组',
  '- source：来源引用（raw/sources 下的相对路径或 sources/ 下的摘要页路径）',
  '',
  '## 正文约定',
  '',
  '- 正文首行用 `# 标题`。',
  '- 引用其它页面一律用 [[path]]（不带 .md 后缀也可）。',
  '- 与既有内容矛盾处用 `> [!warning] 冲突` 标注。',
  '',
].join('\n');

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 解析 YAML frontmatter；解析失败不抛错（LLM 输出可能漂移），返回空 frontmatter + 原文 body。 */
export function parseFrontmatter(content: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const normalized = content.replace(/\r\n?/g, '\n');
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n?/.exec(normalized);
  if (!match) return { frontmatter: {}, body: content };

  const body = normalized.slice(match[0].length);
  try {
    const parsed = parseYaml(match[1] ?? '');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { frontmatter: parsed as Record<string, unknown>, body };
    }
    log.warn('frontmatter is not a mapping, ignored');
    return { frontmatter: {}, body };
  } catch (err) {
    // 非法 YAML：整页仍然要保住 —— 用原文作为 body，frontmatter 置空，由上层 warning 提示
    log.warn('frontmatter parse failed, keeping raw content', { err: String(err) });
    return { frontmatter: {}, body: content };
  }
}

/** 提取 `[[target]]` / `[[target|别名]]` 中的 target（去重、去空白）。 */
export function extractWikilinks(body: string): string[] {
  const out = new Set<string>();
  const re = /\[\[([^[\]]+?)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const inner = m[1] ?? '';
    const target = (inner.split('|')[0] ?? '').trim();
    if (target) out.add(target);
  }
  return [...out];
}

async function writeAtomic(absPath: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(absPath), { recursive: true });
  // 原子写：先写 .tmp 再 rename，避免 API/编辑器读到写了一半的文件
  const tmp = `${absPath}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, absPath);
}

/** 写入 wiki 文件（相对所属领域的 wiki 根目录），路径先做防穿越校验。 */
export async function writeWikiFile(
  projectId: string,
  relPath: string,
  content: string,
): Promise<void> {
  const abs = resolveWithinRoot(projectWikiRoot(projectId), relPath);
  await writeAtomic(abs, content);
}

/** 图片资产目录（相对领域的 wiki 根目录）。与页面文件分开，避免被当成 wiki 页。 */
export const ASSET_DIR = 'assets';

/**
 * 落盘一张插图到 <领域 wiki 根>/assets/<sourceId>/ 下，返回页面里引用它的相对路径。
 *
 * 按来源 id 分目录而不是平铺：删除来源时把这一个目录删掉即可，不会误伤别的来源；
 * 文件名是内容哈希，所以重复 ingest 同一来源只会覆盖同名文件，不累积垃圾。
 * 返回值是相对「领域 wiki 根」的路径，与 .md 文件同级，因此 Markdown 里的引用在
 * 领域目录内依然能解析（Obsidian 打开该领域目录时图能正常显示）。
 */
export async function writeWikiAsset(
  projectId: string,
  sourceId: string,
  name: string,
  data: Buffer,
): Promise<string> {
  const relPath = `${ASSET_DIR}/${sourceId}/${name}`;
  await writeAtomic(resolveWithinRoot(projectWikiRoot(projectId), relPath), data);
  return relPath;
}

export interface UpsertPageInput {
  projectId: string;
  path: string;
  type?: string | null;
  title?: string | null;
  frontmatter: Record<string, unknown>;
  body: string;
  /** 页面内容的 sha256；不传则由 frontmatter + body 计算。 */
  checksum?: string;
  sourceId?: string | null;
}

function firstHeading(body: string): string | null {
  const m = /^#[ \t]+(.+)$/m.exec(body);
  return m?.[1]?.trim() ?? null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

type IdRow = { id: string };

/** 插入/更新一页（同项目同 path 唯一），返回页面 id。必须在事务的 client 上调用。 */
export async function upsertPage(client: PoolClient, input: UpsertPageInput): Promise<string> {
  const { frontmatter, body } = input;
  // type/title 允许调用方显式给，也可从 frontmatter 兜底；title 再兜底正文首个 `# ` 标题
  const type = input.type ?? str(frontmatter.type);
  const title = input.title ?? str(frontmatter.title) ?? firstHeading(body);
  const checksum = input.checksum ?? sha256Hex(`${JSON.stringify(frontmatter)}\n${body}`);

  const res = await client.query<IdRow>(
    `INSERT INTO wiki_pages (project_id, path, type, title, frontmatter, body, checksum, source_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
     ON CONFLICT (project_id, path) DO UPDATE
        SET type = EXCLUDED.type,
            title = EXCLUDED.title,
            frontmatter = EXCLUDED.frontmatter,
            body = EXCLUDED.body,
            checksum = EXCLUDED.checksum,
            source_id = EXCLUDED.source_id,
            updated_at = now()
     RETURNING id`,
    [
      input.projectId,
      input.path,
      type,
      title,
      JSON.stringify(frontmatter),
      body,
      checksum,
      input.sourceId ?? null,
    ],
  );
  const id = res.rows[0]?.id;
  if (!id) throw new Error(`upsertPage 未返回 id: ${input.path}`);
  return id;
}

type PathRow = { id: string };

/**
 * 同步一页的出链：先删旧 wikilink 边再插新边（页面被改写后旧链接必须失效）。
 * 解析顺序：path 精确匹配 → path + '.md' → title 匹配；都失败则跳过（记 debug 日志）。
 * 返回成功解析出的边数。
 */
export async function syncLinks(
  client: PoolClient,
  projectId: string,
  fromPageId: string,
  targets: string[],
): Promise<number> {
  await client.query(`DELETE FROM wiki_links WHERE from_page = $1 AND link_type = 'wikilink'`, [
    fromPageId,
  ]);

  const resolved = new Set<string>();
  for (const target of targets) {
    const cleaned = target.trim().replace(/^\.\//, '').replace(/\\/g, '/');
    if (!cleaned) continue;

    let row = await client.query<PathRow>(
      `SELECT id FROM wiki_pages WHERE project_id = $1 AND path = $2 LIMIT 1`,
      [projectId, cleaned],
    );
    if (!row.rows[0] && !cleaned.endsWith('.md')) {
      row = await client.query<PathRow>(
        `SELECT id FROM wiki_pages WHERE project_id = $1 AND path = $2 LIMIT 1`,
        [projectId, `${cleaned}.md`],
      );
    }
    if (!row.rows[0]) {
      row = await client.query<PathRow>(
        `SELECT id FROM wiki_pages WHERE project_id = $1 AND lower(title) = lower($2) LIMIT 1`,
        [projectId, cleaned],
      );
    }

    const id = row.rows[0]?.id;
    if (!id) {
      // 指向尚未生成的页面（LLM 常留「待建」链接）：静默跳过，不写悬空边
      log.debug('wikilink target not found, skipped', { target: cleaned });
      continue;
    }
    if (id === fromPageId) {
      log.debug('self wikilink skipped', { target: cleaned });
      continue;
    }
    resolved.add(id);
  }

  if (resolved.size === 0) return 0;

  await client.query(
    `INSERT INTO wiki_links (from_page, to_page, link_type)
     SELECT $1::uuid, t, 'wikilink'
       FROM unnest($2::uuid[]) AS t
     ON CONFLICT DO NOTHING`,
    [fromPageId, [...resolved]],
  );
  return resolved.size;
}

/** 追加一行操作历史到该领域的 log.md（带 ISO 时间戳）。 */
export async function appendLog(projectId: string, text: string): Promise<void> {
  const abs = resolveWithinRoot(projectWikiRoot(projectId), 'log.md');
  await mkdir(dirname(abs), { recursive: true });
  await appendFile(abs, `- ${new Date().toISOString()} ${text}\n`, 'utf8');
}

async function readIfExists(absPath: string): Promise<string> {
  try {
    return await readFile(absPath, 'utf8');
  } catch {
    return '';
  }
}

/** 读取 schemaRoot 下的全局 purpose.md / schema.md（不存在返回空串）。 */
async function readGlobalGuidance(): Promise<{ purpose: string; schema: string }> {
  const root = getConfig().storage.schemaRoot;
  const [purpose, schema] = await Promise.all([
    readIfExists(resolveWithinRoot(root, 'purpose.md')),
    readIfExists(resolveWithinRoot(root, 'schema.md')),
  ]);
  return { purpose, schema };
}

/** 首次运行时自动创建全局默认 purpose.md / schema.md，然后返回其内容。 */
export async function ensureGlobalGuidance(): Promise<{ purpose: string; schema: string }> {
  const root = getConfig().storage.schemaRoot;
  const files: Array<[string, string]> = [
    ['purpose.md', DEFAULT_PURPOSE],
    ['schema.md', DEFAULT_SCHEMA],
  ];
  for (const [name, content] of files) {
    const abs = resolveWithinRoot(root, name);
    const existing = await readIfExists(abs);
    if (!existing.trim()) {
      await writeAtomic(abs, content);
      log.info('created default guidance file', { file: abs });
    }
  }
  return readGlobalGuidance();
}

/**
 * 取某个领域的 guidance（供 ingest 作为 LLM 上下文）。
 *
 * 领域自己的 purpose_md / schema_md 非空时优先用它，留空则回退全局默认 —— 「没有特殊规则」
 * 才是绝大多数领域的常态，不该逼着每个新领域都复制一份默认文本。
 * 不传 projectId 时只返回全局默认（用于「新建领域」表单展示默认值）。
 */
export async function ensureGuidance(projectId?: string): Promise<{ purpose: string; schema: string }> {
  const global = await ensureGlobalGuidance();
  if (!projectId) return global;

  const row = await queryOne<{ purpose_md: string | null; schema_md: string | null }>(
    'SELECT purpose_md, schema_md FROM projects WHERE id = $1',
    [projectId],
  );
  const own = (text: string | null | undefined): string | null =>
    text && text.trim() ? text : null;
  return {
    purpose: own(row?.purpose_md) ?? global.purpose,
    schema: own(row?.schema_md) ?? global.schema,
  };
}