import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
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
 *   - PDF → pdfimages（poppler 自带，与 OCR 共用一个依赖）
 *   - pptx/docx → ZIP 里的 media 目录（与 OCR 无关，纯解压）
 *
 * 「有价值」只能靠启发式判断，因为集群里只有文本推理服务、没有视觉模型 —— LLM 看不见图，
 * 无法理解图片内容。因此这里只做「内容图 vs 装饰图」的区分（尺寸/长宽比/去重/跨页重复），
 * 图片语义与归属由图注阶段按页码 + 该页文字推断（见 prompts.ts）。
 */

const log = createLogger({ mod: 'worker', sub: 'images' });

const run = promisify(execFile);

/** pdfimages 限时：整份文档的图片一次性导出，几十页实测几秒。 */
const PDFIMAGES_TIMEOUT_MS = 180_000;

/**
 * 只从 PDF 前 N 页抽图。pdfimages 会先把所有图写到磁盘再筛，几百页的全彩扫描件
 * 能写满 worker 的 /tmp（emptyDir 2Gi）；而最终落库的图还有 20 张上限，
 * 后面的页本来就留不下来，所以直接从源头限制范围。
 */
const MAX_PDF_IMAGE_PAGES = 100;

/** 短边下限：低于此值的多半是图标、项目符号、二维码。 */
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
 * 蒙版（PDF 的 smask）不在这里判：抽取阶段用 `pdfimages -list` 的 type 列直接剔除。
 * 早前按「同尺寸体积远小于最大图」猜蒙版，实测把扫描件里 27 张低复杂度的真图误删了。
 *
 * preDroppedByDimension：抽取阶段已按清单尺寸预筛掉的张数，仅用于把 warning 的总数报准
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

/** `pdfimages -list` 里一行内嵌图的元信息。 */
interface PdfImageMeta {
  width: number;
  height: number;
  /** 是否为蒙版：清单的 type 列，只有真正的位图标 `image`，透明通道蒙版标 `smask`。 */
  smask: boolean;
}

/**
 * 读 `pdfimages -list` 的清单，返回 `"<页>-<序号>"` → 元信息。
 *
 * 两个用处：
 *  - type 列直接标出 `smask`，比按体积猜蒙版精确（实测白皮书 63 张 `image` + 3 张 `smask`，
 *    而扫描件 450 张全是 `image` —— 蒙版规则在那里只会误删真图）；
 *  - width/height 列让尺寸过滤发生在「读文件」之前，几百张图不必逐个读进内存。
 *
 * 清单拿不到（命令失败）时返回空 Map，调用方退化为没有任何前置过滤。
 */
async function listPdfImages(absPath: string): Promise<Map<string, PdfImageMeta>> {
  const meta = new Map<string, PdfImageMeta>();
  let stdout: string;
  try {
    const res = await run(
      'pdfimages',
      ['-list', '-f', '1', '-l', String(MAX_PDF_IMAGE_PAGES), absPath],
      { timeout: PDFIMAGES_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    );
    stdout = res.stdout;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('镜像内未找到 pdfimages 命令（请确认镜像已安装 poppler-utils）');
    }
    log.warn('pdfimages -list failed; skipping pre-filter', { absPath, err: String(err) });
    return meta;
  }

  for (const line of stdout.split('\n')) {
    // 列：page num type width height color comp bpc enc interp object ID x-ppi y-ppi size ratio
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const page = Number.parseInt(cols[0] as string, 10);
    const num = Number.parseInt(cols[1] as string, 10);
    const width = Number.parseInt(cols[3] as string, 10);
    const height = Number.parseInt(cols[4] as string, 10);
    // 表头与分隔线在这里被三者一起挡掉
    if (!Number.isFinite(page) || !Number.isFinite(num) || !Number.isFinite(width) || !Number.isFinite(height)) {
      continue;
    }
    meta.set(`${page}-${num}`, { width, height, smask: cols[2] !== 'image' });
  }
  return meta;
}

/** PDF：pdfimages 把每张内嵌图导出成独立 PNG，文件名形如 img-<页>-<序号>.png。 */
async function extractPdfImages(absPath: string, hasTextLayer: boolean): Promise<{
  images: DocImage[];
  warnings: string[];
}> {
  const tempDir = await mkdtemp(join(tmpdir(), 'llmwiki-img-'));
  try {
    const listing = await listPdfImages(absPath);

    await run(
      'pdfimages',
      ['-png', '-p', '-f', '1', '-l', String(MAX_PDF_IMAGE_PAGES), absPath, join(tempDir, 'img')],
      { timeout: PDFIMAGES_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    ).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('镜像内未找到 pdfimages 命令（请确认镜像已安装 poppler-utils）');
      }
      // PDF 结构异常时抽不到图不该让整个 ingest 失败：图只是增强，正文才是主体
      log.warn('pdfimages failed; skipping images', { absPath, err: String(err) });
      return null;
    });

    const names = (await readdir(tempDir)).filter((name) => /^img-\d+-\d+\.png$/.test(name));
    // 文件名里的页码与序号都是定宽补零的，但仍按数值排序以免补零位数变化时错序
    names.sort((a, b) => {
      const ma = /^img-(\d+)-(\d+)\.png$/.exec(a);
      const mb = /^img-(\d+)-(\d+)\.png$/.exec(b);
      if (!ma || !mb) return 0;
      const pa = Number.parseInt(ma[1] as string, 10);
      const pb = Number.parseInt(mb[1] as string, 10);
      return pa === pb ? Number.parseInt(ma[2] as string, 10) - Number.parseInt(mb[2] as string, 10) : pa - pb;
    });

    const candidates: Candidate[] = [];
    let masks = 0;
    let prefiltered = 0;
    for (const name of names) {
      const matched = /^img-(\d+)-(\d+)\.png$/.exec(name);
      if (!matched) continue;
      const page = Number.parseInt(matched[1] as string, 10);
      const num = Number.parseInt(matched[2] as string, 10);
      // 文件名是补零的（img-009-000.png），清单里的数字没有补零，所以两边都转成数值再拼 key
      const meta = listing.get(`${page}-${num}`);

      // 蒙版是透明通道的灰度副本，不是内容图；清单的 type 列直接标出，不必猜
      if (meta?.smask) {
        masks += 1;
        continue;
      }
      // 清单里的尺寸先过一遍：尺寸不过关的图（图标、分隔条）没必要读进内存
      if (meta && !dimensionAccepted(meta.width, meta.height)) {
        prefiltered += 1;
        continue;
      }

      const filePath = join(tempDir, name);
      // 再看磁盘体积，超限的直接跳过，避免把几十 MB 的大图读进内存
      const info = await stat(filePath).catch(() => null);
      if (!info || info.size > MAX_IMAGE_BYTES) continue;
      const data = await readFile(filePath);
      const dim = dimensionsOf(data);
      if (!dim) continue;
      candidates.push({
        page,
        width: dim.width,
        height: dim.height,
        bytes: data.byteLength,
        data,
        ext: '.png',
      });
    }
    log.info('pdf images exported', {
      absPath,
      exported: names.length,
      masks,
      prefiltered,
      candidates: candidates.length,
    });

    const selected = selectImages(candidates, hasTextLayer, prefiltered);
    if (masks > 0) {
      selected.warnings.unshift(`跳过 ${masks} 张透明通道蒙版（pdfimages 标记为 smask，不是内容图）`);
    }
    return selected;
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