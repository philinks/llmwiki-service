import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Readability } from '@mozilla/readability';
import iconv from 'iconv-lite';
import { imageSize } from 'image-size';
import { JSDOM } from 'jsdom';
import TurndownService from 'turndown';
import { MAX_NEAR_CHARS, type ArticleImageRef } from '../articleAssets';
import { createLogger } from '../logger';

/**
 * URL 导入的「取材料」环节：抓取网页 → 提取正文 → 转成 Markdown。
 *
 * 只负责把一份网页变成「和上传的 .md 等价的原始材料」；落盘、建 sources、入队
 * 都由调用方（routes/ingest.ts）完成，因此 worker 侧的 ingest 链路零改动。
 */

const log = createLogger({ mod: 'api', sub: 'fetchArticle' });

/** 抓取超时：单跳请求的超时，避免慢站点把 API 的请求挂住。 */
const FETCH_TIMEOUT_MS = 20_000;
/** HTML 体积上限：正常文章页远小于此，超出多半是视频页/接口页，直接拒绝。 */
const MAX_HTML_BYTES = 10 * 1024 * 1024;
/**
 * PDF 体积上限：论文 PDF 常有几 MB 到几十 MB（arXiv 上 20MB 很常见），
 * 按网页的档位卡会把整类链接挡在门外；这里单独给一档，同时仍防止一次导入吃满内存。
 */
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_REDIRECTS = 5;
/** 正文过短阈值：低于此值通常是反爬拦截页或需要 JS 渲染的空壳，导入它只会污染 wiki。 */
const MIN_TEXT_CHARS = 200;

/** 公众号文章域名：正文结构与普通站点不同，走定点提取（见 extractWechat）。 */
const WECHAT_HOST = 'mp.weixin.qq.com';

/**
 * 插图下载上限。刻意比 worker 侧的落库预算（20 张 / 20MB）宽松：
 * 「哪张图值得留」由 worker 的统一筛选逻辑判断，这里只防止一次导入拖回太多字节。
 */
const MAX_ARTICLE_IMAGES = 30;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_TOTAL_BYTES = 24 * 1024 * 1024;
/** 单张图的下载超时：图床通常很快，慢图直接放弃，不拖住整篇导入。 */
const IMAGE_TIMEOUT_MS = 15_000;

/** 伪装成桌面浏览器：部分站点对 Node 默认 UA 直接 403。 */
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * 抓取失败是可以解释给用户的（超时/403/内网地址/正文为空），因此带上 HTTP 状态码，
 * 由路由回 4xx 而不是被统一错误处理吞成 500。
 */
export class ArticleFetchError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ArticleFetchError';
    this.status = status;
  }
}

/** 已下载的正文插图：清单条目 + 图片字节。 */
export interface FetchedImage extends ArticleImageRef {
  data: Buffer;
}

export interface FetchedHtmlArticle {
  /** 材料形态：网页/纯文本走「正文转 Markdown」，PDF 则原样落盘交给 worker 的 PDF 抽取链路。 */
  kind: 'html';
  /** 经重定向后的最终 URL，作为来源的 origin_url 存档。 */
  url: string;
  title: string;
  /** 组合好的 Markdown（含标题与来源行），直接落盘即是一份可 ingest 的原始材料。 */
  markdown: string;
  chars: number;
  /** 正文内嵌的插图（已下载），由调用方旁挂在正文文件旁（见 articleAssets.ts）。 */
  images: FetchedImage[];
}

export interface FetchedPdfArticle {
  kind: 'pdf';
  url: string;
  /** 由 Content-Disposition 或 URL 末段推出来的文件名（不含 .pdf），仅用于命名与展示。 */
  title: string;
  /** PDF 原始字节。 */
  data: Buffer;
  bytes: number;
}

export type FetchedArticle = FetchedHtmlArticle | FetchedPdfArticle;

/** 判断 IP 是否属于内网/环回/链路本地等不可信网段（SSRF 防护）。 */
function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map((part) => Number.parseInt(part, 10));
    if (a === undefined || b === undefined) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // 链路本地（云元数据服务）
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }

  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 链路本地
  if (/^f[cd]/.test(lower)) return true; // fc00::/7 唯一本地地址
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped?.[1]) return isPrivateIp(mapped[1]);
  return false;
}

/**
 * 校验协议并确认目标解析到公网地址。
 * 集群内的 API 能访问 Postgres/k8s 等内网服务，所以每条请求（含每一次重定向）都必须过这一关，
 * 否则粘贴一个 http://10.x/ 就能让服务端代替调用方去打内网。
 */
