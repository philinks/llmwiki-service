import { useMemo } from 'react'
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import 'katex/dist/katex.min.css'
import type { PageMeta } from '../api'

interface WikiMarkdownProps {
  text: string
  pages: PageMeta[]
  onOpen: (path: string, projectName?: string | null) => void
  /** 窄栏（对话栏）用紧凑排版：去掉外框、压缩留白与字号。 */
  compact?: boolean
  /**
   * 当前内容所属领域。跨领域视图下不同领域可能有同名页面，
   * 带上它才能把 `[[互链]]` 解析到本领域的那一页（而不是列表里第一个碰巧同名的）。
   */
  preferProject?: string | null
}

/** 站内互链在预处理阶段用的自定义 URL 协议，用于和真实外链区分。 */
const WIKI_SCHEME = 'wiki:'

/** 后端托管插图的路径前缀（见 backend/src/api/routes/pages.ts 的 /wiki-assets 路由）。 */
const ASSET_PREFIX = 'assets/'

/**
 * 插图引用在 wiki 页里写成相对 wiki 根的 `assets/<sourceId>/<hash>.png` —— 这样用 Obsidian
 * 打开 wiki 目录时也能显示。但 SPA 是单页应用、页面 URL 与 .md 路径无关，浏览器解析这个
 * 相对路径会落到错误的目录，所以渲染前统一改写成后端提供插图的绝对路径。
 */
function assetUrl(src: string): string {
  return src.startsWith(ASSET_PREFIX) ? `/api/wiki-assets/${src.slice(ASSET_PREFIX.length)}` : src
}

/** 把 `[[目标]]` 解析到实际页面：支持路径写法、带/不带 .md、以及按标题匹配。 */
function resolveLink(
  pages: PageMeta[],
  label: string,
  preferProject?: string | null,
): PageMeta | undefined {
  const target = label.split('#')[0].split('|')[0].trim()
  if (!target) return undefined
  const withMd = target.endsWith('.md') ? target : `${target}.md`
  const withoutMd = target.replace(/\.md$/, '')
  const matches = pages.filter((page) => {
    const base = page.path.split('/').pop() ?? page.path
    return (
      page.path === target ||
      page.path === withMd ||
      page.path === withoutMd ||
      page.title === target ||
      base === target ||
      base.replace(/\.md$/, '') === target
    )
  })
  if (preferProject) {
    const sameDomain = matches.find((page) => page.projectName === preferProject)
    if (sameDomain) return sameDomain
  }
  return matches[0]
}

/** 中日韩文字与全角标点：正文里出现这些字符，`$…$` 基本只可能是金额或行文，不会是公式。 */
const CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/
/** 纯数字（含千分位、小数点、空白）：`$100$`、`$3.14$` 这类按金额处理。 */
const PLAIN_NUMBER_RE = /^[\d.,\s]*$/

/**
 * 行内 `$…$` 的取舍。remark-math 见到成对的 `$` 就当公式，而中文正文里
 * 「我花了 $100 买了 $200 的东西。」会被它切成 inlineMath("100 买了 ")。
 * 所以先做一次反判：内部含中文、或本身就是纯数字的，判定为金额/普通文本，
 * 把两端的 `$` 转义成字面量；其余（`$N \approx 300$`、`$A_{eff}$`、`$d=4.3$`、`$M$` …）原样交给 remark-math。
 * 代价是英文句子里的成对 `$`（`cost $100 and $200`）仍会被当作公式 —— 语料以中文为主，接受这个残留风险。
 */
function isInlineMath(inner: string): boolean {
  return !CJK_RE.test(inner) && !PLAIN_NUMBER_RE.test(inner)
}

