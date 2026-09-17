/**
 * parseFileBlocks —— LLM「多文件流式序列化协议」的防御性解析（设计文档 §4.2）。
 *
 * LLM 被要求按如下格式一次输出多页 Markdown：
 *
 *   ---BEGIN FILE: concepts/xxx.md---
 *   <markdown 正文>
 *   ---END FILE---
 *
 * 参考项目 ingest.ts（约 3000 行）里最痛的教训全部集中在这个函数：该输出本质上是
 * 一个「流式序列化协议」，任何一处边界没防住都会造成整页静默丢失或内容被截断错乱，
 * 所以下面每一处边界都显式处理并留下原因说明。不依赖任何外部库。
 */

export interface ParsedBlock {
  path: string;
  content: string;
  warnings: string[];
}

export interface ParseResult {
  blocks: ParsedBlock[];
  warnings: string[];
  truncated: boolean;
}

/**
 * 分隔符必须「整行」匹配（^...$）：正文里偶尔会提到格式本身（如 "用 ---END FILE--- 收尾"），
 * 若用非锚定的 indexOf/惰性匹配就会误切。前后允许空白，容忍 `---` 两侧的空格写法。
 */
const BEGIN_RE = /^-{3,}\s*BEGIN FILE\s*:\s*(.+?)\s*-{3,}\s*$/i;
const END_RE = /^-{3,}\s*END FILE\s*-{3,}\s*$/i;
/** 代码围栏：最多 3 个前导空格（缩进 4 空格在 Markdown 里已是代码块，不再是围栏）。 */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface OpenBlock {
  /** 已校验/规范化后的写入路径；校验不通过时为空串（该块整体跳过）。 */
  path: string;
  /** LLM 原始输出的路径，用于 warning 与日志。 */
  rawPath: string;
  lines: string[];
  warnings: string[];
  valid: boolean;
  startLine: number;
}

/**
 * 路径安全（安全边界）：LLM 输出的 path 会直接变成 wikiRoot 下的写盘路径，
 * 绝对路径或含 `..` 的路径可以写到 PV 之外（如 /etc、其他项目目录），必须拒绝。
 */