async function assertPublicTarget(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ArticleFetchError(`不是合法的 URL：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ArticleFetchError(`只支持 http/https 链接，当前协议为 ${url.protocol}`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, ''); // IPv6 字面量在 hostname 里带方括号
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true })).map((entry) => entry.address);
    } catch {
      throw new ArticleFetchError(`域名解析失败：${host}`, 422);
    }
  }
  if (addresses.some(isPrivateIp)) {
    throw new ArticleFetchError(`拒绝抓取内网地址（${host}），URL 导入只允许公网链接`);
  }
  return url;
}

/** 按上限读取响应体，超限即中止（避免把一个超大页面整个读进内存）。 */
async function readCapped(res: Response, max: number, label: string): Promise<Buffer> {
  const body = res.body;
  if (!body) return Buffer.alloc(0);

  const chunks: Buffer[] = [];
  const reader = body.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new ArticleFetchError(
        `${label}体积超过 ${Math.round(max / 1024 / 1024)}MB 上限，未导入`,
        422,
      );
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** 响应头声明的 PDF。有的站点（含部分论文站）会回 application/octet-stream，所以再看文件头。 */
function isPdfContentType(contentType: string): boolean {
  return /application\/pdf/i.test(contentType);
}

/** PDF 文件头魔数 `%PDF-`：兼容把 .pdf 当二进制流返回的站点。 */
function looksLikePdf(body: Buffer): boolean {
  return body.subarray(0, 5).toString('latin1') === '%PDF-';
}

/**
 * 抓取目标。手动跟随重定向而不是用 fetch 的 redirect: 'follow'，
 * 因为每一跳都要重新做一次公网校验，否则 302 到内网就绕过了上面的防护。
 *
 * 按 Content-Type 选体积上限：PDF 用更宽的档位，其余（网页）仍按网页上限。
 * URL 导入既要支持网页也要支持「链接本身就是 PDF」（如 arXiv 的 /pdf/xxxx），
 * 所以这里不再假设目标一定是 HTML，而是把原始字节交给调用方判断。
 */
async function fetchTarget(start: URL): Promise<{
  body: Buffer;
  contentType: string;
  contentDisposition: string;
  finalUrl: string;
}> {
  let current = start;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,text/plain,application/pdf',
      },
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      throw new ArticleFetchError(`抓取失败：${message}`, 422);
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!location) throw new ArticleFetchError(`重定向缺少 Location 头（HTTP ${res.status}）`, 422);
      current = await assertPublicTarget(new URL(location, current).toString());
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ArticleFetchError(
        `站点返回 HTTP ${res.status}${res.status === 403 ? '（该站可能限制抓取，请改用上传文件）' : ''}`,
        422,
      );
    }

    const contentType = res.headers.get('content-type') ?? '';
    const isPdf = isPdfContentType(contentType);
    return {
      body: await readCapped(res, isPdf ? MAX_PDF_BYTES : MAX_HTML_BYTES, isPdf ? 'PDF' : '网页'),
      contentType,
      contentDisposition: res.headers.get('content-disposition') ?? '',
      finalUrl: current.toString(),
    };
  }

  throw new ArticleFetchError(`重定向超过 ${MAX_REDIRECTS} 次，已放弃`, 422);
}

/** 从 Content-Type 里取 charset 声明。 */
function charsetOfHeader(contentType: string): string | null {
  return /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? null;
}

/**
 * 从 `<meta charset>` 取编码声明。
 * 只扫前 2KB（latin1 逐字节映射，不会解码失败），足够覆盖 head 里的声明。
 */
function charsetOfMeta(buffer: Buffer): string | null {
  const head = buffer.subarray(0, 2048).toString('latin1');
  return /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? null;
}

/** 按声明的编码解码：中文老站点常是 GBK，一律按 UTF-8 硬解会整篇乱码。 */
function decodeHtml(buffer: Buffer, contentType: string): string {
  const charset = charsetOfHeader(contentType) ?? charsetOfMeta(buffer) ?? 'utf-8';
  try {
    return iconv.decode(buffer, charset);
  } catch {
    log.warn('unknown charset, falling back to utf-8', { charset });
    return buffer.toString('utf8');
  }
}

/**
 * 相对链接转绝对、丢掉图片。
 * 相对链接在 wiki 页里无法点击（没有 base），而图片多半有防盗链，
 * 放进去既点不开又占 LLM 上下文，不如只保留文字与可点的原文链接。
 */
function createTurndown(baseUrl: string): TurndownService {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });

  service.addRule('absoluteLink', {
    filter: 'a',
    replacement: (content, node) => {
      const href = node.getAttribute('href') ?? '';
      const text = content.trim();
      if (!href || href.startsWith('#') || !text) return text;
      // Cloudflare 会给邮箱链接注入 /cdn-cgi/l/email-protection#<每次都变的十六进制>：
      // 既没有可读信息，又会让同一篇文章每次抓取算出不同的内容哈希，导致增量缓存永远命不中，
      // 所以只保留可见文本、丢掉链接。
      if (href.includes('/cdn-cgi/')) return text;
      let abs = href;
      try {
        abs = new URL(href, baseUrl).toString();
      } catch {
        // 非法 href 保持原样即可，不必因此让整篇导入失败
      }
      return `[${text}](${abs})`;
    },
  });
  service.addRule('dropImages', { filter: 'img', replacement: () => '' });

  return service;
}

/**
 * 去掉 `<title>` 惯用的「- 站点名」后缀。
 * 只在站点名确实出现在结尾时才裁剪，避免误伤「A - B」这种本身就是标题的情况。
 */
function stripSiteSuffix(title: string, siteName: string | null | undefined): string {
  const site = siteName?.trim();
  if (!title || !site || !title.endsWith(site)) return title;
  return title.slice(0, -site.length).replace(/[\s\-–—_|·]+$/, '').trim();
}

/**
 * 微信正文用「若干个 &nbsp;」做首行缩进，转成 Markdown 后是 4 个以上空格开头，
 * 而 Markdown 里 4 空格 = 代码块，整篇会渲染成代码。这里把行首缩进清掉，
 * 代码围栏内部的行不动（真代码块要保留缩进），列表/引用/表格行也不动（缩进是语法的一部分）。
 */
function stripIndentArtifacts(markdown: string): string {
  let inFence = false;
  const lines = markdown.replace(/\u00a0/g, ' ').split('\n').map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    if (!/^\s{4,}\S/.test(line)) return line;
    if (/^\s{4,}([-*+]|\d+[.)]|>|\||#)/.test(line)) return line;
    return line.trimStart();
  });
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 公众号正文里的插图地址：真地址写在 `data-src`（懒加载），`src` 常为空或占位图，
 * 因此两个属性都看，优先 data-src。
 */
interface WechatImage {
  url: string;
  /** 该图紧邻的前一段正文（用于替代页码给 LLM 定位）。 */
  near: string;
}

/**
 * 按文档顺序遍历正文，收集「图片 + 它前面那一段文字」。
 * 图片在正文里的位置是判断它归属哪一节的最好线索，而网页没有页码可用，
 * 所以这里顺手把上一段文字记下来。
 */
function collectWechatImages(root: Element): WechatImage[] {
  const images: WechatImage[] = [];
  let pending: string[] = [];

  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const text = (node.nodeValue ?? '').replace(/\s+/g, ' ').trim();
      if (text) pending.push(text);
      return;
    }
    if (node.nodeType !== 1) return;

    const el = node as Element;
    if (el.tagName === 'IMG') {
      const src = (el.getAttribute('data-src') ?? el.getAttribute('src') ?? '').trim();
      if (src) images.push({ url: src, near: pending.join(' ').slice(-MAX_NEAR_CHARS) });
      pending = [];
      return;
    }
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
    for (const child of Array.from(el.childNodes)) walk(child);
  };

  walk(root);
  return images;
}

/**
 * 扩展名取「图片字节本身」判出的格式，而不是 URL 里的 wx_fmt 参数：
 * 前端按扩展名回 Content-Type，标错会让图显示不出来（微信图床偶尔名实不符）。
 */
function imageExtension(data: Buffer): string | null {
  try {
    switch (imageSize(data).type?.toLowerCase()) {
      case 'jpg':
      case 'jpeg':
        return '.jpg';
      case 'png':
        return '.png';
      case 'webp':
        return '.webp';
      case 'gif':
        return '.gif';
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * 取一张图。不跟随重定向：图床的图都是直出，而「302 到内网」正是 SSRF 的经典绕法，
 * 这里直接放弃比逐跳校验简单且安全。
 */
async function fetchImage(url: URL, referer: string): Promise<Buffer> {
  const res = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    // 微信图床校验 Referer，不带会被 403；顺带声明只收图片
    headers: { 'user-agent': USER_AGENT, referer, accept: 'image/*' },
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return Buffer.alloc(0);
  }
  return readCapped(res, MAX_IMAGE_BYTES, '图片').catch(() => Buffer.alloc(0));
}

/**
 * 下载正文插图。任何一张图失败都只跳过它自己——图是增强，正文才是主体，
 * 不该因为某个图床抽风就让整篇导入失败。
 */
async function downloadImages(
  images: WechatImage[],
  referer: string,
): Promise<FetchedImage[]> {
  const out: FetchedImage[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const image of images) {
    if (out.length >= MAX_ARTICLE_IMAGES || totalBytes >= MAX_IMAGE_TOTAL_BYTES) break;

    let url: URL;
    try {
      // 与正文同样过一遍公网校验：图片地址来自被抓的页面，属于不可信输入
      url = await assertPublicTarget(new URL(image.url, referer).toString());
    } catch {
      continue;
    }

    const data = await fetchImage(url, referer);
    if (data.byteLength === 0) continue;
    const ext = imageExtension(data);
    if (!ext) continue;

    // 同一张图在正文里出现多次（封面复用、分割线）只留一份
    const hash = createHash('sha256').update(data).digest('hex');
    if (seen.has(hash)) continue;
    seen.add(hash);

    totalBytes += data.byteLength;
    out.push({
      file: `${hash.slice(0, 12)}${ext}`,
      near: image.near,
      data,
    });
  }

  return out;
}

/**
 * 公众号正文在 `#js_content` 里，而该节点默认是 `visibility: hidden`（页面脚本随后再把它改成可见）。
 * Readability 会剔除不可见节点，于是只剩公众号/作者那一栏（实测 6729 字符的正文只抽出 13 字符），
 * 所以 mp.weixin.qq.com 走定点提取，其余站点仍用 Readability。
 */
function extractWechat(
  doc: Document,
  url: string,
): { title: string; markdown: string; images: WechatImage[] } | null {
  const content = doc.querySelector('#js_content');
  if (!content) return null;
  const title = (doc.querySelector('#activity-name')?.textContent ?? '').trim();
  return {
    title,
    markdown: stripIndentArtifacts(createTurndown(url).turndown(content.innerHTML)),
    images: collectWechatImages(content),
  };
}

/** 用 Readability 提取正文骨架，再交给 Turndown 转 Markdown。 */
function extractArticle(html: string, url: string): {
  title: string;
  markdown: string;
  images: WechatImage[];
} {
  const dom = new JSDOM(html, { url });
  const doc = dom.window.document;
  try {
    if (new URL(url).hostname.toLowerCase() === WECHAT_HOST) {
      const wechat = extractWechat(doc, url);
      if (wechat) return wechat;

      // 抓取被限流/需验证时微信返回的不是文章页，正文节点根本不存在，给一句能照着做的提示
      const blocked =
        doc.querySelector('#js_verify') !== null ||
        /环境异常|访问过于频繁|完成验证后即可继续访问/.test(doc.body?.textContent ?? '');
      throw new ArticleFetchError(
        blocked
          ? '微信返回了验证页（服务端抓取被限流），请稍后重试，或在浏览器里打开后另存为文件上传'
          : '未取到公众号正文，文章可能已删除或仅限在微信内打开，请改用上传文件',
        422,
      );
    }

    const parsed = new Readability(doc).parse();
    // Readability 判断失败（页面结构异常）时退回整页 body：文本会脏一些，但好过直接导入失败。
    const contentHtml = parsed?.content ?? doc.body?.innerHTML ?? '';
    const title = stripSiteSuffix((parsed?.title ?? doc.title ?? '').trim(), parsed?.siteName);
    const markdown = createTurndown(url)
      .turndown(contentHtml)
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { title, markdown, images: [] };
  } finally {
    dom.window.close();
  }
}

/** 清理成安全的路径片段：去掉分隔符与文件系统特殊字符，空白压成 '-'。 */
function sanitizeSegment(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\-\s]+/, '')
    .slice(0, 48)
    // 截断后可能落在分隔符上，尾部再清一次
    .replace(/[.\-\s]+$/, '');
}

