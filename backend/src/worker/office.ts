import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { createLogger } from '../logger';

/**
 * Office 文档抽取：docx 与 pptx。
 *
 * 两者本质都是 ZIP + XML，因此不需要引入 Python 运行时：
 *   - docx 交给 mammoth（保留标题层级、列表、表格）
 *   - pptx 自己解 ZIP 抽文本：幻灯片文本是「要点」而非长文档，
 *     手写抽取既能保住分页顺序与演讲者备注，也不必依赖生态里不成熟的解析库
 */

const log = createLogger({ mod: 'worker', sub: 'office' });

export class OfficeParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfficeParseError';
  }
}

/** 解 XML 实体：抽取结果是给 LLM 读的，留着 &amp;#x4E2D; 之类会变成噪声。 */
function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // &amp; 必须最后解，否则 "&amp;lt;" 会被错解成 "<"
    .replace(/&amp;/g, '&');
}

/** 从一段 XML 里按顺序取出所有 <a:t> 文本（幻灯片里的文字都装在这个标签里）。 */
function textRunsOf(xml: string): string[] {
  const runs: string[] = [];
  // \b 用于排除 <a:tbl>（表格）等同前缀标签；<a:t> 也可能带属性
  const re = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
  let matched: RegExpExecArray | null;
  while ((matched = re.exec(xml)) !== null) {
    runs.push(decodeEntities(matched[1] ?? ''));
  }
  return runs;
}

/**
 * 把一张幻灯片切成若干段：`<a:p>` 是段落，段内多个 `<a:t>` 是同一行的文字片段。
 * 空段落对应版式里的占位符，跳过即可。
 */
function paragraphsOf(xml: string): string[] {
  const paragraphs: string[] = [];
  const re = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let matched: RegExpExecArray | null;
  while ((matched = re.exec(xml)) !== null) {
    const text = textRunsOf(matched[1] ?? '').join('').trim();
    if (text) paragraphs.push(text);
  }
  return paragraphs;
}

/**
 * 按演示文稿的真实顺序取幻灯片文件名。
 *
 * 幻灯片文件名（slideN.xml）的编号并不保证等于放映顺序 —— 顺序由 presentation.xml
 * 的 <p:sldIdLst> 引用 + 对应 rels 决定，拖动过页序的 pptx 就会不一致，
 * 所以这里按 rels 映射取序，而不是直接数字排序。
 */
function slideOrder(files: Record<string, Uint8Array>): string[] {
  const presentation = files['ppt/presentation.xml'];
  const rels = files['ppt/_rels/presentation.xml.rels'];
  if (!presentation || !rels) return [];

  // 属性顺序在 XML 里不固定，因此逐个属性抓取，而不是写成一个固定顺序的大正则
  const relMap = new Map<string, string>();
  const tagRe = /<Relationship\b[^>]*\/?>/g;
  let matched: RegExpExecArray | null;
  while ((matched = tagRe.exec(strFromU8(rels))) !== null) {
    const id = /\bId="([^"]+)"/.exec(matched[0])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(matched[0])?.[1];
    if (id && target) relMap.set(id, target);
  }

  const order: string[] = [];
  const idRe = /<p:sldId\b[^>]*\/?>/g;
  while ((matched = idRe.exec(strFromU8(presentation))) !== null) {
    const relId = /\br:id="([^"]+)"/.exec(matched[0])?.[1];
    const target = relId ? relMap.get(relId) : undefined;
    if (!target) continue;
    // Target 多为相对 ppt/ 的路径（slides/slide1.xml），少数带 / 或 ../
    const normalized = target.startsWith('/')
      ? target.slice(1)
      : `ppt/${target.replace(/^\.\//, '')}`.replace(/ppt\/\.\.\//g, '');
    if (files[normalized]) order.push(normalized);
  }
  return order;
}

