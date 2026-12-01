import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ALL_PROJECTS,
  errMessage,
  getGraph,
  getHealth,
  getPageContent,
  getPages,
  getProjects,
  getStats,
  isMockActive,
  recordPageView,
  subscribeMock,
  type GraphData,
  type Health,
  type PageContent,
  type PageMeta,
  type Project,
  type StatsData,
} from './api'
import ChatPanel from './components/ChatPanel'
import DashboardPanel, { StatsRankList } from './components/DashboardPanel'
import DomainDialog from './components/DomainDialog'
import { GraphCanvas, GraphNodeList } from './components/GraphPanel'
import IngestPanel from './components/IngestPanel'
import KnowledgeTree from './components/KnowledgeTree'
import PageView from './components/PageView'
import SearchPanel from './components/SearchPanel'
import SourcePanel from './components/SourcePanel'

type LeftTab = 'tree' | 'sources' | 'search' | 'ingest' | 'graph' | 'stats'
/** 中栏展示什么：页面详情、整幅知识图谱，或统计看板。 */
type CenterView = 'page' | 'graph' | 'stats'

const TABS: Array<{ key: LeftTab; label: string }> = [
  { key: 'tree', label: '知识树' },
  { key: 'sources', label: '源文件' },
  { key: 'search', label: '搜索' },
  { key: 'ingest', label: '导入' },
  { key: 'graph', label: '图谱' },
  { key: 'stats', label: '统计' },
]

