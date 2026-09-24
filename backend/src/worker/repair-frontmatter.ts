import { dump as dumpYaml } from 'js-yaml';
import { closePool, query, withTransaction } from '../db';
import { appendLog, extractWikilinks, parseFrontmatter, sha256Hex, syncLinks } from './wikiStore';

/**
 * 存量「frontmatter 泄漏进正文」修复（一次性运维脚本，默认 dry-run，加 --apply 才落库）。
 *
 * 背景：旧版 parseFrontmatter 在 YAML 解析失败时返回 body = 原文（含 `---` 那一段），
 * 于是整段 frontmatter 被当成正文写进 DB —— 页面正文里直接显示
 * `type: concept title: ... aliases: [...]`，元数据表格渲染不出来。
 *
 * 触发原因很常见：模型把含冒号的值不加引号，例如
 *   source: 住友: 玻璃基板集成 3D 扩束透镜的 CPO 耦合方案与进展; LightXcelerate: …
 * js-yaml 判定 `bad indentation of a mapping entry`，整段 frontmatter 被丢进正文。
 *
 * 解析端已经修好（见 wikiStore.salvageFrontmatter：解析失败时逐行兜底抢救字段），
 * 但那只对之后新导入的页生效，存量脏数据要靠本脚本收拾：
 * 把 body 开头的 frontmatter 段拆出来重新解析，正文只保留 frontmatter 之后的部分。
 *
 * 磁盘文件不用改：ingest 落盘写的是模型原始输出，本来就是「`---` + frontmatter + 正文」的
 * 正确 Markdown 格式，坏的只有 DB 里被当正文存下的那一份。
 *
 * 幂等：正文不再以 `---` 开头的页直接跳过，可以反复跑。队列在飞期间跑一遍之后，
 * 等队列空了再跑一遍即可补齐中途被并发 ingest 覆盖的页（新版代码产出的正文本就是干净的）。
 *
 * 用法：
 *   node dist/worker/repair-frontmatter.js --project=光通信            # 只看计划
 *   node dist/worker/repair-frontmatter.js --project=光通信 --apply    # 真正修复
 *   node dist/worker/repair-frontmatter.js --project=光通信 --limit=2 --apply  # 先修 2 页验证
 *   node dist/worker/repair-frontmatter.js --all --apply
 */

interface PageRow {
  id: string;
  path: string;
  type: string | null;
  title: string | null;
  body: string;
  frontmatter: Record<string, unknown>;
  updated_at: Date;
}

interface ProjectRow {
  id: string;
  name: string;
}

function parseArgs(argv: string[]): {
  project: string | null;
  all: boolean;
  apply: boolean;
  limit: number | null;
} {
  let project: string | null = null;
  let all = false;
  let apply = false;
  let limit: number | null = null;
  for (const arg of argv) {
    if (arg.startsWith('--project=')) project = arg.slice('--project='.length).trim() || null;
    else if (arg === '--all') all = true;
    else if (arg === '--apply') apply = true;
    else if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length));
      if (Number.isFinite(n) && n > 0) limit = Math.floor(n);
    }
  }
  return { project, all, apply, limit };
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

/** 正文开头的 frontmatter 段（与 wikiStore.parseFrontmatter 的识别规则保持一致）。 */
const FM_BLOCK_RE = /^---[ \t]*\n[\s\S]*?\n---[ \t]*\n?/;

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    : [];
}

function firstHeading(body: string): string | null {
  const m = /^#[ \t]+(.+)$/m.exec(body);
  return m?.[1]?.trim() ?? null;
}

/** 保留页最终落盘的 Markdown（与 merge-duplicates.renderPage 一致，用于算 checksum）。 */
function renderPage(frontmatter: Record<string, unknown>, body: string): string {
  if (Object.keys(frontmatter).length === 0) return body;
  return `---\n${dumpYaml(frontmatter, { lineWidth: 200 }).trimEnd()}\n---\n\n${body}`;
}

interface Repair {
  page: PageRow;
  body: string;
  frontmatter: Record<string, unknown>;
  type: string | null;
  title: string | null;
}