/**
 * 每张幻灯片引用了哪些 media 文件（key 为放映页序，与 extractPptx 的页码一致）。
 *
 * 只读 `ppt/slides/_rels/*.rels`，因此版式/母版里的背景图（在 slideLayout/slideMaster 的
 * rels 里）不会被算成插图 —— 那是全篇共用的模板，不是某一页的内容。
 */
export function slideMediaFiles(files: Record<string, Uint8Array>): Map<number, string[]> {
  const result = new Map<number, string[]>();
  for (const [index, slide] of slideOrder(files).entries()) {
    const targets: string[] = [];
    const rels = files[slide.replace(/^ppt\/slides\//, 'ppt/slides/_rels/') + '.rels'];
    if (rels) {
      const re = /<Relationship\b[^>]*\/?>/g;
      const xml = strFromU8(rels);
      let matched: RegExpExecArray | null;
      while ((matched = re.exec(xml)) !== null) {
        const target = /\bTarget="([^"]+)"/.exec(matched[0])?.[1];
        if (target) targets.push(posix.normalize(posix.join('ppt/slides', target)));
      }
    }
    result.set(index + 1, targets);
  }
  return result;
}

/** pptx：按页输出「标题 + 要点 + 演讲者备注」，页码用于编译时标注来源页。 */
export async function extractPptx(absPath: string): Promise<string> {
  const buf = await readFile(absPath);
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buf));
  } catch (err) {
    throw new OfficeParseError(
      `pptx 解压失败（文件可能损坏或不是真正的 pptx）：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let slides = slideOrder(files);
  if (slides.length === 0) {
    // 异常 pptx（缺 presentation.xml 或 rels）退回按文件名数字排序，聊胜于无
    slides = Object.keys(files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
  }
  if (slides.length === 0) {
    throw new OfficeParseError('pptx 未找到任何幻灯片（ppt/slides/slideN.xml）');
  }

  const sections: string[] = [];
  for (const [index, name] of slides.entries()) {
    const pageNo = index + 1;
    const paragraphs = paragraphsOf(strFromU8(files[name] as Uint8Array));
    // 备注页与对应幻灯片同名编号（notesSlide1.xml 属于第 1 张）
    const notesName = `ppt/notesSlides/notesSlide${Number(name.replace(/\D/g, ''))}.xml`;
    const notesFile = files[notesName];
    const notes = notesFile ? paragraphsOf(strFromU8(notesFile)) : [];

    const body = paragraphs.map((line) => `- ${line}`).join('\n');
    const parts = [`## 第 ${pageNo} 页`, body || '- （本页无文本）'];
    if (notes.length > 0) parts.push(`> 演讲者备注：${notes.join(' ')}`);
    sections.push(parts.join('\n\n'));
  }

  log.info('pptx extracted', { absPath, slides: slides.length });
  return sections.join('\n\n');
}

/**
 * docx 交给 mammoth 转 Markdown：标题层级、列表、表格都能保留下来。
 * mammoth 是 CJS 包，用变量形式的 specifier 动态 import 以避开 ESM/CJS 类型歧义。
 */
export async function extractDocx(absPath: string): Promise<{ text: string; warnings: string[] }> {
  const specifier = 'mammoth';
  const mod = (await import(specifier)) as { default?: unknown };
  const mammoth = (mod.default ?? mod) as {
    convertToMarkdown: (
      input: { buffer: Buffer },
    ) => Promise<{ value: string; messages: { message: string }[] }>;
  };

  const buf = await readFile(absPath);
  try {
    const result = await mammoth.convertToMarkdown({ buffer: buf });
    // mammoth 的 messages 是「不认识某个样式」之类的提示，读出来记日志便于排查丢内容
    const warnings = result.messages.map((m) => `docx: ${m.message}`);
    return { text: result.value ?? '', warnings };
  } catch (err) {
    throw new OfficeParseError(
      `docx 解析失败（文件可能损坏或不是真正的 docx）：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}