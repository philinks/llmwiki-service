import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  errMessage,
  getGraph,
  getHealth,
  getPageContent,
  getPages,
  getProjects,
  isMockActive,
  subscribeMock,
  type GraphData,
  type Health,
  type PageContent,
  type PageMeta,
  type Project,
} from './api'
import ChatPanel from './components/ChatPanel'
import IngestPanel from './components/IngestPanel'
import KnowledgeTree from './components/KnowledgeTree'
import PageView from './components/PageView'
import SearchPanel from './components/SearchPanel'

type LeftTab = 'tree' | 'search' | 'ingest' | 'graph'

const TABS: Array<{ key: LeftTab; label: string }> = [
  { key: 'tree', label: '知识树' },
  { key: 'search', label: '搜索' },
  { key: 'ingest', label: '导入' },
  { key: 'graph', label: '图谱' },
]

const TYPE_COLORS: Record<string, string> = {
  overview: '#2563eb',
  entity: '#0f766e',
  concept: '#7c3aed',
  source: '#b45309',
  synthesis: '#be123c',
  comparison: '#0369a1',
}

const GRAPH_SIZE = 560
const GRAPH_RADIUS = 205

function shorten(text: string, max = 9): string {
  const value = text.trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** 图谱占位视图：等距圆环布局 + SVG 画节点与边，不引入图布局库。 */
function GraphView({ project, onOpen }: { project: string; onOpen: (path: string) => void }) {
  const [graph, setGraph] = useState<GraphData | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    getGraph(project)
      .then((data) => {
        if (!alive) return
        setGraph(data)
        setError(null)
      })
      .catch((err) => {
        if (alive) setError(errMessage(err))
      })
    return () => {
      alive = false
    }
  }, [project])

  const layout = useMemo(() => {
    if (!graph) return []
    const center = GRAPH_SIZE / 2
    const total = Math.max(1, graph.nodes.length)
    return graph.nodes.map((node, index) => {
      const angle = (2 * Math.PI * index) / total - Math.PI / 2
      return {
        node,
        x: center + GRAPH_RADIUS * Math.cos(angle),
        y: center + GRAPH_RADIUS * Math.sin(angle),
      }
    })
  }, [graph])

  if (error) return <p className="error-text">图谱加载失败：{error}</p>
  if (!graph) return <p className="empty">正在加载图谱…</p>
  if (graph.nodes.length === 0) return <p className="empty">暂无图谱数据。</p>

  const positions = new Map(layout.map((item) => [item.node.id, item]))
  const communities = new Set(graph.nodes.map((node) => node.community))

  return (
    <div className="graph">
      <p className="muted">
        {graph.nodes.length} 个节点 · {graph.edges.length} 条边 · {communities.size} 个社区
      </p>
      <svg
        viewBox={`0 0 ${GRAPH_SIZE} ${GRAPH_SIZE}`}
        className="graph-svg"
        role="img"
        aria-label="知识图谱"
      >
        {graph.edges.map((edge, index) => {
          const from = positions.get(edge.from)
          const to = positions.get(edge.to)
          if (!from || !to) return null
          return (
            <line
              key={index}
              className="graph-edge"
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
            />
          )
        })}
        {layout.map(({ node, x, y }) => (
          <g
            key={node.id}
            className="graph-node"
            onClick={() => onOpen(node.path)}
            role="button"
            tabIndex={0}
          >
            <title>{`${node.title}（${node.path}）`}</title>
            <circle cx={x} cy={y} r={9} fill={TYPE_COLORS[node.type] ?? '#475569'} />
            <text x={x} y={y - 15} textAnchor="middle">
              {shorten(node.title)}
            </text>
          </g>
        ))}
      </svg>
      <p className="muted">点击节点可在中栏打开对应页面。</p>
    </div>
  )
}