/**
 * 渲染前的预处理，两部分：
 * 1. `$…$` 行内公式反判，非公式的转义成字面量（见 isInlineMath）；
 * 2. Obsidian 风格的 `[[目标]]` / `[[目标|别名]]` 转成 markdown 链接，目标由 wiki: 协议承载，
 *    后面交给 a 组件渲染成可点击按钮（markdown 本身不认识 `[[...]]` 语法）。
 * 代码区（围栏块 + 行内代码）和块级公式 `$$…$$` 全程先摘成占位符再还原：
 * 代码示例里的 `[[...]]` 不该当互链，`$$…$$` 则是 remark-math 能无歧义识别的，不该被反判波及。
 */
function preprocessMarkdown(md: string): string {
  const stash: string[] = []
  const keep = (text: string) => {
    stash.push(text)
    return `\u0000${stash.length - 1}\u0000`
  }

  let masked = md.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, keep)
  masked = masked.replace(/\$\$[\s\S]*?\$\$/g, keep)
  masked = masked.replace(/\$([^$\n]+)\$/g, (all, inner: string) =>
    isInlineMath(inner) ? all : all.replace(/\$/g, '\\$'),
  )
  const linked = masked.replace(/\[\[([^\]\n]+)\]\]/g, (all, inner: string) => {
    const [targetPart, aliasPart] = inner.split('|')
    const target = targetPart.trim()
    if (!target) return all
    const label = (aliasPart ?? target).trim() || target
    return `[${label}](${WIKI_SCHEME}${encodeURIComponent(target)})`
  })
  return linked.replace(/\u0000(\d+)\u0000/g, (_, index: string) => stash[Number(index)] ?? '')
}

/**
 * 页面正文与对话回答共用同一套渲染：
 * - 后端 prompt 要求用 `[[路径]]` 标注来源，两处都会出现互链，必须同样解析成可跳转按钮；
 * - 流式回答每帧追加文本，这里直接整体重渲染（回答通常只有几 KB，解析开销可忽略）。
 */
export default function WikiMarkdown({
  text,
  pages,
  onOpen,
  compact = false,
  preferProject = null,
}: WikiMarkdownProps) {
  const source = useMemo(() => preprocessMarkdown(text), [text])

  // [[目标]] 与普通 [文本](concepts/x.md) 都当站内页面跳转，交给 onOpen 承接；
  // 其余外链保持默认行为，在新标签页打开。
  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        const link = typeof href === 'string' ? href : ''
        const isWiki = link.startsWith(WIKI_SCHEME)
        const target = isWiki ? decodeURIComponent(link.slice(WIKI_SCHEME.length)) : link.split('#')[0]
        const isDocLink = !isWiki && !/^[a-z][a-z0-9+.-]*:/i.test(target) && /\.md$/i.test(target)
        if (isWiki || isDocLink) {
          const hit = resolveLink(pages, target, preferProject)
          return (
            <button
              type="button"
              className={`wikilink${hit ? '' : ' is-missing'}`}
              title={hit ? `打开 ${hit.path}` : `未找到页面：${target}`}
              disabled={!hit}
              onClick={() => {
                if (hit) onOpen(hit.path, hit.projectName)
              }}
            >
              {children}
            </button>
          )
        }
        return (
          <a href={link} target="_blank" rel="noreferrer">
            {children}
          </a>
        )
      },
      img({ src, alt, title }) {
        const link = typeof src === 'string' ? src : ''
        return (
          <img
            className="wiki-image"
            src={assetUrl(link)}
            alt={alt ?? ''}
            title={title ?? alt ?? ''}
            loading="lazy"
          />
        )
      },
    }),
    [pages, onOpen, preferProject],
  )

  return (
    <div className={`markdown-body${compact ? ' is-compact' : ''}`}>
      <Markdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={components}
        // wiki: 是我们自定义的协议，默认的 urlTransform 会把它判为不安全而清空
        urlTransform={(url) => (url.startsWith(WIKI_SCHEME) ? url : defaultUrlTransform(url))}
      >
        {source}
      </Markdown>
    </div>
  )
}