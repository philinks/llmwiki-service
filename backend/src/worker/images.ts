import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { posix, join } from 'node:path';
import { promisify } from 'node:util';
import { unzipSync } from 'fflate';
import { imageSize } from 'image-size';
import {
  ARTICLE_ASSETS_MANIFEST,
  articleAssetsDir,
  parseArticleImageManifest,
  type ArticleImageRef,
} from '../articleAssets';
import { createLogger } from '../logger';
import type { DocType } from './extract';
import { slideMediaFiles } from './office';
import { ASSET_DIR } from './wikiStore';

/**
 * 抽取文档里「值得放进 wiki」的插图（设计文档 §2.2 的补充）。
 *
 * 图片来源：
 *   - PDF → pdftohtml 取页面上的放置矩形 + pdftoppm 重渲裁切（poppler 自带，与 OCR 共用依赖）
 *   - pptx/docx → ZIP 里的 media 目录（与 OCR 无关，纯解压）
 *
 * 「有价值」只能靠启发式判断，因为集群里只有文本推理服务、没有视觉模型 —— LLM 看不见图，
 * 无法理解图片内容。因此这里只做「内容图 vs 装饰图」的区分（尺寸/长宽比/去重/跨页重复），
 * 图片语义与归属由图注阶段按页码 + 该页文字推断（见 prompts.ts）。
 */

const log = createLogger({ mod: 'worker', sub: 'images' });

const run = promisify(execFile);

/** poppler 调用限时：pdftohtml 解析整份文档实测几秒；裁切一张要重渲整页，实测约 3s。 */
const POPPLER_TIMEOUT_MS = 180_000;

/**
 * 只从 PDF 前 N 页抽图。几百页的文档走完整条抽图链路既费 CPU 又占 /tmp，
 * 而最终落库的图还有 20 张上限，后面的页本来就留不下来，所以从源头限制范围。
 */
const MAX_PDF_IMAGE_PAGES = 100;

/** 短边下限：低于此值的多半是图标、项目符号、二维码（按 300dpi 裁切后的像素计，200px ≈ 0.67in）。 */
const MIN_SHORT_SIDE = 200;
/** 面积下限：拦掉 280x274 这类 logo（短边够长但整体很小）。 */
const MIN_AREA = 300 * 300;
/** 长宽比上限：实测 1311x146 这种 9:1 的条状图是标题底色/分隔条，不是内容。 */
const MAX_ASPECT_RATIO = 6;

/** 单图体积上限：超过的多是整页封面大图，一张就顶掉整个预算。 */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** 单文档落库张数上限：一份文档几十张图会让 wiki 页变成图库，也拖慢编译。 */
const MAX_IMAGES = 20;
/** 单文档图片总字节上限（JuiceFS 是共享卷，要防单个来源占满）。 */
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

/**
 * 「同一尺寸出现在几个页以上就当成版式模板」。
 *
 * 实测依据（ODCC 白皮书 56 页）：1191x1693 的图在 56 个页面上各出现一次，
 * 而内容只有 1 份 —— 是每页铺底的背景水印。真插图的尺寸只会出现在 1~2 个页面上。
 * 取 4 是留出余量：同一张图在「目录 + 正文」出现两次属正常。
 */
const TEMPLATE_SIZE_PAGES = 4;

/** 浏览器能直接显示、且 image-size 能读出尺寸的位图格式；emf/wmf 是矢量，无法显示也不便估尺寸。 */
const RASTER_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

export interface DocImage {
  /** 落盘文件名：内容哈希 + 扩展名。同图跨来源天然同名，便于复用与去重。 */
  name: string;
  /** 所在页码（PDF 页码 / pptx 放映页序，1 起）。docx 没有页概念，记 0 表示未知。 */
  page: number;
  width: number;
  height: number;
  bytes: number;
  data: Buffer;
  /** 紧邻的原文文字：只有网页文章这类「没有页码」的来源才有（见 articleAssets.ts）。 */
  hint?: string;
}

interface Candidate {
  page: number;
  width: number;
  height: number;
  bytes: number;
  data: Buffer;
  ext: string;
  hint?: string;
}