function normalizeBlockPath(rawPath: string): string | null {
  let p = rawPath.trim();
  // LLM 常给路径裹上反引号/引号（`concepts/a.md`、"concepts/a.md"）
  p = p.replace(/^[`'"\s]+/, '').replace(/[`'"\s]+$/, '');
  // 反斜杠归一为正斜杠，否则会被当成文件名的一部分（在 Linux 上写出名为 "a\b.md" 的怪文件）
  p = p.replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2); // 去掉开头的 ./
  if (!p || p.includes('\0')) return null;
  if (p.startsWith('/')) return null; // 绝对路径
  if (/^[a-zA-Z]:\//.test(p)) return null; // Windows 盘符绝对路径
  const segments = p.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) return null;
  if (segments.some((s) => s === '..')) return null; // 目录穿越
  return segments.join('/');
}

export function parseFileBlocks(raw: string): ParseResult {
  // a. CRLF：不同网关/代理与模型经常吐 \r\n；若不先归一，「行锚定」的 ^...$ 正则
  //    会因为行尾多出的 \r 而全部匹配失败 —— 结果是解析出 0 个块、整页显示为空白。
  const text = raw.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');

  const warnings: string[] = [];
  const blocks: ParsedBlock[] = [];
  /** path → blocks 下标，用于重复路径覆盖。 */
  const indexByPath = new Map<string, number>();
  let truncated = false;

  let current: OpenBlock | null = null;
  // b. 围栏状态：char 区分 ``` 与 ~~~（前者不能闭合后者），len 记录开启长度
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const startBlock = (rawPath: string, lineNo: number): OpenBlock => {
    const normalized = normalizeBlockPath(rawPath);
    if (!normalized) {
      warnings.push(
        `第 ${lineNo} 行：文件块路径不安全，已跳过该块：${JSON.stringify(rawPath)}（拒绝绝对路径与包含 ".." 的路径）`,
      );
      return { path: '', rawPath, lines: [], warnings: [], valid: false, startLine: lineNo };
    }
    return { path: normalized, rawPath, lines: [], warnings: [], valid: true, startLine: lineNo };
  };

  const finishBlock = (): void => {
    const block = current;
    current = null;
    if (!block || !block.valid) return;

    const content = block.lines.join('\n').trim();
    const existing = indexByPath.get(block.path);
    if (existing !== undefined) {
      // g. 重复路径：LLM 会把同一页写两遍（第二遍通常是修订/补充）。
      //    保留最后一份（更可能是修订版）并 warning，避免同一 path 出现两条记录或互相覆盖无提示。
      warnings.push(`文件块路径重复：${block.path}，保留后出现的一份（前者被覆盖，请人工复核）`);
      const prev = blocks[existing];
      if (prev) {
        prev.content = content;
        prev.warnings.push(...block.warnings);
      }
      return;
    }

    indexByPath.set(block.path, blocks.length);
    blocks.push({ path: block.path, content, warnings: [...block.warnings] });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const lineNo = i + 1;

    if (fenceChar !== null) {
      // b-2. 处于围栏内：内容与围栏行一律按正文保留，绝不参与分隔符判定。
      //      否则 LLM 在正文里示范自己的 ingest 格式（代码块里写 ---END FILE---）
      //      会把整页错误截断，后半部分丢失或变成一个畸形页。
      if (current?.valid) current.lines.push(line);
      const fm = FENCE_RE.exec(line);
      if (fm) {
        const marker = fm[1] ?? '';
        const rest = (fm[2] ?? '').trim();
        // 闭合围栏：字符必须相同、长度不短于开启围栏、其后不能再有内容
        if (marker[0] === fenceChar && marker.length >= fenceLen && rest === '') {
          fenceChar = null;
          fenceLen = 0;
        }
      }
      continue;
    }

    const fm = FENCE_RE.exec(line);
    if (fm) {
      const marker = fm[1] ?? '';
      fenceChar = marker[0] ?? null;
      fenceLen = marker.length;
      // 围栏行本身要保留在内容里（否则落盘的 Markdown 代码块会残缺）
      if (current?.valid) current.lines.push(line);
      continue;
    }

    // 只有「围栏外」的行才可能是真正的分隔符
    const trimmed = line.trim();
    const begin = BEGIN_RE.exec(trimmed);
    if (begin) {
      const rawPath = (begin[1] ?? '').trim();
      if (current) {
        // d. 缺少 END 又遇到新 BEGIN：LLM 偶发漏掉收尾标记。
        //    自动收尾前一块，否则两块内容会被粘成一页（语义彻底错乱）。
        const prevRaw = current.rawPath;
        finishBlock();
        warnings.push(
          `第 ${lineNo} 行遇到新的 BEGIN FILE（${rawPath}），但上一块 "${prevRaw}" 缺少 ---END FILE---，已自动收尾`,
        );
      }
      current = startBlock(rawPath, lineNo);
      continue;
    }

    if (END_RE.test(trimmed)) {
      // e. 孤立的 END（没有对应 BEGIN）：忽略并 warning。
      //    若把它当成「任何块的结束」，会连带把后续正文一起丢掉。
      if (!current) {
        warnings.push(`第 ${lineNo} 行出现孤立的 ---END FILE---，已忽略`);
      } else {
        finishBlock();
      }
      continue;
    }

    // 块内正文（块外的说明文字直接忽略：LLM 常在块外写「以下是生成的页面…」）
    if (current?.valid) current.lines.push(line);
  }

  if (current) {
    // c. 流截断：max_tokens 用尽 / 连接中断时最后一块收不到 ---END FILE---。
    //    必须保留已收到的部分内容（truncated=true + warning），
    //    否则这一页会被静默丢弃 —— 这是参考项目里最隐蔽的「页面凭空消失」来源。
    const open: OpenBlock = current;
    if (open.valid) {
      open.warnings.push('文件块未收到 ---END FILE---（疑似 LLM 输出被截断），已保留已收到的部分内容');
      warnings.push(
        `输出流在文件块 "${open.rawPath}" 中途结束（未收到 ---END FILE---）：已保留部分内容，建议重试或调大 LLM_MAX_TOKENS`,
      );
    }
    truncated = true;
    finishBlock();
  }

  return { blocks, warnings, truncated };
}