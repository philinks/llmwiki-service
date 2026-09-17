import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { createLogger } from '../logger';

/**
 * 原始文档抽取（设计文档 §2.2「多格式文档解析」）。
 * Phase 1 支持 md/txt/org（纯文本）与 pdf（pdf-parse）；docx/xlsx 等 Office 格式留待 Phase 2。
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

export function detectDocType(filePath: string): string {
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
    case '.xlsx':
      return 'xlsx';
    default:
      return 'other';
  }
}

export async function extractText(
  absPath: string,
): Promise<{ text: string; docType: string; warnings: string[] }> {
  const warnings: string[] = [];
  const docType = detectDocType(absPath);
  let text: string;

  switch (docType) {
    case 'md':
    case 'txt':
    case 'org':
      text = await readFile(absPath, 'utf8');
      break;

    case 'pdf': {
      // pdf-parse 是 CJS 包且没有类型声明（npm 上也无 @types/pdf-parse）：
      // 用「变量形式的 specifier」做动态 import，让 TS 不静态解析该模块（否则报 TS7016），
      // 运行时仍是标准的 import()，CJS 互操作按 default ?? module 兜底。
      const specifier = 'pdf-parse';
      const mod = (await import(specifier)) as { default?: unknown };
      const parse = (typeof mod.default === 'function' ? mod.default : mod) as (
        buf: Buffer,
      ) => Promise<{ text?: unknown }>;
      const buf = await readFile(absPath);
      const result = await parse(buf);
      text = typeof result?.text === 'string' ? result.text : '';
      if (!text.trim()) {
        warnings.push('PDF 未抽取到文本（可能是扫描件/图片型 PDF），Phase 2 再接 OCR');
      }
      break;
    }

    case 'docx':
    case 'xlsx':
      throw new Error(`${docType} 解析属 Phase 2 支持（当前支持 md/txt/org/pdf）`);

    default:
      throw new Error(`不支持的文档类型（${extname(absPath) || '无扩展名'}），当前支持 md/txt/org/pdf`);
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

  return { text, docType, warnings };
}