/** 读图片尺寸；读不出（文件截断/格式不在支持列表）返回 null，由调用方丢弃。 */
function dimensionsOf(data: Buffer): { width: number; height: number } | null {
  try {
    const size = imageSize(data);
    const { width, height } = size;
    if (!width || !height) return null;
    return { width, height };
  } catch {
    return null;
  }
}

/** 尺寸判据：图标/装饰图靠短边、面积、长宽比三条一起拦。抽图与筛选两处共用，避免阈值漂移。 */
function dimensionAccepted(width: number, height: number): boolean {
  const shortSide = Math.min(width, height);
  const longSide = Math.max(width, height);
  return shortSide >= MIN_SHORT_SIDE && width * height >= MIN_AREA && longSide / shortSide <= MAX_ASPECT_RATIO;
}

/**
 * 统一筛选：尺寸 → 体积 → 版式模板 → 内容去重 → 数量与总量预算。
 *
 * 顺序有讲究：
 *  - 「版式模板」必须在「内容去重」之前 —— 每页铺同一张背景时，去重会先把几十张合成 1 张，
 *    之后按「同尺寸跨了几页」判断就只剩 1 页，规则失效（实测踩过这个坑）；
 *  - 「内容去重」放在最后一道筛选，避免同一张图反复参与统计；
 *  - 预算截断放最后，它只影响「留几张」，不影响「哪些是内容图」的判断。
 *
 * 蒙版（PDF 的 smask）不在这里判：改走页面放置框之后，没被画到页面上的蒙版本来就不会进候选。
 *
 * preDroppedByDimension：抽取阶段已按渲染尺寸预筛掉的张数，仅用于把 warning 的总数报准
 * （那些图同样属于「过小/过扁」，只是没进这个函数）。
 */
function selectImages(candidates: Candidate[], hasTextLayer: boolean, preDroppedByDimension = 0): {
  images: DocImage[];
  warnings: string[];
} {
  const warnings: string[] = [];
  let dropped = preDroppedByDimension;

  const byDimension = candidates.filter((c) => {
    if (dimensionAccepted(c.width, c.height)) return true;
    dropped += 1;
    return false;
  });
  if (dropped > 0) {
    warnings.push(
      `丢弃 ${dropped} 张过小/过扁的图（短边 < ${MIN_SHORT_SIDE}px、面积 < ${MIN_AREA}px² 或长宽比 > ${MAX_ASPECT_RATIO}:1，判定为图标/装饰）`,
    );
  }

  let oversized = 0;
  const bySize = byDimension.filter((c) => {
    if (c.bytes <= MAX_IMAGE_BYTES) return true;
    oversized += 1;
    return false;
  });
  if (oversized > 0) {
    warnings.push(`丢弃 ${oversized} 张超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 的图（多为整页封面大图）`);
  }

  // 版式模板：仅对「有文本层」的文档启用。扫描件/图片型 PDF 的信息本就全在图里，
  // 每页一张同尺寸的页面图是正常形态，按重复丢弃会把整份文档的图删光。
  let kept = bySize;
  if (hasTextLayer) {
    const pagesByDimension = new Map<string, Set<number>>();
    for (const candidate of kept) {
      const key = `${candidate.width}x${candidate.height}`;
      const pages = pagesByDimension.get(key) ?? new Set<number>();
      pages.add(candidate.page);
      pagesByDimension.set(key, pages);
    }
    const templateKeys = new Set(
      [...pagesByDimension.entries()]
        .filter(([, pages]) => pages.size >= TEMPLATE_SIZE_PAGES)
        .map(([key]) => key),
    );
    if (templateKeys.size > 0) {
      kept = kept.filter((c) => !templateKeys.has(`${c.width}x${c.height}`));
      warnings.push(
        `丢弃 ${templateKeys.size} 组跨 ${TEMPLATE_SIZE_PAGES} 页以上重复出现的同尺寸图（判定为页面背景/水印等版式模板）`,
      );
    }
  }

  // 内容去重：同一张图在文档里出现多次（目录缩略图、重复铺底）只留第一处
  const seen = new Set<string>();
  let duplicated = 0;
  const unique: Candidate[] = [];
  for (const candidate of kept) {
    const hash = createHash('sha256').update(candidate.data).digest('hex');
    if (seen.has(hash)) {
      duplicated += 1;
      continue;
    }
    seen.add(hash);
    unique.push(candidate);
  }
  if (duplicated > 0) warnings.push(`合并了 ${duplicated} 张重复出现的图（内容完全相同）`);
  kept = unique;

  // 按页码排序（同页内大图在前），让图注阶段看到的是「阅读顺序」
  kept.sort((a, b) => (a.page === b.page ? b.width * b.height - a.width * a.height : a.page - b.page));

  const withinBudget: DocImage[] = [];
  let totalBytes = 0;
  for (const candidate of kept) {
    if (withinBudget.length >= MAX_IMAGES || totalBytes + candidate.bytes > MAX_TOTAL_BYTES) break;
    totalBytes += candidate.bytes;
    withinBudget.push({
      name: `${createHash('sha256').update(candidate.data).digest('hex').slice(0, 12)}${candidate.ext}`,
      page: candidate.page,
      width: candidate.width,
      height: candidate.height,
      bytes: candidate.bytes,
      data: candidate.data,
      hint: candidate.hint,
    });
  }
  if (withinBudget.length < kept.length) {
    warnings.push(
      `候选图 ${kept.length} 张超过预算（最多 ${MAX_IMAGES} 张 / ${MAX_TOTAL_BYTES / 1024 / 1024}MB），仅保留前 ${withinBudget.length} 张`,
    );
  }

  return { images: withinBudget, warnings };
}