export default function App() {
  const [mockMode, setMockMode] = useState(isMockActive())
  const [project, setProject] = useState('default')
  const [projects, setProjects] = useState<Project[]>([])
  const [health, setHealth] = useState<Health | null>(null)
  const [pages, setPages] = useState<PageMeta[]>([])
  const [pagesLoading, setPagesLoading] = useState(true)
  const [pagesError, setPagesError] = useState<string | null>(null)
  const [tab, setTab] = useState<LeftTab>('tree')
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [page, setPage] = useState<PageContent | null>(null)
  const [pageLoading, setPageLoading] = useState(false)
  const [pageError, setPageError] = useState<string | null>(null)
  const seqRef = useRef(0)

  useEffect(() => subscribeMock(setMockMode), [])

  useEffect(() => {
    let alive = true
    getProjects()
      .then((list) => {
        if (alive) setProjects(list)
      })
      .catch(() => {
        // 项目列表不可用不影响主流程
      })
    getHealth()
      .then((data) => {
        if (alive) setHealth(data)
      })
      .catch(() => {
        // 健康检查失败时仅隐藏状态行
      })
    return () => {
      alive = false
    }
  }, [])

  const loadPages = useCallback(async () => {
    setPagesLoading(true)
    setPagesError(null)
    try {
      setPages(await getPages(project))
    } catch (err) {
      setPages([])
      setPagesError(errMessage(err))
    } finally {
      setPagesLoading(false)
    }
  }, [project])

  useEffect(() => {
    void loadPages()
  }, [loadPages])

  const openPage = useCallback(
    async (path: string) => {
      setSelectedPath(path)
      setPageLoading(true)
      setPageError(null)
      seqRef.current += 1
      const seq = seqRef.current
      try {
        const content = await getPageContent(project, path)
        if (seqRef.current !== seq) return
        setPage(content)
      } catch (err) {
        if (seqRef.current !== seq) return
        setPage(null)
        setPageError(errMessage(err))
      } finally {
        if (seqRef.current === seq) setPageLoading(false)
      }
    },
    [project],
  )

  const changeProject = (value: string) => {
    setProject(value)
    setSelectedPath(null)
    setPage(null)
    setPageError(null)
  }

  const projectOptions = projects.length > 0 ? projects : [{ id: 'default', name: 'default' }]

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-name">LLM Wiki</span>
          <span className="muted">持久化知识库服务</span>
        </div>
        <div className="topbar-right">
          {health && (
            <span className="muted status-line">
              db: {health.db} · 模型: {health.llm.chatModel} · 存储: {health.storage.wikiRoot} · 检索:{' '}
              {health.search.mode}{health.search.vector ? ' + 向量' : ''}
            </span>
          )}
          <label className="project-picker">
            <span className="muted">项目</span>
            <select value={project} onChange={(event) => changeProject(event.target.value)}>
              {projectOptions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </header>

      {mockMode && (
        <div className="mock-banner" role="status">
          未连接后端，正在使用 mock 数据（仅开发模式）。后端恢复后本提示会自动消失。
        </div>
      )}

      <main className="layout">
        <aside className="col col-left">
          <nav className="tabs">
            {TABS.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`tab${tab === item.key ? ' is-active' : ''}`}
                onClick={() => setTab(item.key)}
              >
                {item.label}
              </button>
            ))}
          </nav>
          <div className="panel">
            {tab === 'tree' &&
              (pagesLoading ? (
                <p className="empty">正在加载页面列表…</p>
              ) : pagesError ? (
                <p className="error-text">页面列表加载失败：{pagesError}</p>
              ) : (
                <KnowledgeTree pages={pages} selectedPath={selectedPath} onSelect={openPage} />
              ))}
            {tab === 'search' && <SearchPanel project={project} onOpen={openPage} />}
            {tab === 'ingest' && <IngestPanel project={project} onChanged={loadPages} />}
            {tab === 'graph' && <GraphView project={project} onOpen={openPage} />}
          </div>
        </aside>

        <section className="col col-center">
          <PageView
            page={page}
            pages={pages}
            loading={pageLoading}
            error={pageError}
            onOpen={openPage}
          />
        </section>

        <aside className="col col-right">
          <ChatPanel project={project} onOpen={openPage} />
        </aside>
      </main>
    </div>
  )
}