import { useMemo } from 'react'
import Markdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { PageContent, PageMeta } from '../api'

interface PageViewProps {
  page: PageContent | null
  pages: PageMeta[]
  loading: boolean
  error: string | null
  onOpen: (path: string) => void
}

/** 站内互链在预处理阶段用的自定义 URL 协议，用于和真实外链区分。 */
const WIKI_SCHEME = 'wiki:'

/** 把 `[[目标]]` 解析到实际页面：支持路径写法、带/不带 .md、以及按标题匹配。 */
function resolveLink(pages: PageMeta[], label: string): PageMeta | undefined {
  const target = label.split('#')[0].split('|')[0].trim()
  if (!target) return undefined
  const withMd = target.endsWith('.md') ? target : `${target}.md`
  const withoutMd = target.replace(/\.md$/, '')
  return pages.find((page) => {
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
}

/**
 * 把 Obsidian 风格的 `[[目标]]` / `[[目标|别名]]` 预处理成 markdown 链接，目标由 wiki: 协议承载，
 * 后面交给 a 组件渲染成可点击按钮。markdown 本身不认识 `[[...]]` 语法，所以必须转换。
 * 转换前先把代码区（围栏块 + 行内代码）换成占位符再还原，避免代码示例里的 `[[...]]` 被误当成互链。
 */
function preprocessWikilinks(md: string): string {
  const codes: string[] = []
  const masked = md.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, (code) => {
    codes.push(code)
    return `\u0000${codes.length - 1}\u0000`
  })
  const linked = masked.replace(/\[\[([^\]\n]+)\]\]/g, (all, inner: string) => {
    const [targetPart, aliasPart] = inner.split('|')
    const target = targetPart.trim()
    if (!target) return all
    const label = (aliasPart ?? target).trim() || target
    return `[${label}](${WIKI_SCHEME}${encodeURIComponent(target)})`
  })
  return linked.replace(/\u0000(\d+)\u0000/g, (_, index: string) => codes[Number(index)] ?? '')
}

/**
 * 上游 prompt 要求每页正文以 `# <页面标题>` 开头，而页头已经展示了 title，直接渲染会出现重复标题。
 * 只在首行文本与 title 一致时去掉，避免误删真正的正文首行。
 */
function stripLeadingTitle(md: string, title: string): string {
  const match = /^\s*#\s+(.+?)\s*\n/.exec(md)
  if (!match || !title) return md
  const normalize = (text: string) => text.replace(/\s+/g, '')
  if (normalize(match[1]) !== normalize(title)) return md
  return md.slice(match[0].length)
}

function renderValue(value: unknown): string {
  if (Array.isArray(value)) return value.join(', ')
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export default function PageView({ page, pages, loading, error, onOpen }: PageViewProps) {
  // 正文是 Markdown（内容 = 整页减去 frontmatter），渲染前做两件事：
  // 1) 去掉与页头重复的首行标题；2) 把 [[互链]] 转成可点击的 wiki: 链接
  const body = useMemo(() => {
    if (!page) return ''
    return preprocessWikilinks(stripLeadingTitle(page.body, page.title))
  }, [page])

  // [[目标]] 与普通 [文本](concepts/x.md) 都当站内页面跳转，交给 PageView 的 onOpen 承接；
  // 其余外链保持默认行为，在新标签页打开。
  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        const link = typeof href === 'string' ? href : ''
        const isWiki = link.startsWith(WIKI_SCHEME)
        const target = isWiki ? decodeURIComponent(link.slice(WIKI_SCHEME.length)) : link.split('#')[0]
        const isDocLink = !isWiki && !/^[a-z][a-z0-9+.-]*:/i.test(target) && /\.md$/i.test(target)
        if (isWiki || isDocLink) {
          const hit = resolveLink(pages, target)
          return (
            <button
              type="button"
              className={`wikilink${hit ? '' : ' is-missing'}`}
              title={hit ? `打开 ${hit.path}` : `未找到页面：${target}`}
              disabled={!hit}
              onClick={() => {
                if (hit) onOpen(hit.path)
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
    }),
    [pages, onOpen],
  )

  if (loading) return <p className="empty">正在加载页面…</p>
  if (error) return <p className="empty error-text">页面加载失败：{error}</p>
  if (!page) return <p className="empty">从左侧知识树或搜索结果中选择一个页面。</p>

  const frontmatter = Object.entries(page.frontmatter ?? {})

  return (
    <article className="page-view">
      <header className="page-header">
        <h1>{page.title || page.path}</h1>
        <div className="page-meta">
          <span className="badge">{page.type || 'unknown'}</span>
          <code>{page.path}</code>
        </div>
      </header>

      <section className="page-block">
        <h2>frontmatter</h2>
        {frontmatter.length === 0 ? (
          <p className="muted">无</p>
        ) : (
          <table className="frontmatter">
            <tbody>
              {frontmatter.map(([key, value]) => (
                <tr key={key}>
                  <th>{key}</th>
                  <td>{renderValue(value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="page-block">
        <h2>正文</h2>
        <div className="markdown-body">
          <Markdown
            remarkPlugins={[remarkGfm]}
            components={components}
            // wiki: 是我们自定义的协议，默认的 urlTransform 会把它判为不安全而清空
            urlTransform={(url) => (url.startsWith(WIKI_SCHEME) ? url : defaultUrlTransform(url))}
          >
            {body}
          </Markdown>
        </div>
      </section>

      {page.source && (
        <section className="page-block">
          <h2>来源追溯</h2>
          <button type="button" className="link-button" onClick={() => onOpen(page.source!.path)}>
            {page.source.path}
          </button>
        </section>
      )}

      <section className="page-block">
        <h2>相关页面</h2>
        {page.related.length === 0 ? (
          <p className="muted">无</p>
        ) : (
          <ul className="link-list">
            {page.related.map((item) => (
              <li key={item.id}>
                <button type="button" className="link-button" onClick={() => onOpen(item.path)}>
                  {item.title || item.path}
                </button>
                <span className="muted">{item.path}</span>
                {typeof item.score === 'number' && (
                  <span className="score">score {item.score.toFixed(2)}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="page-block">
        <h2>反向链接</h2>
        {page.incoming.length === 0 ? (
          <p className="muted">无</p>
        ) : (
          <ul className="link-list">
            {page.incoming.map((item) => (
              <li key={item.id}>
                <button type="button" className="link-button" onClick={() => onOpen(item.path)}>
                  {item.title || item.path}
                </button>
                <span className="muted">{item.path}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="page-footer muted">页面内容仅为预览，不在此处编辑。</footer>
    </article>
  )
}