/**
 * PDF 取图走「页面渲染」而不是直接导出内嵌图流，是因为 pdfimages 的两个硬伤（实测 ECOC26-682.pdf）：
 *
 *  - 朝向：该文档第 2 页的 23 个图片对象全部按 `(w, 0, 0, -h, x, y)` 放置（d 为负 = 带一次上下翻转），
 *    而 pdfimages 导出的是未套用该变换的原始采样。把导出的图与页面渲染做互相关：上下镜像 r=0.92，
 *    正立只有 0.15~0.27 —— 抽出来的图相对读者在 PDF 里看到的正好上下颠倒；
 *  - 完整性：出版商会把一整张 figure 切成若干条首尾相接的 XObject 存（Fig.1 被切成 5 条
 *    207.12x41.34pt 的横带），pdfimages 只能一条一条抽，每张都只是整图的零头。
 *
 * 所以改成：pdftohtml 拿图片在页面上的放置矩形 → 合并相邻切片还原整图 → pdftoppm 按矩形
 * 重渲该页再裁切。这样出来的图与读者看到的完全一致，朝向与完整度都不需要额外校正。
 */
/** pdftohtml 的坐标空间：默认 zoom 1.5，即 108 dpi。 */
const PDFTOHTML_DPI = 108;
/** 裁切图的分辨率：论文插图 300dpi 足够，再高只是徒增体积。 */
const FIGURE_RENDER_DPI = 300;
/** 纵向间隙不超过它（108dpi 像素，约 5pt）且横向重叠的相邻框，判为同一张图的切片。 */
const SLICE_MERGE_GAP_PX = 8;
/** 横向重叠占较窄一方的比例下限：低于此值是并排的两张图，不能合并。 */
const SLICE_MERGE_OVERLAP = 0.6;
/** 单份文档最多渲多少张：裁切一张要重渲整页（实测约 3s），必须封顶。 */
const MAX_RENDERS = 40;

/** 页面上的一个图片放置框（108dpi 像素，原点在页面左上、y 向下）。 */
interface ImageBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface PdfPageImageBoxes {
  page: number;
  widthPx: number;
  heightPx: number;
  boxes: ImageBox[];
}

/**
 * 解析 `pdftohtml -xml` 的输出，按页取出所有图片的放置矩形。
 *
 * `<image>` 的 width/height 是**带符号**的：pdftohtml 用负的高度表示这张图经过了翻转
 * （对应 PDF 里 `d<0` 的放置矩阵），此时 top 落在框的下边缘。所以上下边要取 top 与
 * top+height 的较小/较大者，不能直接按 top ~ top+height 算。
 */