/**
 * 派生 raw 相对路径 `url/<host>/<标题>.<ext>`。
 * 统一挂在 url/ 下，便于和上传的原始文件区分。
 */
function urlMaterialPath(url: string, title: string, ext: 'md' | 'pdf'): string {
  const parsed = new URL(url);
  const host = sanitizeSegment(parsed.hostname) || 'unknown-host';

  const lastSegment = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
  let decodedSegment = lastSegment;
  try {
    decodedSegment = decodeURIComponent(lastSegment);
  } catch {
    // 路径里有非法百分号编码，用原值兜底
  }

  const slug = sanitizeSegment(title) || sanitizeSegment(decodedSegment) || 'index';
  return `url/${host}/${slug}.${ext}`;
}

/** 网页文章的落盘路径（正文是 Markdown）。 */
export function articlePath(url: string, title: string): string {
  return urlMaterialPath(url, title, 'md');
}

/** 链接直接指向 PDF 时的落盘路径：原始 PDF 字节原样保存，交给 worker 的 PDF 抽取链路。 */
export function pdfArticlePath(url: string, title: string): string {
  return urlMaterialPath(url, title, 'pdf');
}

/**
 * PDF 的展示名：优先 Content-Disposition 里的文件名，其次 URL 末段。
 * arXiv 这类 `/pdf/1803.02155` 的末段本身就是有意义的编号，直接拿来当标题即可。
 */
