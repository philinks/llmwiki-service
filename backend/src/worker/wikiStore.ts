import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { load as parseYaml } from 'js-yaml';
import type { PoolClient } from 'pg';
import { getConfig } from '../config';
import { query, queryOne } from '../db';
import { createLogger } from '../logger';
import { projectWikiRoot } from '../storagePaths';
import type { PageCandidate } from './pageIdentity';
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
  '## 一个主题一页（最重要的约定）',
  '',
  '同一个主题只能有一个页面。多篇文章反复讲到同一个东西时，应当**改写同一页**，',
  '而不是各自新建一页 —— 重复页会让入链被摊薄、图谱出现多个孤立的同名节点。',
  '',
  '- 同一主题的不同叫法（中文全称/英文缩写/俗称/型号写法）属于**同一页**，',
  '  其它叫法写进 frontmatter.aliases，不要为缩写单独建页。',
  '- 路径（path）全局唯一且大小写敏感，因此**一律用小写或中文原名**：',
  '  `entities/Coherent.md` 与 `entities/coherent.md` 是重复页，只允许存在一个。',
  '- 同一主题也不要因「类型不同」而分建两页：`concepts/微环调制器.md` 与',
  '  `entities/微环调制器.md` 必须收敛成一页，类型以先建立的那页为准。',
  '',
  '## 命名约定',
  '',
  '- 概念页用中文全称：`concepts/共封装光学.md`，英文缩写 CPO 进 aliases。',
  '- 实体页用其正式名称（公司/产品/型号/人名的官方写法）：`entities/Marvell.md`，',
  '  不要另建 `entities/迈威尔.md`。',
  '- 标题里不要带「技术」「概述」「简介」这类后缀来区分同名主题 —— 那通常是在为同一个',
  '  概念造第二页；确有必要的区分请体现在正文里。',
  '',
  '## concept 还是 entity',
  '',
  '- concept：可被「是什么/为什么/怎么做」定义的技术、方法、架构、指标、协议、工艺。',
  '- entity：可指认的具体对象 —— 组织、人物、产品、型号、标准组织、地点。',
  '- 一个名字只能落在其中一个目录下；拿不准时按「它是不是一个具体的东西」判断。',
  '',
  '## frontmatter 字段',
  '',
  '- type：页面类型（上面六种之一，必填）',
  '- title：页面标题（必填，字符串）',
  '- aliases：别名数组（可选）—— 同一主题的其它叫法，供检索与 [[链接]] 解析使用',
  '- tags：标签数组',
  '- source：来源引用（raw/sources 下的相对路径或 sources/ 下的摘要页路径）',
  '',
  '## 正文约定',
  '',
  '- 正文首行用 `# 标题`。',
  '- 引用其它页面一律用 [[path]]（不带 .md 后缀也可）；指向已有页面时必须用它的确切路径。',
  '- 与既有内容矛盾处用 `> [!warning] 冲突` 标注。',
  '',
].join('\n');

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 去掉包裹的成对引号（单/双），没有引号则原样返回。 */
function unquote(value: string): string {
  const v = value.trim();
  const quoted =
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")));
  return quoted ? v.slice(1, -1).trim() : v;
}

/**
 * YAML 整体解析失败时的逐行兜底：目标是「把字段抢救出来」而不是完整还原 YAML 语义。
 *
 * 触发场景很常见 —— 模型把带冒号的值不加引号（`source: AMD: CPO 光收发器的光电协同设计`），
 * js-yaml 判定 `bad indentation of a mapping entry`，整段 frontmatter 被丢掉，
 * 连带 aliases 一起丢，[[别名]] 互链随即解析不到。这里按行抢救标量字段：
 * 值取第一个冒号之后的整段（值里的冒号原样保留），并支持 `key: [a, b]` 与 `- item` 两种数组写法。
 */
function salvageFrontmatter(yaml: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let arrayKey: string | null = null;

  for (const rawLine of yaml.split('\n')) {
    const line = rawLine.trimEnd();
    if (line.trim() === '') continue;

    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && arrayKey) {
      const value = unquote(item[1] ?? '');
      if (value) {
        const list = (out[arrayKey] as string[] | undefined) ?? [];
        list.push(value);
        out[arrayKey] = list;
      }
      continue;
    }

    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] as string;
    const value = (kv[2] ?? '').trim();

    if (value === '') {
      // `key:` 后面跟 `- item` 列表
      arrayKey = key;
      if (!Array.isArray(out[key])) out[key] = [];
      continue;
    }

    arrayKey = null;
    if (value.startsWith('[')) {
      out[key] = value
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((s) => unquote(s))
        .filter((s) => s !== '');
      continue;
    }
    out[key] = unquote(value);
  }
  return out;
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
    // 非法 YAML：整段丢弃会连 aliases 一起丢（互链随之失效），先逐行抢救字段，
    // 抢救到的 frontmatter 仍然可用；正文用 frontmatter 之后的部分，不重复保留原文。
    const salvaged = salvageFrontmatter(match[1] ?? '');
    const keys = Object.keys(salvaged);
    log.warn('frontmatter parse failed, salvaged fields line by line', {
      err: String(err),
      keys,
    });
    return { frontmatter: salvaged, body };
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

