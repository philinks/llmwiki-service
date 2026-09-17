import { getConfig } from '../config';
import { query, queryOne, withTransaction } from '../db';
import { getLlmClient } from '../llm';
import { createLogger } from '../logger';
import { extractText, resolveWithinRoot } from './extract';
import { rebuildProjectCommunities } from './community-rebuild';
import { parseFileBlocks } from './parseFileBlocks';
import { buildAnalyzePrompt, buildGeneratePrompt, parseAnalysisJson, type Analysis } from './prompts';
import { markDone, markProgress, type ClaimedJob } from './queue';
import {
  appendLog,
  ensureGuidance,
  extractWikilinks,
  parseFrontmatter,
  sha256Hex,
  syncLinks,
  upsertPage,
  writeWikiFile,
} from './wikiStore';

/**
 * 单个 ingest job 的两步 CoT 编排（设计文档 §4.2 管线）。
 * progress 上报点：10 读文件 → 15 增量缓存 → 25 第 1 步分析 → 40 第 2 步生成
 *                → 60 parseFileBlocks → 80 落盘+写 DB → 95 收尾 → 100 done。
 *
 * 单一职责：本文件只做「一个 job 的编排」，失败一律向上抛；
 * job 重试状态与 sources.status 的失败处理都由 index.ts 负责。
 */

/** 页数上限：一次 ingest 生成过多页通常是 LLM 跑偏，限制数量避免刷爆 wiki 与 LLM 配额。 */
const MAX_PAGES_PER_JOB = 50;

const log = createLogger({ mod: 'worker', sub: 'ingest' });

