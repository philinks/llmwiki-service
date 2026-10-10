import { getConfig } from '../config';
import { query, queryOne, withTransaction } from '../db';
import { getLlmClient } from '../llm';
import { createLogger } from '../logger';
import { projectRawRoot } from '../storagePaths';
import { extractText, resolveWithinRoot } from './extract';
import { extractImages, sanitizeImageRefs } from './images';
import { rebuildProjectCommunities } from './community-rebuild';
import { parseFileBlocks, type ParsedBlock } from './parseFileBlocks';
import {
  MAX_PAGE_CANDIDATES,
  buildPageIndex,
  canonicalizeBlockPath,
  reconcileSuggestedPages,
  type PageIndex,
} from './pageIdentity';
import {
  buildAnalyzePrompt,
  buildGeneratePagePrompt,
  parseAnalysisJson,
  type Analysis,
  type CandidateImage,
  type PlacedImage,
} from './prompts';
import { markDone, markProgress, type ClaimedJob } from './queue';
import {
  appendLog,
  ensureGuidance,
  extractWikilinks,
  loadPageBodies,
  loadPageCandidates,
  parseFrontmatter,
  sha256Hex,
  syncLinks,
  upsertPage,
  writeWikiAsset,
  writeWikiFile,
} from './wikiStore';

/**
 * 单个 ingest job 的两步 CoT 编排（设计文档 §4.2 管线）。
 * progress 上报点：5 增量缓存 → 10 读文件 → 12 抽插图 → 25 第 1 步分析 → 40 第 2 步生成
 *                → 60 parseFileBlocks → 80 落盘+写 DB → 95 收尾 → 100 done。
 *
 * 单一职责：本文件只做「一个 job 的编排」，失败一律向上抛；
 * job 重试状态与 sources.status 的失败处理都由 index.ts 负责。
 */

/** 页数上限：一次 ingest 生成过多页通常是 LLM 跑偏，限制数量避免刷爆 wiki 与 LLM 配额。 */
const MAX_PAGES_PER_JOB = 50;

/**
 * 第 2 步单页生成的最大输出预算。
 * 实测解码吞吐约 35 tok/s，12288 tokens ≈ 350s，远低于 llm-config 的 timeout_sec；
 * 单页正常只有几百字，这个预算足够容纳长页 + frontmatter，不会像整篇生成那样被截断。
 */
const GENERATE_PAGE_MAX_TOKENS = 12288;

const log = createLogger({ mod: 'worker', sub: 'ingest' });

/**
 * 落库前的路径校正 + 同批去重：
 *   1. 路径与既有页同键（大小写/目录/分隔符差异）→ 改写为既有页路径，并回既有页；
 *   2. 校正后撞到同一路径的两个块 → 正文按出现顺序拼接成一页（模型偶尔会把同一页写两遍）。
 * 提示词已经要求只用 suggested_pages 里的路径，这里是「模型漂移也要收敛」的兜底。
 */
function mergeDuplicateBlocks(
  blocks: ParsedBlock[],
  index: PageIndex,
  jobLog: ReturnType<typeof log.child>,
): ParsedBlock[] {
  const byPath = new Map<string, ParsedBlock>();
  for (const block of blocks) {
    const path = canonicalizeBlockPath(block.path, index);
    if (path !== block.path) {
      jobLog.warn('block path merged into existing page', { from: block.path, to: path });
    }
    const prev = byPath.get(path);
    if (!prev) {
      byPath.set(path, { ...block, path });
      continue;
    }
    jobLog.warn('duplicate blocks in one batch merged', { path });
    byPath.set(path, {
      path,
      content: `${prev.content.trimEnd()}\n\n${block.content.trim()}`,
      warnings: [...prev.warnings, ...block.warnings],
    });
  }
  return [...byPath.values()];
}