/** 候选页清单里每页附带的正文摘要长度：够 LLM 判断同义，又不至于把提示词撑爆。 */
const CANDIDATE_EXCERPT_CHARS = 200;

/**
 * 取候选页清单（供两步 CoT 判重/复用）。
 *
 * 排序是「入链数降序，其次最近更新」而不是单纯按更新时间：入链多的页是图谱枢纽，
 * 也正是最容易被 LLM 重复建页的主题（CPO 这类被反复讲到的概念入链最多），
 * 必须保证它们不会被「最近 500 条」这种排序挤出清单 —— 实测正是这个原因让
 * 第 2 步生成时看不到 concepts/CPO.md，于是又建了 concepts/CPO技术.md。
 */
export async function loadPageCandidates(
  projectId: string,
  limit: number,
): Promise<PageCandidate[]> {
  const rows = await query<{
    path: string;
    title: string | null;
    type: string | null;
    excerpt: string | null;
    aliases: string[] | null;
    inlinks: string;
  }>(
    `SELECT p.path, p.title, p.type,
            left(regexp_replace(coalesce(p.body, ''), '\\s+', ' ', 'g'), $3::int) AS excerpt,
            COALESCE((SELECT array_agg(a)::text[]
                        FROM jsonb_array_elements_text(
                          CASE WHEN jsonb_typeof(p.frontmatter->'aliases') = 'array'
                               THEN p.frontmatter->'aliases' ELSE '[]'::jsonb END) AS a),
                     '{}'::text[]) AS aliases,
            (SELECT count(*) FROM wiki_links l WHERE l.to_page = p.id) AS inlinks
       FROM wiki_pages p
      WHERE p.project_id = $1
      ORDER BY inlinks DESC, p.updated_at DESC
      LIMIT $2`,
    [projectId, limit, CANDIDATE_EXCERPT_CHARS],
  );
  return rows.map((r) => ({
    path: r.path,
    title: r.title,
    type: r.type,
    excerpt: (r.excerpt ?? '').trim(),
    aliases: r.aliases ?? [],
    // count(*) 是 BIGINT，pg 返回字符串
    inlinks: Number(r.inlinks),
  }));
}

/** 取指定页面的完整正文：生成阶段要改写既有页，必须先把它现有内容交给 LLM（否则等于整页覆盖）。 */
export async function loadPageBodies(
  projectId: string,
  paths: string[],
): Promise<Array<{ path: string; title: string | null; body: string }>> {
  if (paths.length === 0) return [];
  return query<{ path: string; title: string | null; body: string }>(
    `SELECT path, title, body FROM wiki_pages WHERE project_id = $1 AND path = ANY($2::text[])`,
    [projectId, paths],
  );
}

type PathRow = { id: string };

/**
 * 同步一页的出链：先删旧 wikilink 边再插新边（页面被改写后旧链接必须失效）。
 * 解析顺序（与前端 WikiMarkdown.resolveLink 保持一致，避免「后端能解析、前端显示灰」）：
 *   path 精确 → path + '.md' → path 去 '.md' → title → 文件名主干（含去 '.md'）→ frontmatter.aliases；
 * 都失败则跳过（记 debug 日志）。返回成功解析出的边数。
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
    // 去掉 ./ 前缀、反斜杠与 #锚点（[[页面#小节]] 与前端 resolveLink 同口径）
    const cleaned = target.trim().replace(/^\.\//, '').replace(/\\/g, '/').split('#')[0]?.trim() ?? '';
    if (!cleaned) continue;
    // 不带扩展名的写法：[[concepts/CPO]] 与 [[concepts/CPO.md]] 视为同一个目标
    const stem = cleaned.replace(/\.md$/i, '');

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
    if (!row.rows[0] && stem !== cleaned) {
      // 目标写了 .md 而库里路径没带：[[entities/ODCC.md]] → entities/ODCC
      row = await client.query<PathRow>(
        `SELECT id FROM wiki_pages WHERE project_id = $1 AND path = $2 LIMIT 1`,
        [projectId, stem],
      );
    }
    if (!row.rows[0]) {
      row = await client.query<PathRow>(
        `SELECT id FROM wiki_pages WHERE project_id = $1 AND lower(title) = lower($2) LIMIT 1`,
        [projectId, cleaned],
      );
    }
    if (!row.rows[0]) {
      // 文件名主干匹配（忽略目录、大小写与 .md）：[[PAM4]] 能落到 concepts/PAM4.md
      row = await client.query<PathRow>(
        `SELECT id FROM wiki_pages
          WHERE project_id = $1
            AND regexp_replace(regexp_replace(lower(path), '^.*/', ''), '\\.md$', '') = lower($2)
          LIMIT 1`,
        [projectId, stem],
      );
    }
    if (!row.rows[0]) {
      // 别名匹配：页面把 CPO 这类缩写/其它叫法写进了 frontmatter.aliases，[[CPO]] 应落到该页
      row = await client.query<PathRow>(
        `SELECT id FROM wiki_pages
          WHERE project_id = $1
            AND jsonb_typeof(frontmatter->'aliases') = 'array'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(frontmatter->'aliases') AS a
                         WHERE lower(a) = lower($2))
          LIMIT 1`,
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