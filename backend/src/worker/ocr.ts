import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../logger';

/**
 * 扫描件/照片的 OCR 兜底（设计文档 §2.2「多格式文档解析」的 Phase 2 补充）。
 *
 * 走容器内的 tesseract 5（chi_sim+eng）：
 *   - 图片型 PDF 先用 poppler 的 pdftoppm 逐页转 PNG，再逐页识别
 *   - 照片/截图本身就是图片，直接识别
 *
 * 之所以选本地 tesseract 而不是多模态模型：集群里只有文本推理服务（无视觉模型），
 * 而本地 OCR 零外部依赖、数据不出集群、不占 GPU；代价是拍照类的透视/光照会让中文
 * 掉字，多栏排版会串行 —— 这类文档仍建议上传文本版。
 */

const log = createLogger({ mod: 'worker', sub: 'ocr' });

const run = promisify(execFile);

/** 单次识别限时：正常一页 1~3s，超过说明这一页异常大，直接判失败而不是把 worker 挂住。 */
const TESSERACT_TIMEOUT_MS = 120_000;
/** 单次转图限时：pdftoppm 按批渲染，正常几秒。 */
const PDFTOPPM_TIMEOUT_MS = 180_000;

/**
 * OCR 页数上限。扫描件一页约 1~3s，不设上限时一个几百页的扫描 PDF 会占住 worker 很久，
 * 而且抽出的文本最终也会被 MAX_TEXT_CHARS 截断，前面的等待等于白费。
 */
export const MAX_OCR_PAGES = 60;
/** 渲染分辨率：200dpi 是 tesseract 的推荐区间，再高只是变慢。 */
const RENDER_DPI = 200;
/** 每批渲染页数：限制 /tmp 里的临时图片数量（图片只在批内短暂存在，识别完即删）。 */
const RENDER_BATCH = 8;

/** 识别语言：中文为主、英文/数字混排（技术文档里的术语与代码几乎都是英文）。 */
const OCR_LANGS = 'chi_sim+eng';

/**
 * stdout 缓冲上限。tesseract 逐页输出文本，正常一页远小于 1MB；
 * 设上限是为了让 execFile 遇到异常输出时直接报错，而不是把内存吃满。
 */
const OCR_MAX_BUFFER = 8 * 1024 * 1024;

export class OcrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OcrError';
  }
}

