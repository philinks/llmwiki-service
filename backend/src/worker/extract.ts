import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { createLogger } from '../logger';
import { MAX_OCR_PAGES, ocrImage, ocrPdf } from './ocr';
import { extractDocx, extractPptx } from './office';

/**
 * 原始文档抽取（设计文档 §2.2「多格式文档解析」）。
 *
 * 支持：md/txt/org（纯文本）、pdf（有文本层直读，扫描件走 OCR）、docx、pptx、图片（OCR）。
 * xlsx 暂不支持 —— 表格数据直接喂给 LLM 收益低，且需要额外的行列表述约定。
 */

const log = createLogger({ mod: 'worker', sub: 'extract' });

/** 抽出的文本上限：约 200k 字符，避免直接把 LLM 上下文（token 预算）撑爆。 */
export const MAX_TEXT_CHARS = 200_000;

/**
 * 路径安全：把相对路径解析到 root 下，并校验结果仍在 root 之内。
 * raw 文件读取与 wiki 文件写入都复用它 —— LLM/DB 里的相对路径不可信，是安全边界。
 */
export function resolveWithinRoot(root: string, relPath: string): string {
  const rootAbs = resolve(root);
  const abs = resolve(rootAbs, relPath);
  const rel = relative(rootAbs, abs);
  if (rel === '') return abs; // 恰好是 root 自身
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`路径越界，拒绝访问 root 之外的路径: ${relPath}`);
  }
  return abs;
}

/** 文档类型：决定用哪条抽取链路。 */
export type DocType = 'pdf' | 'md' | 'txt' | 'org' | 'docx' | 'pptx' | 'image' | 'xlsx' | 'other';

export function detectDocType(filePath: string): DocType {
  switch (extname(filePath).toLowerCase()) {
    case '.pdf':
      return 'pdf';
    case '.md':
    case '.markdown':
      return 'md';
    case '.txt':
      return 'txt';
    case '.org':
      // org 是与 Markdown 同级的纯文本格式（设计文档 §2.2 列为可解析格式），按文本处理
      return 'org';
    case '.docx':
      return 'docx';
    case '.pptx':
      return 'pptx';
    case '.xlsx':
      return 'xlsx';
    case '.png':
    case '.jpg':
    case '.jpeg':
    case '.webp':
    case '.bmp':
    case '.tif':
    case '.tiff':
      // 照片/截图：没有文本层，直接 OCR
      return 'image';
    default:
      return 'other';
  }
}

/** 抽取失败是可解释给用户的（格式不支持、扫描件无文字、文件损坏），单独一类便于区分。 */
export class ExtractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractError';
  }
}

/** 各类型的「抽不到内容」提示：直接指向用户该怎么做，而不是笼统的「文本为空」。 */
const EMPTY_HINTS: Record<DocType, string> = {
  pdf: 'PDF 未抽取到文本，OCR 也未识别出文字（可能是纯图片无文字、加密 PDF，或扫描件分辨率过低）',
  image: '图片 OCR 未识别出文字（可能是图片过于模糊、倾斜，或本身不含文字）',
  docx: 'docx 未抽取到文本（文档可能是空文档，或内容以图片形式嵌入）',
  pptx: 'pptx 未抽取到文本（幻灯片可能只有图片，没有文本框；请重新导出为带文字的版本或提供 PDF）',
  md: '文件内容为空',
  txt: '文件内容为空',
  org: '文件内容为空',
  xlsx: 'xlsx 暂不支持',
  other: '文件内容为空',
};

/** pdf-parse 抽文本；CJS 包且无类型声明，用变量形式的 specifier 让 TS 不静态解析它（否则 TS7016）。 */
async function extractPdfText(absPath: string): Promise<string> {
  const specifier = 'pdf-parse';
  const mod = (await import(specifier)) as { default?: unknown };
  const parse = (typeof mod.default === 'function' ? mod.default : mod) as (
    buf: Buffer,
  ) => Promise<{ text?: unknown }>;
  const buf = await readFile(absPath);
  const result = await parse(buf);
  return typeof result?.text === 'string' ? result.text : '';
}

export async function extractText(
  absPath: string,
  onOcrProgress?: (done: number, total: number) => void | Promise<void>,
): Promise<{ text: string; docType: DocType; warnings: string[]; hasTextLayer: boolean }> {
  const warnings: string[] = [];
  const docType = detectDocType(absPath);
  let text: string;
  // 只有 PDF 有这个区分：有文本层说明文档的信息主要在文字里，图多为版式装饰；
  // 没文本层（扫描件/图片型）说明图就是内容本身。抽图时据此决定要不要过滤「跨页重复的图」。
  let hasTextLayer = false;

  switch (docType) {
    case 'md':
    case 'txt':
    case 'org':
      text = await readFile(absPath, 'utf8');
      break;

    case 'pdf': {
      text = await extractPdfText(absPath);
      hasTextLayer = text.trim() !== '';
      // 有文本层就用文本层（快且准）；抽不到说明是扫描件/图片型 PDF，交给 OCR 兜底。
      // 实测例：PPT 导出的图片版 PDF（字体引用 0 个、全是图片对象），pdf-parse 一个字也抽不出。
      if (!hasTextLayer) {
        warnings.push('PDF 无文本层（疑似扫描件/图片型 PDF），已改用 OCR 识别');
        log.info('pdf has no text layer, falling back to ocr', { absPath });
        const ocr = await ocrPdf(absPath, onOcrProgress);
        text = ocr.text;
        if (ocr.truncated) {
          warnings.push(`扫描件页数超过上限 ${MAX_OCR_PAGES} 页，仅识别了前 ${ocr.pages} 页`);
        }
      }
      break;
    }

    case 'image': {
      text = await ocrImage(absPath);
      break;
    }

    case 'pptx':
      text = await extractPptx(absPath);
      break;

    case 'docx': {
      const parsed = await extractDocx(absPath);
      text = parsed.text;
      warnings.push(...parsed.warnings);
      break;
    }

    case 'xlsx':
      throw new ExtractError('xlsx 暂不支持（当前支持 md/txt/org/pdf/docx/pptx 与图片 OCR）');

    default:
      throw new ExtractError(
        `不支持的文档类型（${extname(absPath) || '无扩展名'}），` +
          '当前支持 md/txt/org/pdf/docx/pptx 与图片（png/jpg/webp/tif）OCR',
      );
  }

  if (!text.trim()) {
    // 抽出空文本就到此为止：让 job 明确失败，而不是把空内容喂给 LLM 产出垃圾页面
    throw new ExtractError(EMPTY_HINTS[docType]);
  }

  if (text.length > MAX_TEXT_CHARS) {
    // 截断保护：单文档过长会让第 1 步 CoT 直接超上下文/超时，整条 ingest 失败；
    // 截断只是降级（丢失尾部内容），并显式 warning，便于人工发现。
    warnings.push(
      `文本长度 ${text.length} 超过上限 ${MAX_TEXT_CHARS}，已截断（仅保留前 ${MAX_TEXT_CHARS} 字符）`,
    );
    log.warn('extracted text truncated', { absPath, length: text.length });
    text = text.slice(0, MAX_TEXT_CHARS);
  }

  return { text, docType, warnings, hasTextLayer };
}