export default function App() {
  const [mockMode, setMockMode] = useState(isMockActive())
  /** 当前领域名，或 ALL_PROJECTS（全部领域，跨领域视图）。 */
  const [project, setProject] = useState('')
  const [projects, setProjects] = useState<Project[]>([])
  const [dialog, setDialog] = useState<{ open: boolean; project: Project | null }>({
    open: false,
    project: null,
  })
  const [health, setHealth] = useState<Health | null>(null)
  const [pages, setPages] = useState<PageMeta[]>([])
  const [pagesLoading, setPagesLoading] = useState(true)
  const [pagesError, setPagesError] = useState<string | null>(null)
  const [tab, setTab] = useState<LeftTab>('tree')
  const [centerView, setCenterView] = useState<CenterView>('page')
  const [graph, setGraph] = useState<GraphData | null>(null)
  const [graphLoading, setGraphLoading] = useState(false)
  const [graphError, setGraphError] = useState<string | null>(null)
  const [stats, setStats] = useState<StatsData | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  /** 当前打开页面所属领域：跨领域视图下它与下拉框选项不同，页面内的跳转要留在这一域内。 */
  const [pageProject, setPageProject] = useState<string | null>(null)
  const [page, setPage] = useState<PageContent | null>(null)
  const [pageLoading, setPageLoading] = useState(false)
  const [pageError, setPageError] = useState<string | null>(null)
  /** 浏览历史栈：每跳一页把「离开的那页」压进来，返回按钮弹出栈顶回退（不含当前页）。 */
  const [history, setHistory] = useState<Array<{ path: string; project: string | null }>>([])
  /** 当前页的 path/project 镜像：openPage 需要读「上一页是谁」，但不能依赖 state 闭包（会读到旧值）。 */
  const currentRef = useRef<{ path: string; project: string | null } | null>(null)
  const seqRef = useRef(0)

  useEffect(() => subscribeMock(setMockMode), [])

  useEffect(() => {
    let alive = true
    getProjects()
      .then((list) => {
        if (!alive) return
        setProjects(list)
        // 不硬编码任何一个领域名：默认选中创建时间最早的那个（后端列表已按此排序）
        setProject((current) => (current === '' ? list[0]?.name ?? '' : current))
      })
      .catch(() => {
        // 领域列表不可用不影响主流程：接口不传 project 时后端会回退到最早的领域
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

  const loadGraph = useCallback(async () => {
    setGraphLoading(true)
    setGraphError(null)
    try {
      setGraph(await getGraph(project))
    } catch (err) {
      setGraph(null)
      setGraphError(errMessage(err))
    } finally {
      setGraphLoading(false)
    }
  }, [project])

  // 图谱只在真正要看时才拉取；若正停留在图谱页时切换项目，loadGraph 换引用会再拉一次
  useEffect(() => {
    if (tab !== 'graph') return
    void loadGraph()
  }, [tab, loadGraph])

  const loadStats = useCallback(async () => {
    setStatsLoading(true)
    setStatsError(null)
    try {
      setStats(await getStats(project))
    } catch (err) {
      setStats(null)
      setStatsError(errMessage(err))
    } finally {
      setStatsLoading(false)
    }
  }, [project])

  // 统计同理：只在停留在「统计」Tab 时拉取
  useEffect(() => {
    if (tab !== 'stats') return
    void loadStats()
  }, [tab, loadStats])

  /** 切换领域：先前打开的页面属于旧领域，必须一起清掉，否则会看到「已切领域但内容没换」。 */
  const selectDomain = useCallback((value: string) => {
    setProject(value)
    setSelectedPath(null)
    setPageProject(null)
    setPage(null)
    setPageError(null)
    // 历史里的页面都属于旧领域，留着会跳到别的领域去，一并清空
    setHistory([])
    currentRef.current = null
  }, [])

  /** 真正加载一页（不碰历史栈）：openPage 与 goBack 共用。 */
  const loadPage = useCallback(async (path: string, target: string | null) => {
    setCenterView('page')
    setSelectedPath(path)
    setPageProject(target)
    setPageError(null)

    if (!target) {
      setPage(null)
      setPageLoading(false)
      setPageError('「全部领域」下无法确定要打开哪一页：请先在右上角选择一个具体领域')
      return
    }

    setPageLoading(true)
    seqRef.current += 1
    const seq = seqRef.current
    try {
      const content = await getPageContent(target, path)
      if (seqRef.current !== seq) return
      setPage(content)
      // 成功打开才算一次访问：请求失败（页面不存在/后端异常）不该计入访问量
      recordPageView(target, path)
    } catch (err) {
      if (seqRef.current !== seq) return
      setPage(null)
      setPageError(errMessage(err))
    } finally {
      if (seqRef.current === seq) setPageLoading(false)
    }
  }, [])

  const openPage = useCallback(
    (path: string, projectName?: string | null) => {
      // 页面一定属于某个具体领域：跨领域视图下来源会带上自己的领域名
      const target = projectName ?? (project === ALL_PROJECTS ? '' : project)
      const prev = currentRef.current
      // 只在「真的换了一页」时入栈：重复点同一页不该污染历史
      if (prev && prev.path !== path) setHistory((stack) => [...stack, prev])
      currentRef.current = { path, project: target || null }
      void loadPage(path, target || null)
    },
    [project, loadPage],
  )

  /** 返回上一页：直接加载历史栈顶，不走 openPage（否则又会被压回栈里）。 */
  const goBack = useCallback(() => {
    const last = history[history.length - 1]
    if (!last) return
    setHistory(history.slice(0, -1))
    currentRef.current = { path: last.path, project: last.project }
    void loadPage(last.path, last.project)
  }, [history, loadPage])

  const selectTab = (key: LeftTab) => {
    setTab(key)
    // 「图谱」「统计」在中栏整幅展示；其余 Tab 都是「挑一页来看」的入口，顺便切回页面视图避免上下文错位
    setCenterView(key === 'graph' ? 'graph' : key === 'stats' ? 'stats' : 'page')
  }

  /** 领域新建/改名/删除之后：刷新列表，并把选中项落到刚操作的领域（删除则回落到第一个）。 */
  const onDomainChanged = useCallback(
    async (name: string | null) => {
      setDialog({ open: false, project: null })
      let list: Project[] = []
      try {
        list = await getProjects()
        setProjects(list)
      } catch {
        // 刷新失败时保留原列表，至少不让界面空掉
      }
      selectDomain(name ?? list[0]?.name ?? '')
    },
    [selectDomain],
  )

  /** 图谱的「加载中 / 失败 / 空」三态左右两栏都要处理，抽出来避免重复。 */
  const renderGraph = (ready: (data: GraphData) => ReactNode) => {
    if (graphLoading) return <p className="empty">正在加载图谱…</p>
    if (graphError) return <p className="error-text">图谱加载失败：{graphError}</p>
    if (!graph || graph.nodes.length === 0) return <p className="empty">暂无图谱数据。</p>
    return ready(graph)
  }

  /** 统计的「加载中 / 失败」两态左右两栏共用；空数据由面板自己渲染更具体的空态。 */
  const renderStats = (ready: (data: StatsData) => ReactNode) => {
    if (statsLoading) return <p className="empty">正在统计…</p>
    if (statsError) return <p className="error-text">统计加载失败：{statsError}</p>
    if (!stats) return <p className="empty">暂无统计数据。</p>
    return ready(stats)
  }

  const currentProject = projects.find((item) => item.name === project) ?? null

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
            <span className="muted">领域</span>
            <select value={project} onChange={(event) => selectDomain(event.target.value)}>
              <option value={ALL_PROJECTS}>全部领域</option>
              {projects.map((item) => (
                <option key={item.id} value={item.name}>
                  {item.name}
                </option>
              ))}
              {projects.length === 0 && <option value="">加载中…</option>}
            </select>
          </label>
          {currentProject && (
            <button
              type="button"
              className="link-button"
              onClick={() => setDialog({ open: true, project: currentProject })}
            >
              领域设置
            </button>
          )}
          <button
            type="button"
            className="link-button"
            onClick={() => setDialog({ open: true, project: null })}
          >
            ＋ 新建领域
          </button>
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
                onClick={() => selectTab(item.key)}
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
            {tab === 'sources' &&
              (project === ALL_PROJECTS ? (
                <p className="empty">
                  源文件按领域归属：请先在右上角把「全部领域」换成某个领域。
                </p>
              ) : (
                <SourcePanel project={project} />
              ))}
            {tab === 'search' && <SearchPanel project={project} onOpen={openPage} />}
            {tab === 'ingest' &&
              (project === ALL_PROJECTS ? (
                <p className="empty">
                  导入必须落到具体领域：请先在右上角把「全部领域」换成某个领域，或新建一个领域。
                </p>
              ) : (
                <IngestPanel project={project} onChanged={loadPages} />
              ))}
            {tab === 'graph' && renderGraph((data) => <GraphNodeList graph={data} onOpen={openPage} />)}
            {tab === 'stats' && renderStats((data) => <StatsRankList stats={data} onOpen={openPage} />)}
          </div>
        </aside>

        <section className="col col-center">
          {centerView === 'graph' ? (
            renderGraph((data) => <GraphCanvas graph={data} onOpen={openPage} />)
          ) : centerView === 'stats' ? (
            renderStats((data) => <DashboardPanel stats={data} onOpen={openPage} />)
          ) : (
            <PageView
              page={page}
              pages={pages}
              loading={pageLoading}
              error={pageError}
              projectName={pageProject}
              // 页面内的互链留在本页所属领域内跳转：跨领域视图下页面列表混着多个领域
              onOpen={(path) => openPage(path, pageProject)}
              // 只有从别的页面跳过来才给得出「上一页」，直接进第一页时没有返回入口
              backPath={history.length > 0 ? history[history.length - 1].path : null}
              onBack={goBack}
            />
          )}
        </section>

        <aside className="col col-right">
          <ChatPanel project={project} pages={pages} onOpen={openPage} />
        </aside>
      </main>

      {dialog.open && (
        <DomainDialog
          project={dialog.project}
          onClose={() => setDialog({ open: false, project: null })}
          onChanged={onDomainChanged}
        />
      )}
    </div>
  )
}