/** 识别一张图片，返回原始文本。 */
async function ocrImageFile(imagePath: string): Promise<string> {
  try {
    const { stdout } = await run(
      'tesseract',
      [imagePath, 'stdout', '-l', OCR_LANGS, '--psm', '3'],
      { timeout: TESSERACT_TIMEOUT_MS, maxBuffer: OCR_MAX_BUFFER },
    );
    return stdout;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new OcrError('镜像内未找到 tesseract 命令，OCR 不可用（请确认镜像已安装 tesseract-ocr）');
    }
    throw new OcrError(`OCR 识别失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 收掉汉字之间的空格。
 *
 * tesseract 的 chi_sim 会把每个汉字当作独立 token 输出，于是「光模块」变成「光 模 块」——
 * 直接喂给 LLM 既浪费 token，也会让术语匹配（关键词检索、wikilink）失效。
 * 只收「左侧是汉字或数字、右侧是汉字或标点」的空格，英文单词之间与中英之间的空格保留，
 * 否则 "Optical Module" 会被粘成一团、中英混排也会失去分词。
 */
function tightenCjkSpaces(line: string): string {
  // 汉字 + 中文标点/全角符号 + ASCII 标点（左括号等）都算「右侧可紧贴」的字符
  const right = '\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef,.!?;:()"\\[\\]\\u2026\\u2014';
  return line.replace(new RegExp(`([\\u4e00-\\u9fff0-9])\\s+(?=[${right}])`, 'g'), '$1');
}

/**
 * 把 tesseract 的逐行输出整理成适合 LLM 阅读的段落。
 *
 * tesseract 中文输出没有段落概念，特点是：
 *   - 同一段被硬换行切开（中文行尾没有任何标点）
 *   - 少量噪声行（页眉页码的残留、单个标点）
 * 因此按「行尾是否为句末标点」判断是否续行；行尾没有句末标点就把下一行接上。
 */
function paragraphsFromOcr(raw: string): string {
  const lines = raw
    .split('\n')
    .map((line) => tightenCjkSpaces(line.replace(/\s+/g, ' ').trim()))
    .filter((line) => line !== '');

  const endsSentence = /[。！？；：.!?;:”"』】）)]$/;
  const paragraphs: string[] = [];
  for (const line of lines) {
    // 单个字符且不是中日韩文字，多是识别噪声（如孤立的标点、页码残留）
    if (line.length === 1 && !/[\u4e00-\u9fff]/.test(line)) continue;

    const prev = paragraphs[paragraphs.length - 1];
    if (prev !== undefined && !endsSentence.test(prev)) {
      // 中文续行直接拼接（tesseract 常在字间插空格，英文单词间的单空格保留）
      paragraphs[paragraphs.length - 1] = prev + (/[\u4e00-\u9fff]$/.test(prev) ? '' : ' ') + line;
    } else {
      paragraphs.push(line);
    }
  }
  return paragraphs.join('\n\n');
}

/** 图片文件（照片/截图）直接识别。 */
export async function ocrImage(absPath: string): Promise<string> {
  log.info('ocr image', { absPath });
  return paragraphsFromOcr(await ocrImageFile(absPath));
}

/** 用 pdfinfo 取页数；取不到时返回 0，交给调用方按「未知」处理。 */
async function pdfPageCount(absPath: string): Promise<number> {
  try {
    const { stdout } = await run('pdfinfo', [absPath], { timeout: 30_000, maxBuffer: 1024 * 1024 });
    const matched = /^Pages:\s+(\d+)/m.exec(stdout);
    return matched?.[1] ? Number.parseInt(matched[1], 10) : 0;
  } catch {
    // pdfinfo 缺失或 PDF 结构异常都不致命：按批渲染时渲染不出文件自然会停下
    return 0;
  }
}

/**
 * 图片型 PDF：按批渲染成 PNG 后逐页识别。
 *
 * 分页而不是一次性 `pdftoppm` 全部页面，是为了让 /tmp 里同时存在的图片只有一批
 * （worker 的 /tmp 是 2Gi 的 emptyDir，几百页 PNG 会把它写满）。
 */
export async function ocrPdf(
  absPath: string,
  onProgress?: (done: number, total: number) => void | Promise<void>,
): Promise<{ text: string; pages: number; truncated: boolean }> {
  const total = await pdfPageCount(absPath);
  const limit = total > 0 ? Math.min(total, MAX_OCR_PAGES) : MAX_OCR_PAGES;
  const tempDir = await mkdtemp(join(tmpdir(), 'llmwiki-ocr-'));
  log.info('ocr pdf', { absPath, total, limit });

  const sections: string[] = [];
  try {
    for (let start = 1; start <= limit; start += RENDER_BATCH) {
      const end = Math.min(start + RENDER_BATCH - 1, limit);
      // -png 输出 page-<序号>.png；序号位数随总页数变化，因此下面按文件名排序取页序
      await run(
        'pdftoppm',
        ['-png', '-r', String(RENDER_DPI), '-f', String(start), '-l', String(end), absPath, join(tempDir, 'page')],
        { timeout: PDFTOPPM_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      ).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new OcrError('镜像内未找到 pdftoppm 命令，OCR 不可用（请确认镜像已安装 poppler-utils）');
        }
        throw new OcrError(`PDF 转图失败：${err instanceof Error ? err.message : String(err)}`);
      });

      const images = (await readdir(tempDir)).filter((name) => name.endsWith('.png')).sort();
      for (const [offset, image] of images.entries()) {
        const pageNo = start + offset;
        const text = paragraphsFromOcr(await ocrImageFile(join(tempDir, image)));
        // 带上页码：编译出的 wiki 页能据此标注「来自第 N 页」，便于回查原件
        if (text) sections.push(`## 第 ${pageNo} 页\n\n${text}`);
        await rm(join(tempDir, image), { force: true });
        await onProgress?.(pageNo, limit);
      }

      // 一页都没渲染出来说明 PDF 已到头（pdfinfo 拿不到页数时靠这里收敛）
      if (images.length === 0) break;
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }

  return {
    text: sections.join('\n\n'),
    pages: sections.length,
    truncated: total > MAX_OCR_PAGES,
  };
}