export async function processJob(job: ClaimedJob): Promise<void> {
  const cfg = getConfig();
  const llm = getLlmClient();
  const jobLog = log.child({ job: job.id, source: job.source.id });
  const source = job.source;

  // ---- 10 读原始文件（raw 只读；路径先做防穿越校验） ----
  await markProgress(job.id, 10, 'extracting source document');
  const abs = resolveWithinRoot(cfg.storage.rawRoot, source.path);
  const { text, docType, warnings } = await extractText(abs);
  for (const w of warnings) jobLog.warn('extract warning', { warning: w });
  if (!text.trim()) throw new Error(`抽取文本为空，无法 ingest: ${source.path}`);
  jobLog.info('source extracted', { docType, chars: text.length });

  // ---- 15 增量缓存：来源内容未变则跳过，省下两次 LLM 调用 ----
  await markProgress(job.id, 15, 'checking incremental cache');
  if (
    cfg.ingest.incrementalCache &&
    source.sha256 &&
    source.sha256 === source.ingested_sha256
  ) {
    // 判据是「当前内容哈希 == 上次成功 ingest 时的哈希」：上传/导入会立刻把 sources.sha256
    // 更新为新内容的哈希，内容一变两者就不相等，必须重跑。若只判断「是否已有页面」，
    // 改了内容再上传同一路径会被误判为未变化而永远不重编译。
    // 页面存在性作为兜底：页面被人工清理过时应该重新编译，而不是继续跳过。
    const existing = await queryOne<{ id: string }>(
      `SELECT id FROM wiki_pages WHERE source_id = $1 AND project_id = $2 LIMIT 1`,
      [source.id, source.project_id],
    );
    if (existing) {
      await query(`UPDATE sources SET status = 'done' WHERE id = $1`, [source.id]);
      await markDone(job.id, 'skipped: source unchanged');
      jobLog.info('skipped: source unchanged (incremental cache hit)', { source: source.path });
      return;
    }
  } else if (cfg.ingest.incrementalCache && source.ingested_sha256) {
    jobLog.info('source content changed since last ingest; recompiling', { source: source.path });
  }

  // ---- 25 第 1 步 CoT：分析（只出 JSON） ----
  await markProgress(job.id, 25, 'step 1/2: analyzing document');
  const guidance = await ensureGuidance();
  const analysisRaw = await llm.chat(buildAnalyzePrompt(text, guidance), {
    model: cfg.llm.ingestModel,
  });
  let analysis: Analysis;
  try {
    analysis = parseAnalysisJson(analysisRaw);
  } catch (err) {
    jobLog.warn('step 1 analysis output unparsable', { raw: analysisRaw.slice(0, 500) });
    throw err;
  }
  jobLog.info('step 1 done', {
    topics: analysis.topics.length,
    entities: analysis.entities.length,
    contradictions: analysis.contradictions.length,
  });

  // ---- 40 第 2 步 CoT：生成多页 Markdown（注入已有页面清单以复用/互链） ----
  await markProgress(job.id, 40, 'step 2/2: generating wiki pages');
  const existingPages = await query<{ path: string; title: string | null }>(
    `SELECT path, title FROM wiki_pages WHERE project_id = $1 ORDER BY updated_at DESC LIMIT 500`,
    [source.project_id],
  );
  const generated = await llm.chat(buildGeneratePrompt(text, analysis, existingPages), {
    model: cfg.llm.ingestModel,
  });

  // ---- 60 防御性解析 LLM 输出的文件块 ----
  await markProgress(job.id, 60, 'parsing generated file blocks');
  const parsed = parseFileBlocks(generated);
  for (const w of parsed.warnings) jobLog.warn('parseFileBlocks warning', { warning: w });
  if (parsed.blocks.length === 0) {
    throw new Error('LLM 未产出任何可用的文件块（输出格式漂移，请检查提示词/模型）');
  }
  let blocks = parsed.blocks;
  if (blocks.length > MAX_PAGES_PER_JOB) {
    jobLog.warn('too many file blocks, only first N kept', {
      total: blocks.length,
      kept: MAX_PAGES_PER_JOB,
    });
    blocks = blocks.slice(0, MAX_PAGES_PER_JOB);
  }
  if (parsed.truncated) {
    jobLog.warn('LLM output truncated; partial page content kept', { blocks: blocks.length });
  }

  // ---- 80 落盘 + 写 DB ----
  await markProgress(job.id, 80, `writing ${blocks.length} wiki pages`);
  const pages = blocks.map((b) => {
    const { frontmatter, body } = parseFrontmatter(b.content);
    return { path: b.path, content: b.content, frontmatter, body, blockWarnings: b.warnings };
  });
  for (const page of pages) {
    for (const w of page.blockWarnings) jobLog.warn('block warning', { path: page.path, warning: w });
  }

  // 顺序刻意是「先落盘、再写 DB」：
  //  1) 写文件含 mkdir + rename（磁盘 IO），放进事务会显著拉长事务持有时间 —— 连接池只有 10 条，
  //     而 ingest 本身已被 LLM 拖慢，长事务会阻塞其它写者/autovacuum，故磁盘 IO 一律放在事务外；
  //  2) 文件是「编译产物」，即便 DB 事务回滚，残留文件会被下一次 ingest 覆盖，且随时可由 raw 重建，
  //     不污染真相层；反之先提交 DB 再落盘失败，就会出现「DB 有页、PV 无文件」，
  //     图谱/检索与 Obsidian 看到的 wiki 立刻不一致。故取「文件 → DB」。
  for (const page of pages) {
    await writeWikiFile(page.path, page.content);
  }

  await withTransaction(async (client) => {
    // 第一遍先 upsert 全部页面，第二遍再连边：这样「同批新页之间」的 [[链接]] 才能解析到
    // （同一事务内可见未提交行；若边写边连边，指向后面才创建的页面会全部落空）。
    const idByPath = new Map<string, string>();
    for (const page of pages) {
      const id = await upsertPage(client, {
        projectId: source.project_id,
        path: page.path,
        frontmatter: page.frontmatter,
        body: page.body,
        checksum: sha256Hex(page.content),
        sourceId: source.id,
      });
      idByPath.set(page.path, id);
    }

    let linkCount = 0;
    for (const page of pages) {
      const fromId = idByPath.get(page.path);
      if (!fromId) continue;
      linkCount += await syncLinks(client, source.project_id, fromId, extractWikilinks(page.body));
    }
    jobLog.info('pages upserted', { pages: idByPath.size, links: linkCount });
  });

  // ---- 95 收尾：来源状态 + 操作历史 ----
  await markProgress(job.id, 95, 'finalizing');
  // ingested_sha256 记的是「claim 时读到的那份内容」的哈希（第 10 步读的就是它）。
  // 若 ingest 期间又有人上传了新内容，两者不等，下一个 job 会照常重跑，不会漏编译。
  await query(`UPDATE sources SET status = 'done', ingested_sha256 = $2 WHERE id = $1`, [
    source.id,
    source.sha256,
  ]);
  await appendLog(
    `ingest ${source.path} → ${pages.length} 页（doc_type=${docType}${parsed.truncated ? '，LLM 输出被截断' : ''}）`,
  );

  // ---- 100 done ----
  await markDone(job.id, `ingested ${pages.length} pages`);
  jobLog.info('ingest finished', { pages: pages.length, truncated: parsed.truncated });

  // 重建社区划分，让新页面的归属立刻可用（否则要等次日 3 点的 CronJob，图谱上的分簇会滞后）。
  // 社区只是展示层增强，失败不改变 job 成败：只告警，交给 CronJob 兜底。
  try {
    jobLog.info('communities rebuilt', await rebuildProjectCommunities(source.project_id));
  } catch (err) {
    jobLog.warn('community rebuild failed; clustering stays stale', { error: String(err) });
  }
}