export async function processJob(job: ClaimedJob): Promise<void> {
  const cfg = getConfig();
  const llm = getLlmClient();
  const jobLog = log.child({ job: job.id, source: job.source.id });
  const source = job.source;

  // ---- 5 增量缓存：来源内容未变则跳过，省下抽图与两次 LLM 调用 ----
  // 刻意排在读文件之前：抽插图（逐张重渲整页裁切）与扫描件 OCR 都是几十秒到几分钟的活，
  // 缓存命中时做这些纯属浪费，还会往 PV 写入最终没人引用的图片。
  await markProgress(job.id, 5, 'checking incremental cache');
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

  // ---- 10 读原始文件（raw 只读；路径先做防穿越校验） ----
  await markProgress(job.id, 10, 'extracting source document');
  const abs = resolveWithinRoot(projectRawRoot(source.project_id), source.path);
  // 空文本由 extractText 直接抛错（带具体原因，如「疑似扫描件」），这里不再重复兜底。
  // 扫描件的 OCR 一页要几秒，几十页会在这里停留几分钟，因此把逐页进度写进 job.message，
  // 否则界面会一直停在 10% 看不出是在干活还是卡死。
  const { text, docType, warnings, hasTextLayer } = await extractText(abs, (done, total) =>
    markProgress(job.id, 10, `ocr ${done}/${total} pages`),
  );
  for (const w of warnings) jobLog.warn('extract warning', { warning: w });
  jobLog.info('source extracted', { docType, chars: text.length });

  // ---- 12 抽插图（先落盘，后面两步 CoT 才能给出可用的引用路径） ----
  await markProgress(job.id, 12, 'extracting images');
  // 候选图清单的 id 就是这里的下标 +1，LLM 在分析阶段用它指代某张图
  const candidates: CandidateImage[] = [];
  const refById = new Map<number, { ref: string; page: number }>();
  try {
    const extracted = await extractImages(abs, docType, hasTextLayer);
    for (const w of extracted.warnings) jobLog.warn('image warning', { warning: w });
    for (const image of extracted.images) {
      const id = candidates.length + 1;
      refById.set(id, {
        ref: await writeWikiAsset(source.project_id, source.id, image.name, image.data),
        page: image.page,
      });
      candidates.push({ id, page: image.page, width: image.width, height: image.height, hint: image.hint });
    }
    jobLog.info('images extracted', { count: extracted.images.length });
  } catch (err) {
    // 图只是增强，正文才是主体：抽图失败不该让整个 ingest 失败
    jobLog.warn('image extraction failed; continuing without images', { error: String(err) });
  }

  // ---- 25 第 1 步 CoT：分析（只出 JSON） ----
  await markProgress(job.id, 25, 'step 1/2: analyzing document');
  const guidance = await ensureGuidance(source.project_id);
  // 候选页清单：两步 CoT 共用同一份。第 1 步据此判定每条建议页是「新建」还是「复用既有页」，
  // 第 2 步据此改写既有页。此前第 1 步完全看不到已有页面，是同一主题被反复建页的直接原因。
  const pageCandidates = await loadPageCandidates(source.project_id, MAX_PAGE_CANDIDATES);
  const pageIndex = buildPageIndex(pageCandidates);
  jobLog.info('page candidates loaded', { candidates: pageCandidates.length });
  // 两步 CoT 都关掉模型内部思考（thinking: false）：思考与正文共用 max_tokens 预算，
  // 实测生成步会思考几分钟把 32768 吃光、正文为空导致整个 job 失败。见 llm.ts 的 ChatOptions.thinking。
  const analysisRaw = await llm.chat(
    buildAnalyzePrompt(text, { ...guidance, images: candidates, candidates: pageCandidates }),
    {
      model: cfg.llm.ingestModel,
      thinking: false,
    },
  );
  let analysis: Analysis;
  try {
    analysis = parseAnalysisJson(analysisRaw);
  } catch (err) {
    jobLog.warn('step 1 analysis output unparsable', { raw: analysisRaw.slice(0, 500) });
    throw err;
  }
  // 校验并回填建议页：LLM 给的路径必须真的对应一页，且不能是既有页的「另一种写法」
  // （大小写、目录、分隔符差异）；对不上的一律并回既有页，杜绝同主题多页。
  const reconciled = reconcileSuggestedPages(analysis.suggested_pages, pageIndex);
  if (reconciled.remap.size > 0) {
    jobLog.info('suggested pages merged into existing pages', {
      remap: [...reconciled.remap].map(([from, to]) => `${from} → ${to}`).join(', '),
    });
  }
  analysis.suggested_pages = reconciled.pages;
  // 图片归属跟着路径改写走，否则第 2 步会把图挂到不存在的页面上
  for (const img of analysis.images) {
    const to = reconciled.remap.get(img.forPage);
    if (to) img.forPage = to;
  }
  jobLog.info('step 1 done', {
    topics: analysis.topics.length,
    entities: analysis.entities.length,
    contradictions: analysis.contradictions.length,
    pages: analysis.suggested_pages.length,
    reuse: analysis.suggested_pages.filter((p) => p.action === 'existing').length,
  });

  // 图片归属同样要校验：LLM 看不到图，可能给出不存在的编号、或把图挂到它没打算建的页面上。
  // 引用路径一概由这里（而非 LLM）决定，LLM 只负责「哪张图属于哪一页、图注写什么」。
  const allowedPages = new Set(analysis.suggested_pages.map((p) => p.path));
  const placed: PlacedImage[] = [];
  const usedIds = new Set<number>();
  for (const item of analysis.images) {
    const hit = refById.get(item.id);
    if (!hit) {
      jobLog.warn('analysis referenced unknown image id', { id: item.id });
      continue;
    }
    if (!allowedPages.has(item.forPage)) {
      jobLog.warn('analysis attached image to a page not in suggested_pages', {
        id: item.id,
        forPage: item.forPage,
      });
      continue;
    }
    if (usedIds.has(item.id)) continue;
    usedIds.add(item.id);
    placed.push({ pagePath: item.forPage, ref: hit.ref, page: hit.page, caption: item.caption });
  }
  jobLog.info('images placed', { candidates: candidates.length, placed: placed.length });

  // ---- 40 第 2 步 CoT：逐页生成 Markdown（注入候选页清单 + 待改写页全文） ----
  // 刻意「一次 LLM 调用只生成一页」而不是一次生成整篇：整篇生成时输出长度随页数线性增长，
  // 页数一多必然撞上 max_tokens 上限、单次耗时也超过 timeout_sec（实测 ≥6 页的文档全部超时失败）。
  // 逐页调用后单次输出与耗时都可控，进度也能按页细化。
  await markProgress(job.id, 40, 'step 2/2: generating wiki pages');
  // 要改写的既有页必须把「现有全文」交给 LLM：只给路径等于让它整页覆盖，
  // 旧来源的素材会在第二次 ingest 时被抹掉（upsert 是 SET body = EXCLUDED.body）。
  const rewritePaths = analysis.suggested_pages
    .filter((p) => p.action === 'existing')
    .map((p) => p.path);
  const existingBodies = await loadPageBodies(source.project_id, rewritePaths);
  jobLog.info('pages to rewrite', { requested: rewritePaths.length, loaded: existingBodies.length });

  const targets = analysis.suggested_pages;
  const generatedParts: string[] = [];
  for (const [i, target] of targets.entries()) {
    // 进度从 40 一路走到 60（每页均分这 20 个百分点），与后面的 60 parseFileBlocks 无缝衔接
    await markProgress(
      job.id,
      40 + Math.round(((i + 1) / targets.length) * 20),
      `step 2/2: generating page ${i + 1}/${targets.length}`,
    );
    const part = await llm.chat(
      buildGeneratePagePrompt(
        text,
        analysis,
        target,
        pageCandidates,
        existingBodies.filter((b) => b.path === target.path),
        placed.filter((img) => img.pagePath === target.path),
      ),
      {
        model: cfg.llm.ingestModel,
        thinking: false,
        maxTokens: GENERATE_PAGE_MAX_TOKENS,
      },
    );
    generatedParts.push(part);
  }
  jobLog.info('step 2 done', { pages: targets.length });
  const generated = generatedParts.join('\n\n');

  // ---- 60 防御性解析 LLM 输出的文件块 ----
  await markProgress(job.id, 60, 'parsing generated file blocks');
  const parsed = parseFileBlocks(generated);
  for (const w of parsed.warnings) jobLog.warn('parseFileBlocks warning', { warning: w });
  if (parsed.blocks.length === 0) {
    throw new Error('LLM 未产出任何可用的文件块（输出格式漂移，请检查提示词/模型）');
  }
  // 最后一道确定性防线：把「既有页的另一种写法」并回既有页（提示词已要求，但模型仍会漂移）
  let blocks = mergeDuplicateBlocks(parsed.blocks, pageIndex, jobLog);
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
  const allowedRefs = new Set(placed.map((img) => img.ref));
  let droppedRefs = 0;
  const pages = blocks.map((b) => {
    // 拦掉清单之外的图片引用（LLM 改写路径或凭空编造的图），否则页面里会留下永久裂图
    const sanitized = sanitizeImageRefs(b.content, allowedRefs);
    droppedRefs += sanitized.dropped;
    const { frontmatter, body } = parseFrontmatter(sanitized.body);
    // 改写的既有页：type/title 一律沿用既有页，避免同一主题在 concept/entity 之间来回翻
    const canonical = pageIndex.byPath.get(b.path.trim().toLowerCase());
    if (canonical?.type) frontmatter.type = canonical.type;
    if (canonical?.title) frontmatter.title = canonical.title;
    // 别名取并集：既有页的 aliases 是「同一主题的其它叫法」的权威记录（合并脚本也往里写），
    // 模型这次没写全就沿用旧的，否则 [[CPO]] 这类互链会因别名丢失而解析不到
    if (canonical) {
      const incoming = Array.isArray(frontmatter.aliases)
        ? frontmatter.aliases.filter((a): a is string => typeof a === 'string' && a.trim() !== '')
        : [];
      const merged = [...new Set([...canonical.aliases, ...incoming])];
      if (merged.length > 0) frontmatter.aliases = merged;
      else delete frontmatter.aliases;
    }
    return { path: b.path, content: sanitized.body, frontmatter, body, blockWarnings: b.warnings };
  });
  for (const page of pages) {
    for (const w of page.blockWarnings) jobLog.warn('block warning', { path: page.path, warning: w });
  }
  if (droppedRefs > 0) {
    jobLog.warn('removed image refs that were not extracted', { count: droppedRefs });
  }
  const inserted = placed.filter((img) => pages.some((page) => page.content.includes(img.ref)));
  if (inserted.length < placed.length) {
    jobLog.warn('LLM did not insert every placed image', {
      placed: placed.length,
      inserted: inserted.length,
    });
  }

  // 顺序刻意是「先落盘、再写 DB」：
  //  1) 写文件含 mkdir + rename（磁盘 IO），放进事务会显著拉长事务持有时间 —— 连接池只有 10 条，
  //     而 ingest 本身已被 LLM 拖慢，长事务会阻塞其它写者/autovacuum，故磁盘 IO 一律放在事务外；
  //  2) 文件是「编译产物」，即便 DB 事务回滚，残留文件会被下一次 ingest 覆盖，且随时可由 raw 重建，
  //     不污染真相层；反之先提交 DB 再落盘失败，就会出现「DB 有页、PV 无文件」，
  //     图谱/检索与 Obsidian 看到的 wiki 立刻不一致。故取「文件 → DB」。
  for (const page of pages) {
    await writeWikiFile(source.project_id, page.path, page.content);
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
    source.project_id,
    `ingest ${source.path} → ${pages.length} 页` +
      `${inserted.length > 0 ? `、${inserted.length} 张插图` : ''}` +
      `（doc_type=${docType}${parsed.truncated ? '，LLM 输出被截断' : ''}）`,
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