function pdfTitle(finalUrl: string, contentDisposition: string): string {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition)?.[1];
  const plain = /filename="?([^";]+)"?/i.exec(contentDisposition)?.[1];
  const candidates = [encoded, plain];
  for (const candidate of candidates) {
    if (!candidate) continue;
    let name = candidate.trim();
    try {
      name = decodeURIComponent(name);
    } catch {
      // 非法百分号编码，按原值使用
    }
    name = name.replace(/\.pdf$/i, '').trim();
    if (name !== '') return name;
  }

  const parsed = new URL(finalUrl);
  const lastSegment = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
  let decoded = lastSegment;
  try {
    decoded = decodeURIComponent(lastSegment);
  } catch {
    // 同上
  }
  return decoded.replace(/\.pdf$/i, '') || parsed.hostname;
}

/** 抓取并规整一份材料（网页转 Markdown，或直接是 PDF）。失败一律抛 ArticleFetchError（带 HTTP 状态码）。 */
export async function fetchArticle(rawUrl: string): Promise<FetchedArticle> {
  const start = await assertPublicTarget(rawUrl);
  const { body, contentType, contentDisposition, finalUrl } = await fetchTarget(start);

  // 链接本身就是 PDF（arXiv /pdf/xxxx 这类）：不做正文抽取，原样保存，
  // 后续走 worker 里已有的 PDF 解析（含扫描件 OCR），与上传 PDF 完全同一条链路。
  if (isPdfContentType(contentType) || looksLikePdf(body)) {
    if (!contentType || !isPdfContentType(contentType)) {
      log.info('pdf detected by magic bytes', { url: finalUrl, contentType });
    }
    const title = pdfTitle(finalUrl, contentDisposition);
    log.info('pdf fetched', { url: finalUrl, title, bytes: body.byteLength });
    return { kind: 'pdf', url: finalUrl, title, data: body, bytes: body.byteLength };
  }

  const isPlainText = /^text\/plain/i.test(contentType);
  const isHtml = contentType === '' || /text\/html|application\/xhtml\+xml/i.test(contentType);
  if (!isHtml && !isPlainText) {
    throw new ArticleFetchError(
      `该链接不是网页或 PDF（Content-Type: ${contentType}），请下载后作为文件上传`,
      422,
    );
  }

  const decoded = decodeHtml(body, contentType);
  const fallbackTitle = sanitizeSegment(new URL(finalUrl).pathname.split('/').filter(Boolean).pop() ?? '');
  const extracted = isPlainText
    ? { title: fallbackTitle, markdown: decoded.trim(), images: [] as WechatImage[] }
    : extractArticle(decoded, finalUrl);

  if (extracted.markdown.length < MIN_TEXT_CHARS) {
    throw new ArticleFetchError(
      `正文仅 ${extracted.markdown.length} 字符，该页面可能需要登录/JS 渲染或有反爬限制，请改用上传文件`,
      422,
    );
  }

  const title = extracted.title || fallbackTitle || new URL(finalUrl).hostname;
  const markdown = `# ${title}\n\n> 来源：${finalUrl}\n\n${extracted.markdown}\n`;

  // 正文里的插图：下载下来随正文一起成为「原始材料」（落盘由调用方完成）。
  // 图失败不影响正文导入，所以这里只记数量，不抛错。
  const images = extracted.images.length > 0 ? await downloadImages(extracted.images, finalUrl) : [];

  log.info('article fetched', {
    url: finalUrl,
    title,
    chars: markdown.length,
    contentType,
    images: images.length,
    imagesTotal: extracted.images.length,
  });

  return { kind: 'html', url: finalUrl, title, markdown, chars: markdown.length, images };
}