import { Fragment, useMemo } from 'react'
import type { PageContent, PageMeta } from '../api'

interface PageViewProps {
  page: PageContent | null
  pages: PageMeta[]
  loading: boolean
  error: string | null
  onOpen: (path: string) => void
}

const WIKILINK_SPLIT = /(\[\[[^\]]+\]\])/g
const WIKILINK_EXACT = /^\[\[([^\]]+)\]\]$/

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

function renderValue(value: unknown): string {
  if (Array.isArray(value)) return value.join(', ')
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export default function PageView({ page, pages, loading, error, onOpen }: PageViewProps) {
  const blocks = useMemo(() => {
    if (!page) return []
    return page.body.split(WIKILINK_SPLIT).filter((part) => part !== '')
  }, [page])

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
        <pre className="page-body">
          {blocks.map((block, index) => {
            const match = WIKILINK_EXACT.exec(block)
            if (!match) {
              return <Fragment key={index}>{block}</Fragment>
            }
            const label = match[1]
            const target = resolveLink(pages, label)
            return (
              <button
                key={index}
                type="button"
                className={`wikilink${target ? '' : ' is-missing'}`}
                title={target ? `打开 ${target.path}` : `未找到页面：${label}`}
                disabled={!target}
                onClick={() => {
                  if (target) onOpen(target.path)
                }}
              >
                {label}
              </button>
            )
          })}
        </pre>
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