function parsePdfImageBoxes(xml: string): PdfPageImageBoxes[] {
  const pages: PdfPageImageBoxes[] = [];
  const pageRe = /<page\b[^>]*>([\s\S]*?)<\/page>/g;
  let pageMatch: RegExpExecArray | null;
  while ((pageMatch = pageRe.exec(xml)) !== null) {
    const openTag = pageMatch[0].slice(0, pageMatch[0].indexOf('>') + 1);
    const page = Number.parseInt(/\bnumber="(-?\d+)"/.exec(openTag)?.[1] ?? '', 10);
    if (!Number.isFinite(page)) continue;
    const widthPx = Number.parseInt(/\bwidth="(-?\d+)"/.exec(openTag)?.[1] ?? '', 10);
    const heightPx = Number.parseInt(/\bheight="(-?\d+)"/.exec(openTag)?.[1] ?? '', 10);

    const boxes: ImageBox[] = [];
    const imageRe = /<image\b[^>]*>/g;
    let imageMatch: RegExpExecArray | null;
    while ((imageMatch = imageRe.exec(pageMatch[1] as string)) !== null) {
      const tag = imageMatch[0];
      const top = Number.parseInt(/\btop="(-?\d+)"/.exec(tag)?.[1] ?? '', 10);
      const left = Number.parseInt(/\bleft="(-?\d+)"/.exec(tag)?.[1] ?? '', 10);
      const width = Number.parseInt(/\bwidth="(-?\d+)"/.exec(tag)?.[1] ?? '', 10);
      const height = Number.parseInt(/\bheight="(-?\d+)"/.exec(tag)?.[1] ?? '', 10);
      if (![top, left, width, height].every((n) => Number.isFinite(n))) continue;
      const x1 = left + Math.min(0, width);
      const x2 = left + Math.max(0, width);
      const y1 = top + Math.min(0, height);
      const y2 = top + Math.max(0, height);
      if (x2 - x1 <= 0 || y2 - y1 <= 0) continue;
      boxes.push({ x1, y1, x2, y2 });
    }
    pages.push({
      page,
      widthPx: Number.isFinite(widthPx) ? widthPx : 0,
      heightPx: Number.isFinite(heightPx) ? heightPx : 0,
      boxes,
    });
  }
  return pages;
}

/** 横向重叠占较窄一方的比例。 */
function overlapRatio(a: ImageBox, b: ImageBox): number {
  const overlap = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  if (overlap <= 0) return 0;
  return overlap / Math.min(a.x2 - a.x1, b.x2 - b.x1);
}

/**
 * 把「一张 figure 被切成若干条」的相邻框合并回整张图。判据是横向重叠 >= 60% 且纵向间隙
 * <= SLICE_MERGE_GAP_PX —— 出版商切出来的条首尾相接（实测间隙为 0），而并排的两张图横向
 * 重叠很低、图与图之间又隔着图注，间隙会被拉开。扫到不再变化为止，因为合并后的框可能
 * 又与下一条相接。
 */
function mergeImageBoxes(boxes: ImageBox[]): ImageBox[] {
  let groups = boxes.map((box) => ({ ...box }));
  for (let pass = 0; pass < 5; pass += 1) {
    const merged: ImageBox[] = [];
    let changed = false;
    for (const box of [...groups].sort((a, b) => a.y1 - b.y1)) {
      const hit = merged.find(
        (group) =>
          overlapRatio(group, box) >= SLICE_MERGE_OVERLAP &&
          Math.max(group.y1, box.y1) - Math.min(group.y2, box.y2) <= SLICE_MERGE_GAP_PX,
      );
      if (!hit) {
        merged.push({ ...box });
        continue;
      }
      hit.x1 = Math.min(hit.x1, box.x1);
      hit.y1 = Math.min(hit.y1, box.y1);
      hit.x2 = Math.max(hit.x2, box.x2);
      hit.y2 = Math.max(hit.y2, box.y2);
      changed = true;
    }
    groups = merged;
    if (!changed) break;
  }
  return groups;
}