/** 计算一页的修复结果；正文没有泄漏 frontmatter 时返回 null（幂等的关键）。 */
function planRepair(page: PageRow): Repair | null {
  if (!FM_BLOCK_RE.test(page.body)) return null;
  // 复用新版的解析逻辑：js-yaml 成功就正常解析，失败则逐行兜底抢救字段
  const { frontmatter: fromBody, body: cleaned } = parseFrontmatter(page.body);
  if (cleaned.trim() === '') {
    // 整页正文就只有一段 frontmatter（异常产物），清空会让页面变空，宁可留着
    process.stdout.write(`  跳过（剥离 frontmatter 后正文为空）：${page.path}\n`);
    return null;
  }

  // 既有 frontmatter 优先：里面的 aliases 是「同一主题其它叫法」的权威记录，
  // 被正文里那份旧的短别名覆盖会让 [[别名]] 互链重新断掉
  const frontmatter: Record<string, unknown> = { ...fromBody, ...page.frontmatter };
  const aliases = [...new Set([...stringList(page.frontmatter.aliases), ...stringList(fromBody.aliases)])];
  if (aliases.length > 0) frontmatter.aliases = aliases;
  else delete frontmatter.aliases;

  return {
    page,
    body: cleaned,
    frontmatter,
    type: page.type ?? str(frontmatter.type),
    title: page.title ?? str(frontmatter.title) ?? firstHeading(cleaned),
  };
}

async function repairProject(project: ProjectRow, apply: boolean, limit: number | null): Promise<void> {
  const pages = await query<PageRow>(
    `SELECT id, path, type, title, coalesce(body, '') AS body,
            coalesce(frontmatter, '{}'::jsonb) AS frontmatter, updated_at
       FROM wiki_pages
      WHERE project_id = $1
      ORDER BY path`,
    [project.id],
  );

  const repairs: Repair[] = [];
  for (const page of pages) {
    const repair = planRepair(page);
    if (repair) repairs.push(repair);
  }
  const selected = limit === null ? repairs : repairs.slice(0, limit);

  process.stdout.write(
    `[repair-frontmatter] project=${project.name} pages=${pages.length} `
      + `待修复=${repairs.length}（frontmatter 泄漏进正文）`
      + `${limit === null ? '' : ` 本次只处理前 ${selected.length} 页（--limit=${limit}）`}\n`,
  );
  for (const r of selected) {
    process.stdout.write(
      `  ${r.page.path}：正文 ${r.page.body.length} → ${r.body.length} 字，`
        + `frontmatter 字段 ${Object.keys(r.frontmatter).length} 个`
        + `${r.frontmatter.aliases ? `（含别名 ${(r.frontmatter.aliases as string[]).length} 条）` : ''}\n`,
    );
  }
  if (selected.length === 0) {
    process.stdout.write('[repair-frontmatter] 没有需要修复的页面\n');
    return;
  }
  if (!apply) {
    process.stdout.write('[repair-frontmatter] 这是 dry-run，未做任何修改（加 --apply 才会写回）\n');
    return;
  }

  let updated = 0;
  let skipped = 0;
  await withTransaction(async (client) => {
    for (const r of selected) {
      // 乐观并发：队列在飞时同一页可能刚被 ingest 整页覆盖，那就必须放弃这次修复，
      // 否则会把刚生成的新正文改回旧内容。判据用「正文内容」而不是 updated_at ——
      // pg 的 timestamptz 是微秒精度，node-postgres 读出来是毫秒精度的 Date，等值比较必然落空。
      const res = await client.query(
        `UPDATE wiki_pages
            SET body = $2, frontmatter = $3::jsonb, type = $4, title = $5,
                checksum = $6, updated_at = now()
          WHERE id = $1 AND body = $7`,
        [
          r.page.id,
          r.body,
          JSON.stringify(r.frontmatter),
          r.type,
          r.title,
          sha256Hex(renderPage(r.frontmatter, r.body)),
          r.page.body,
        ],
      );
      if (res.rowCount === 0) {
        skipped += 1;
        continue;
      }
      updated += 1;
      // 正文变了，出链按新正文重算（正常是等价集合，重算一次避免遗漏 frontmatter 里的链接）
      await syncLinks(client, project.id, r.page.id, extractWikilinks(r.body));
    }
  });

  await appendLog(
    project.id,
    `repair-frontmatter → 修复 ${updated} 页（frontmatter 泄漏进正文）`
      + `${skipped > 0 ? `，跳过 ${skipped} 页（期间被 ingest 覆盖）` : ''}`,
  );
  process.stdout.write(
    `[repair-frontmatter] 完成：修复 ${updated} 页`
      + `${skipped > 0 ? `，跳过 ${skipped} 页（期间被 ingest 覆盖，重跑一次即可）` : ''}\n`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const projects = await loadProjects(args.project, args.all);
  for (const project of projects) {
    await repairProject(project, args.apply, args.limit);
  }
}

if (require.main === module) {
  main()
    .then(async () => {
      await closePool().catch(() => undefined);
      process.exit(0);
    })
    .catch(async (err: unknown) => {
      process.stderr.write(`[repair-frontmatter] failed: ${String(err)}\n`);
      await closePool().catch(() => undefined);
      process.exit(1);
    });
}
