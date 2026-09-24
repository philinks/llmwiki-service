import { useMemo } from 'react'
import type { PageContent, PageMeta } from '../api'
import { sourceFileUrl } from '../api'
import WikiMarkdown from './WikiMarkdown'

interface PageViewProps {
  page: PageContent | null
  pages: PageMeta[]
  loading: boolean
  error: string | null
  /** 当前页所属领域；跨领域视图下用于正文互链的解析与跳转，以及页头标注 */
  projectName?: string | null
  onOpen: (path: string, projectName?: string | null) => void
  /** 上一页的路径；为 null 表示没有可回退的历史（返回按钮不显示） */
  backPath?: string | null
  onBack?: () => void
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

export default function PageView({
  page,
  pages,
  loading,
  error,
  projectName = null,
  onOpen,
  backPath = null,
  onBack,
}: PageViewProps) {
  // 正文是 Markdown（内容 = 整页减去 frontmatter），渲染前去掉与页头重复的首行标题；
  // 互链解析与排版交给 WikiMarkdown（与对话栏共用同一套）
  const body = useMemo(() => {
    if (!page) return ''
    return stripLeadingTitle(page.body, page.title)
  }, [page])

  if (loading) return <p className="empty">正在加载页面…</p>
  if (error) return <p className="empty error-text">页面加载失败：{error}</p>
  if (!page) return <p className="empty">从左侧知识树或搜索结果中选择一个页面。</p>

  const frontmatter = Object.entries(page.frontmatter ?? {})
  // 上一页的标题优先从页面清单里取；跨领域或清单未加载时回落到路径，至少让用户知道会退到哪
  const backTitle = backPath
    ? pages.find((item) => item.path === backPath)?.title || backPath
    : null

  return (
    <article className="page-view">
      {backTitle && onBack && (
        <button type="button" className="link-button back-link" onClick={onBack}>
          ← 返回 {backTitle}
        </button>
      )}
      <header className="page-header">
        <h1>{page.title || page.path}</h1>
        <div className="page-meta">
          <span className="badge">{page.type || 'unknown'}</span>
          {projectName && <span className="badge domain-badge">{projectName}</span>}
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
        <WikiMarkdown text={body} pages={pages} onOpen={onOpen} preferProject={projectName} />
      </section>

      {page.source && (
        <section className="page-block">
          <h2>来源追溯</h2>
          <p className="source-ref">{page.source.path}</p>
          {/* 指向原始文件而不是 wiki 页：sources.path 是 raw 目录里的文件名，
              拿去当 wiki 页路径打开只会得到 page not found */}
          <a
            className="link-button"
            href={sourceFileUrl(page.source.id)}
            target="_blank"
            rel="noreferrer"
          >
            查看原文
          </a>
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