/** 108dpi 的放置框换算成裁切图的目标像素尺寸。 */
function renderedSize(box: ImageBox): { width: number; height: number } {
  const scale = FIGURE_RENDER_DPI / PDFTOHTML_DPI;
  return {
    width: Math.round((box.x2 - box.x1) * scale),
    height: Math.round((box.y2 - box.y1) * scale),
  };
}

/**
 * 让 pdftoppm 重渲该页并把放置框那块裁出来。单张失败返回 null —— 图只是增强，
 * 不该让整份文档的抽取失败。
 */
async function renderBox(
  absPath: string,
  tempDir: string,
  target: { page: number; box: ImageBox; pageWidthPx: number; pageHeightPx: number },
  seq: number,
): Promise<{ data: Buffer; width: number; height: number } | null> {
  const scale = FIGURE_RENDER_DPI / PDFTOHTML_DPI;
  const { box } = target;
  const x = Math.max(0, Math.round(box.x1 * scale));
  const y = Math.max(0, Math.round(box.y1 * scale));
  let width = Math.max(1, Math.round((box.x2 - box.x1) * scale));
  let height = Math.max(1, Math.round((box.y2 - box.y1) * scale));
  // 越界的框会让 pdftoppm 直接报错，先按页面尺寸夹一下
  if (target.pageWidthPx > 0) width = Math.min(width, Math.round(target.pageWidthPx * scale) - x);
  if (target.pageHeightPx > 0) height = Math.min(height, Math.round(target.pageHeightPx * scale) - y);
  if (width <= 0 || height <= 0) return null;

  const base = join(tempDir, `crop-${target.page}-${seq}`);
  try {
    await run(
      'pdftoppm',
      [
        '-r', String(FIGURE_RENDER_DPI),
        '-f', String(target.page),
        '-l', String(target.page),
        '-x', String(x),
        '-y', String(y),
        '-W', String(width),
        '-H', String(height),
        '-png',
        '-singlefile',
        absPath,
        base,
      ],
      { timeout: POPPLER_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('镜像内未找到 pdftoppm 命令（请确认镜像已安装 poppler-utils）');
    }
    log.warn('pdftoppm crop failed', { absPath, page: target.page, err: String(err) });
    return null;
  }

  const data = await readFile(`${base}.png`).catch(() => null);
  if (!data) return null;
  const dim = dimensionsOf(data);
  return dim ? { data, width: dim.width, height: dim.height } : null;
}

/** PDF：pdftohtml 取页面放置框 → 合并切片 → pdftoppm 重渲裁切，产出与读者所见一致的整图。 */
async function extractPdfImages(absPath: string, hasTextLayer: boolean): Promise<{
  images: DocImage[];
  warnings: string[];
}> {
  const tempDir = await mkdtemp(join(tmpdir(), 'llmwiki-img-'));
  try {
    // pdftohtml 会把内嵌图导出到「输入文件所在目录」（实测：`-stdout` 只改 XML 的去向，
    // 图片照样落盘，文件名 <输入名>-<页>_<序号>.<ext>）。直接喂原始路径会把几十张图灌进
    // JuiceFS 的 raw 目录，所以先软链到临时目录再解析，产物随临时目录一起清掉。
    const srcLink = join(tempDir, 'src.pdf');
    let xml: string | null = null;
    try {
      await symlink(absPath, srcLink);
      const result = await run(
        'pdftohtml',
        ['-xml', '-stdout', '-noframes', '-f', '1', '-l', String(MAX_PDF_IMAGE_PAGES), srcLink],
        { timeout: POPPLER_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      );
      xml = result.stdout;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('镜像内未找到 pdftohtml 命令（请确认镜像已安装 poppler-utils）');
      }
      // PDF 结构异常时抽不到图不该让整个 ingest 失败：图只是增强，正文才是主体
      log.warn('pdftohtml failed; skipping images', { absPath, err: String(err) });
    }
    if (xml === null) return { images: [], warnings: ['PDF 解析失败，已跳过图片抽取'] };

    // 先合并切片、再按裁切后的像素尺寸预筛：不合格的框根本不进重渲环节（一张要 3s）
    const targets: { page: number; box: ImageBox; pageWidthPx: number; pageHeightPx: number }[] = [];
    let prefiltered = 0;
    for (const page of parsePdfImageBoxes(xml)) {
      for (const box of mergeImageBoxes(page.boxes)) {
        const size = renderedSize(box);
        if (!dimensionAccepted(size.width, size.height)) {
          prefiltered += 1;
          continue;
        }
        targets.push({ page: page.page, box, pageWidthPx: page.widthPx, pageHeightPx: page.heightPx });
      }
    }
    // 阅读顺序：页码升序，同页大图在前
    targets.sort((a, b) => {
      if (a.page !== b.page) return a.page - b.page;
      const areaA = (a.box.x2 - a.box.x1) * (a.box.y2 - a.box.y1);
      const areaB = (b.box.x2 - b.box.x1) * (b.box.y2 - b.box.y1);
      return areaB - areaA;
    });

    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    let totalBytes = 0;
    let renders = 0;
    for (const target of targets) {
      if (candidates.length >= MAX_IMAGES || totalBytes > MAX_TOTAL_BYTES) break;
      if (renders >= MAX_RENDERS) {
        log.warn('pdf render budget reached', { absPath, targets: targets.length, renders });
        break;
      }
      renders += 1;
      const shot = await renderBox(absPath, tempDir, target, renders);
      if (!shot) continue;
      const hash = createHash('sha256').update(shot.data).digest('hex');
      if (seen.has(hash)) continue; // 同一张图在目录/正文各出现一次时，后面的重渲白做，先挡住
      seen.add(hash);
      totalBytes += shot.data.byteLength;
      candidates.push({
        page: target.page,
        width: shot.width,
        height: shot.height,
        bytes: shot.data.byteLength,
        data: shot.data,
        ext: '.png',
      });
    }
    log.info('pdf figures rendered', {
      absPath,
      boxes: targets.length,
      prefiltered,
      renders,
      candidates: candidates.length,
    });

    return selectImages(candidates, hasTextLayer, prefiltered);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Office：ZIP 里的 media 文件，按 rels 找到「被哪张幻灯片引用」以还原页码。 */
async function extractOfficeImages(absPath: string, docType: DocType): Promise<{
  images: DocImage[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const buf = await readFile(absPath);
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buf));
  } catch (err) {
    log.warn('unzip failed; skipping images', { absPath, err: String(err) });
    return { images: [], warnings: ['文档无法解压，已跳过图片抽取'] };
  }

  // page → 该页引用的图片路径（pptx 按放映顺序，docx 没有页概念统一记 0）
  const refs = docType === 'pptx' ? slideMediaFiles(files) : docxMediaFiles(files);

  const candidates: Candidate[] = [];
  let unsupported = 0;
  for (const [page, targets] of refs) {
    for (const target of targets) {
      const data = files[target];
      if (!data) continue;
      const ext = posix.extname(target).toLowerCase();
      if (!RASTER_EXTENSIONS.has(ext)) {
        unsupported += 1;
        continue;
      }
      if (data.byteLength > MAX_IMAGE_BYTES) continue;
      const dim = dimensionsOf(Buffer.from(data));
      if (!dim) continue;
      candidates.push({
        page,
        width: dim.width,
        height: dim.height,
        bytes: data.byteLength,
        data: Buffer.from(data),
        ext: ext === '.jpeg' ? '.jpg' : ext,
      });
    }
  }
  if (unsupported > 0) {
    warnings.push(`跳过 ${unsupported} 个非位图媒体文件（emf/wmf 等矢量格式浏览器无法直接显示）`);
  }
  const selected = selectImages(candidates, false);
  return { images: selected.images, warnings: [...warnings, ...selected.warnings] };
}

/**
 * 网页文章（docType=md）：插图不在文件内部，而是导入时抓下来的旁挂目录
 * `<正文去掉扩展名>.assets/`（见 articleAssets.ts）。没有页码，所以清单里的 near
 * （该图紧邻的前一段原文）是 LLM 判断用途与归属的唯一依据，一路带到候选清单里。
 */
async function extractArticleImages(absPath: string): Promise<{
  images: DocImage[];
  warnings: string[];
}> {
  const dir = articleAssetsDir(absPath);
  const raw = await readFile(join(dir, ARTICLE_ASSETS_MANIFEST), 'utf8').catch(() => null);
  // 上传的 .md 没有旁挂目录，URL 导入的网页文章也可能一张图都没抓到：都属正常
  if (!raw) return { images: [], warnings: [] };

  let refs: ArticleImageRef[];
  try {
    refs = parseArticleImageManifest(JSON.parse(raw));
  } catch (err) {
    log.warn('article image manifest is not valid json; skipping images', { dir, err: String(err) });
    return { images: [], warnings: ['插图清单无法解析，已跳过本文的插图'] };
  }

  const candidates: Candidate[] = [];
  let unreadable = 0;
  for (const ref of refs) {
    const data = await readFile(join(dir, ref.file)).catch(() => null);
    if (!data || data.byteLength > MAX_IMAGE_BYTES) {
      unreadable += 1;
      continue;
    }
    const dim = dimensionsOf(data);
    if (!dim) {
      unreadable += 1;
      continue;
    }
    candidates.push({
      // 网页没有页码，统一记 0；定位交给 hint
      page: 0,
      width: dim.width,
      height: dim.height,
      bytes: data.byteLength,
      data,
      ext: posix.extname(ref.file).toLowerCase(),
      hint: ref.near,
    });
  }

  const selected = selectImages(candidates, true);
  if (unreadable > 0) {
    selected.warnings.unshift(`跳过 ${unreadable} 张读不出来的插图（文件缺失或格式不受支持）`);
  }
  return selected;
}

/** docx：只认正文 rels 引用的图，页眉/页脚里的 logo 因此不会被当成插图。 */
function docxMediaFiles(files: Record<string, Uint8Array>): Map<number, string[]> {
  const rels = files['word/_rels/document.xml.rels'];
  const targets = new Set<string>();
  if (rels) {
    const xml = new TextDecoder().decode(rels);
    const re = /<Relationship\b[^>]*\/?>/g;
    let matched: RegExpExecArray | null;
    while ((matched = re.exec(xml)) !== null) {
      const target = /\bTarget="([^"]+)"/.exec(matched[0])?.[1];
      if (target) targets.add(posix.join('word', target.replace(/^\.\//, '')));
    }
  }
  return new Map([[0, [...targets]]]);
}

/**
 * 落地前校验正文里的图片引用：只保留确实抽取过的图。
 *
 * LLM 有时会改写路径、或凭「原文第 N 页提到一张图」编造一张并不存在的图，
 * 直接写进页面会留下永久裂图（图片不在 assets 里，前端只会显示破图图标）。
 * 外链图片（http/https 等）交给原本的 Markdown 处理，不在这里管。
 */
export function sanitizeImageRefs(
  content: string,
  allowedRefs: Set<string>,
): { body: string; dropped: number } {
  let dropped = 0;
  const body = content.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (all, _alt: string, ref: string) => {
    if (!ref.startsWith(`${ASSET_DIR}/`) || allowedRefs.has(ref)) return all;
    dropped += 1;
    return '';
  });
  return { body, dropped };
}

export async function extractImages(
  absPath: string,
  docType: DocType,
  hasTextLayer: boolean,
): Promise<{ images: DocImage[]; warnings: string[] }> {
  switch (docType) {
    case 'pdf':
      return extractPdfImages(absPath, hasTextLayer);
    case 'pptx':
    case 'docx':
      return extractOfficeImages(absPath, docType);
    case 'md':
      return extractArticleImages(absPath);
    // 图片型来源本身就是一张图（已在 OCR 里处理过），没有「内嵌插图」可抽；
    // 其余纯文本与不支持的格式同样没有。
    default:
      return { images: [], warnings: [] };
  }
}