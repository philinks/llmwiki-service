import { useState, type FormEvent } from 'react'
import { ALL_PROJECTS, errMessage, search, type SearchResult } from '../api'

interface SearchPanelProps {
  project: string
  // 命中项带着所属领域，跨领域检索时要把它一起回传才能跳对领域
  onOpen: (path: string, projectName?: string | null) => void
}

export default function SearchPanel({ project, onOpen }: SearchPanelProps) {
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<SearchResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const keyword = query.trim()
    if (!keyword || loading) return
    setLoading(true)
    setError(null)
    try {
      setResult(await search(project, keyword, 20))
    } catch (err) {
      setResult(null)
      setError(errMessage(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="panel-stack">
      <form className="search-form" onSubmit={submit}>
        <input
          type="search"
          value={query}
          placeholder="关键词检索 wiki 页面"
          onChange={(event) => setQuery(event.target.value)}
        />
        <button type="submit" className="primary" disabled={loading || !query.trim()}>
          {loading ? '检索中' : '检索'}
        </button>
      </form>

      {error && <p className="error-text">检索失败：{error}</p>}

      {!result && !error && (
        <p className="empty">输入关键词后回车，将按关键词 + 图谱重排返回命中页面。</p>
      )}

      {result && (
        <>
          <p className="muted">
            命中 {result.hits.length} 个页面（{project === ALL_PROJECTS ? '全部领域' : `领域：${project}`}）
          </p>
          {result.hits.length === 0 ? (
            <p className="empty">没有匹配的页面。</p>
          ) : (
            <ul className="hit-list">
              {result.hits.map((hit) => (
                <li key={hit.id}>
                  <button
                    type="button"
                    className="hit"
                    onClick={() => onOpen(hit.path, hit.projectName)}
                  >
                    <span className="hit-head">
                      <span className="hit-title">{hit.title || hit.path}</span>
                      <span className="score">score {hit.score.toFixed(2)}</span>
                    </span>
                    <span className="hit-path">
                      <span className="badge">{hit.type}</span>
                      {hit.projectName && <span className="badge domain-badge">{hit.projectName}</span>}
                      {hit.path}
                    </span>
                    <span className="hit-snippet">{hit.snippet}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {result.related.length > 0 && (
            <section className="sub-section">
              <h3>图谱关联</h3>
              <ul className="link-list">
                {result.related.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpen(item.path, item.projectName)}
                    >
                      {item.title || item.path}
                    </button>
                    {item.projectName && <span className="badge domain-badge">{item.projectName}</span>}
                    <span className="muted">{item.path}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  )
}