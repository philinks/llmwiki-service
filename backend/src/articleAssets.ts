import { basename, extname } from 'node:path';

/**
 * URL 导入文章的「旁挂插图」约定（api 抓取时写、worker ingest 时读，两边必须一致）。
 *
 * 网页文章的插图不在正文文件内部：抓取阶段就把它下载下来，放在正文文件同级的
 * `<正文去掉扩展名>.assets/` 目录里，用 index.json 记录清单。这样 worker 侧
 * 「从原始材料里抽插图」的链路与 PDF/pptx 完全一致，raw 目录仍是唯一材料来源。
 *
 *   url/mp.weixin.qq.com/某文章.md
 *   url/mp.weixin.qq.com/某文章.assets/index.json   ← [{ file, near }]
 *   url/mp.weixin.qq.com/某文章.assets/<哈希>.jpg
 */

export const ARTICLE_ASSETS_SUFFIX = '.assets';
export const ARTICLE_ASSETS_MANIFEST = 'index.json';

export interface ArticleImageRef {
  /** 目录内的文件名：内容哈希 + 扩展名（沿用 wiki 插图的命名习惯）。 */
  file: string;
  /**
   * 该图紧邻的前一段原文文字。
   * 网页文章没有页码，而 LLM 看不到图片内容，「位置」是它判断图片用途与归属的唯一依据，
   * 因此抓取时就把这段文字一并存下来，随候选清单喂给 LLM。
   */
  near?: string;
}

/** 相对或绝对路径都能用：只依赖「去掉扩展名 + 后缀」这一步字符串处理。 */
export function articleAssetsDir(rawPath: string): string {
  const ext = extname(rawPath);
  return `${ext ? rawPath.slice(0, -ext.length) : rawPath}${ARTICLE_ASSETS_SUFFIX}`;
}

/** 文件名白名单：内容哈希 + 扩展名，顺带杜绝清单里混进 `../` 之类的路径。 */
const SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 清单里单张图的 near 上限：够 LLM 认出「这张图讲的是哪一段」即可，太长会挤占上下文。 */
export const MAX_NEAR_CHARS = 80;

/**
 * 解析插图清单。清单是抓取阶段自己写的，但仍按不可信输入处理：
 * 结构不对或文件名不合规的条目直接丢掉，避免读盘时被引到目录外。
 */
export function parseArticleImageManifest(raw: unknown): ArticleImageRef[] {
  if (!Array.isArray(raw)) return [];

  const refs: ArticleImageRef[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const file = (entry as { file?: unknown }).file;
    if (typeof file !== 'string' || !SAFE_FILE_RE.test(file) || basename(file) !== file) continue;
    if (seen.has(file)) continue;
    seen.add(file);

    const rawNear = (entry as { near?: unknown }).near;
    const near =
      typeof rawNear === 'string' ? rawNear.replace(/\s+/g, ' ').trim().slice(0, MAX_NEAR_CHARS) : '';
    refs.push(near ? { file, near } : { file });
  }
  return refs;
}