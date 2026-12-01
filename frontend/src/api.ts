/**
 * 后端 API 封装。
 *
 * - 所有请求统一走 request()，便于集中处理错误与 mock 兜底。
 * - 开发态（import.meta.env.DEV）或 VITE_MOCK=true 时，若后端不可达
 *   （网络错误或 5xx），自动回退到 src/mock.ts 的示例数据，并通过
 *   subscribeMock 把「当前为 mock 数据」的状态暴露给 UI。
 * - 任意一次请求成功即视为后端已恢复，状态复位。
 */

import {
  mockChat,
  mockCreateProject,
  mockDeleteProject,
  mockGraph,
  mockGuidanceDefaults,
  mockHealth,
  mockImportResult,
  mockJobs,
  mockPageContent,
  mockPages,
  mockProjectGuidance,
  mockProjects,
  mockRetryResult,
  mockSearch,
  mockSources,
  mockStats,
  mockUpdateProject,
  mockUploadResult,
} from './mock'

/* ------------------------------- 类型定义 ------------------------------- */

export interface Health {
  status: string
  db: string
  llm: { baseUrl: string; chatModel: string }
  // 注意：后端返回的是对象，不是字符串。此前这里误声明为 string，
  // 而 mock 恰好在开发态返回字符串，于是 App.tsx 里直接渲染对象时只在
  // 真实后端下才炸（React error #31：对象不能作为子节点）。
  storage: { rawRoot: string; wikiRoot: string }
  search: { mode: string; vector: boolean }
}

/** 领域 = 项目：一个领域一份知识库，页面/来源/图谱/问答全部按领域隔离。 */
export interface Project {
  id: string
  name: string
  pageCount?: number
  sourceCount?: number
}

/** 「全部领域」的保留标识：搜索/图谱/问答支持跨领域。 */
export const ALL_PROJECTS = '*'

/** 某个领域生效的 guidance；领域自身留空时回退全局默认值。 */
export interface ProjectGuidance {
  id: string
  name: string
  purpose: string
  schema: string
  usingDefault: { purpose: boolean; schema: boolean }
}

export interface GuidanceDefaults {
  purpose: string
  schema: string
}

export interface ProjectUpdateResult {
  ok: boolean
  id: string
  name: string
}

export interface ProjectDeleteResult {
  ok: boolean
  name: string
}

export interface PageMeta {
  id: string
  path: string
  type: string
  title: string
  updatedAt: string
  // 跨领域视图下标记归属，前端据此按领域分组并跳到正确的领域打开
  projectId?: string | null
  projectName?: string | null
}

export interface SourceRef {
  id: string
  path: string
}

export interface RelatedPage {
  id: string
  path: string
  title: string
  score?: number
  projectName?: string | null
}

export interface IncomingPage {
  id: string
  path: string
  title: string
}

export interface PageContent {
  id: string
  path: string
  type: string
  title: string
  frontmatter: Record<string, unknown>
  body: string
  source: SourceRef | null
  related: RelatedPage[]
  incoming: IncomingPage[]
}

export interface GraphNode {
  id: string
  path: string
  type: string
  title: string
  community: number
  // 来源文档：画布按它分簇（同一份来源产出的页面聚成一团），sourcePath 用作簇标签。
  // 老后端不返回这两个字段，故可选。
  sourceId?: string | null
  sourcePath?: string | null
  // 所属领域：跨领域视图下作为一级分簇（比来源簇大一层）
  projectId?: string | null
  projectName?: string | null
}

export interface GraphEdge {
  from: string
  to: string
}

export interface GraphData {
  nodes: GraphNode[]
  edges: GraphEdge[]
}

/* ------------------------------ 统计（Dashboard） ----------------------------- */

export interface StatsTotals {
  pages: number
  links: number
  sources: number
  /** 零入链页面数：没有被任何页面引用的「孤岛」 */
  orphans: number
  /** 零出链页面数：不引用任何页面的「叶子」 */
  sinks: number
  /** 平均正文字数（字符） */
  avgBodyChars: number
}

export interface StatsTopPage {
  id: string
  path: string
  title: string | null
  type: string | null
  projectName?: string | null
  inLinks: number
  outLinks: number
  bodyChars: number
}

export interface StatsTypeCount {
  type: string
  count: number
}

export interface StatsDocTypeCount {
  docType: string
  count: number
}

export interface StatsStatusCount {
  status: string
  count: number
}

export interface StatsJobStateCount {
  state: string
  count: number
}

export interface StatsProjectCount {
  id: string
  name: string
  pages: number
  sources: number
}

export interface StatsGrowthPoint {
  /** YYYY-MM-DD（北京时间） */
  day: string
  count: number
}

export interface StatsTopSource {
  id: string
  path: string
  docType: string | null
  projectName?: string | null
  pages: number
}

/** 来源的页面类型构成：一份来源产出了多少 concept / entity / 其他页面。 */
export interface StatsConceptSource {
  id: string
  path: string
  docType: string | null
  projectName?: string | null
  concept: number
  entity: number
  other: number
  pages: number
}

/** 来源的知识被引用程度：它产出的所有页面累计收到多少入链。 */
export interface StatsCitedSource {
  id: string
  path: string
  docType: string | null
  projectName?: string | null
  inLinks: number
  pages: number
}

/** 入链分布分桶：bucket 是区间标签（'0' / '1' / '2-3' / … / '32+'），后端已按区间升序返回。 */
export interface StatsBucket {
  bucket: string
  count: number
}

/** 某天的访问量（北京时间自然日）。 */
export interface StatsViewPoint {
  /** YYYY-MM-DD（北京时间） */
  day: string
  views: number
}

/** 词条访问排行的一行。 */
export interface StatsViewPage {
  path: string
  title: string | null
  type: string | null
  projectName?: string | null
  /** 统计窗口内被打开的次数 */
  views: number
  /** 其中今天的次数 */
  today: number
}

/**
 * 访问量统计：整体（按天）+ 词条（排行）。
 * 口径是「页面被打开一次」，由 POST /api/pages/view 累加。
 */
export interface StatsViews {
  /** 统计窗口（天），与页面更新趋势一致 */
  days: number
  today: number
  yesterday: number
  last7: number
  /** 窗口内合计 */
  window: number
  /** 全部历史合计 */
  total: number
  /** 有过访问的页面数（全部历史） */
  pages: number
  daily: StatsViewPoint[]
  topPages: StatsViewPage[]
}

export interface StatsData {
  scope: { all: boolean; projects: Array<{ id: string; name: string }> }
  totals: StatsTotals
  topCited: StatsTopPage[]
  byType: StatsTypeCount[]
  byDocType: StatsDocTypeCount[]
  bySourceStatus: StatsStatusCount[]
  byJobState: StatsJobStateCount[]
  byProject: StatsProjectCount[]
  growth: StatsGrowthPoint[]
  topSources: StatsTopSource[]
  topConceptSources: StatsConceptSource[]
  topCitedSources: StatsCitedSource[]
  inLinkBuckets: StatsBucket[]
  views: StatsViews
}

export interface SearchHit {
  id: string
  path: string
  type: string
  title: string
  snippet: string
  score: number
  // 跨领域检索时用于标注与跳转；单领域检索后端也会带上
  projectName?: string | null
}

export interface SearchResult {
  hits: SearchHit[]
  related: RelatedPage[]
}

export interface SourceItem {
  id: string
  path: string
  docType: string
  status: string
  sizeBytes: number
  // 仅「粘贴 URL 导入」的来源有值，前端据此显示可点击的原文链接
  originUrl?: string | null
  createdAt: string
}

export interface JobItem {
  id: string
  sourceId: string
  state: string
  retries: number
  progress: number
  message: string | null
  error: string | null
  sourcePath: string
  updatedAt: string
}

export interface UploadResult {
  sourceId: string
  jobId: string
  path: string
}

export interface UrlImportResult extends UploadResult {
  title: string
  url: string
}

export interface OkResult {
  ok: boolean
}

export interface DeleteJobResult {
  ok: boolean
  path: string
  deletedPages: number
  deletedFiles: number
}

export interface Citation {
  id: string
  path: string
  title: string
  // 跨领域问答时标注引用来自哪个领域
  projectName?: string | null
}

/** POST /api/chat 的 SSE 事件。 */
export type ChatEvent =
  | { type: 'citations'; items: Citation[] }
  | { type: 'reasoning'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'done' }
  | { type: 'error'; message: string }

export interface ChatHandlers {
  onCitations?: (items: Citation[]) => void
  onReasoning?: (text: string) => void
  onDelta?: (text: string) => void
  onDone?: () => void
  onError?: (message: string) => void
}

/* ----------------------------- mock 兜底状态 ---------------------------- */

const MOCK_ALLOWED = import.meta.env.DEV || import.meta.env.VITE_MOCK === 'true'

let mockActive = false
const mockListeners = new Set<(active: boolean) => void>()

export function isMockActive(): boolean {
  return mockActive
}

export function subscribeMock(listener: (active: boolean) => void): () => void {
  mockListeners.add(listener)
  return () => {
    mockListeners.delete(listener)
  }
}

function setMockActive(active: boolean): void {
  if (mockActive === active) return
  mockActive = active
  mockListeners.forEach((listener) => listener(active))
}

/* -------------------------------- 工具函数 ------------------------------ */

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export function errMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function formatTime(value?: string | null): string {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', { hour12: false })
}

export function formatSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`
}

function isNetworkError(error: unknown): boolean {
  // fetch 在网络层失败时抛 TypeError；代理目标不可达时浏览器也是这个错误。
  return error instanceof TypeError
}

/**
 * 读取后端错误体里的 { error: { message } }。
 * 4xx 多半是可解释的业务拒绝（例如 URL 抓取失败的具体原因），
 * 透出后端文案比只显示 HTTP 状态码有用得多。
 */
async function readErrorMessage(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: { message?: string } }
    const message = body?.error?.message
    return typeof message === 'string' && message.trim() !== '' ? message : null
  } catch {
    return null
  }
}

/** 统一请求：失败时按需回退 mock。 */
async function request<T>(url: string, init: RequestInit, fallback: () => T): Promise<T> {
  try {
    const response = await fetch(url, init)
    if (!response.ok) {
      if (response.status >= 500 && MOCK_ALLOWED) {
        setMockActive(true)
        return fallback()
      }
      const message = await readErrorMessage(response)
      throw new ApiError(response.status, message ?? `请求失败：HTTP ${response.status} ${url}`)
    }
    const data = (await response.json()) as T
    if (MOCK_ALLOWED) setMockActive(false)
    return data
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (isNetworkError(error) && MOCK_ALLOWED) {
      setMockActive(true)
      return fallback()
    }
    throw error
  }
}

function apiUrl(path: string, params: Record<string, string | number | undefined> = {}): string {
  const query = new URLSearchParams()
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== '') query.set(key, String(value))
  })
  const suffix = query.toString()
  return suffix ? `${path}?${suffix}` : path
}

/* --------------------------------- REST -------------------------------- */

export function getHealth(): Promise<Health> {
  return request('/api/health', { headers: { Accept: 'application/json' } }, mockHealth)
}

export function getProjects(): Promise<Project[]> {
  return request('/api/projects', { headers: { Accept: 'application/json' } }, mockProjects)
}

/**
 * 新建领域。purpose/schema 留空表示沿用全局默认（由后端回退），不必显式复制一份默认文本。
 * 重名后端返回 409，错误文案会透出到界面。
 */
export function createProject(name: string, purpose?: string, schema?: string): Promise<Project> {
  return request(
    '/api/projects',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, purpose, schema }),
    },
    () => mockCreateProject(name),
  )
}

/** 更新领域：只传需要改的字段；改名不影响磁盘（分区用的是领域 id）。 */
export function updateProject(
  id: string,
  patch: { name?: string; purpose?: string | null; schema?: string | null },
): Promise<ProjectUpdateResult> {
  return request(
    `/api/projects/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
    () => mockUpdateProject(id, patch.name),
  )
}

/** 删除领域：仅空领域可删（有来源或页面后端返回 409）。 */
export function deleteProject(id: string): Promise<ProjectDeleteResult> {
  return request(
    `/api/projects/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
    () => mockDeleteProject(id),
  )
}

/** 某领域生效的 purpose / schema；usingDefault 标记该项是否落在全局默认上。 */
export function getProjectGuidance(id: string): Promise<ProjectGuidance> {
  return request(
    `/api/projects/${encodeURIComponent(id)}/guidance`,
    { headers: { Accept: 'application/json' } },
    () => mockProjectGuidance(id),
  )
}

/** 全局默认 guidance，供「新建领域」表单预填。 */
export function getGuidanceDefaults(): Promise<GuidanceDefaults> {
  return request(
    '/api/projects/defaults',
    { headers: { Accept: 'application/json' } },
    mockGuidanceDefaults,
  )
}

export function getPages(project: string): Promise<PageMeta[]> {
  return request(
    apiUrl('/api/pages', { project }),
    { headers: { Accept: 'application/json' } },
    mockPages,
  )
}

/**
 * 原始来源文件的直链。走浏览器直接打开/下载，不经过 request()：
 * 响应体是文件本身（PDF 等二进制），不是 JSON，也不需要 mock 兜底。
 * 注意「来源追溯」指向的是原文文件，不是 wiki 页——sources.path 不能拿去 getPageContent。
 */
export function sourceFileUrl(sourceId: string): string {
  return `/api/sources/${encodeURIComponent(sourceId)}/file`
}

export function getPageContent(project: string, path: string): Promise<PageContent> {
  return request(
    apiUrl('/api/pages/content', { project, path }),
    { headers: { Accept: 'application/json' } },
    () => mockPageContent(path),
  )
}

export function getGraph(project: string): Promise<GraphData> {
  return request(
    apiUrl('/api/graph', { project }),
    { headers: { Accept: 'application/json' } },
    mockGraph,
  )
}

/** 知识库统计：引用排名、类型/来源/任务分布、更新趋势等，供 Dashboard 展示。 */
export function getStats(project: string): Promise<StatsData> {
  return request(
    apiUrl('/api/stats', { project }),
    { headers: { Accept: 'application/json' } },
    mockStats,
  )
}

/**
 * 记录一次词条访问（按天累加）。
 *
 * 刻意不走 request()：这是纯埋点，失败（后端旧版本没有该接口、网络抖动、页面已删）
 * 都不该弹错、也不该把界面切到 mock，所以这里吞掉一切异常，且不返回 Promise。
 * 只在打开「具体领域」的页面时记录：跨领域视图下无法确定归属，后端也会 400。
 */
export function recordPageView(project: string, path: string): void {
  if (project === '' || project === ALL_PROJECTS) return
  void fetch('/api/pages/view', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project, path }),
    keepalive: true,
  }).catch(() => undefined)
}

export function search(project: string, q: string, limit = 20): Promise<SearchResult> {
  return request(
    apiUrl('/api/search', { project, q, limit }),
    { headers: { Accept: 'application/json' } },
    () => mockSearch(q, limit),
  )
}

/**
 * 来源文件列表。limit 不传时用后端默认（100）；「源文件」列表会传一个大值把整个领域一次取全。
 */
export function getSources(project: string, limit?: number): Promise<SourceItem[]> {
  return request(
    apiUrl('/api/sources', { project, limit }),
    { headers: { Accept: 'application/json' } },
    mockSources,
  )
}

export function getJobs(project: string): Promise<JobItem[]> {
  return request(
    apiUrl('/api/jobs', { project }),
    { headers: { Accept: 'application/json' } },
    mockJobs,
  )
}

export function uploadSource(file: File, project: string, path?: string): Promise<UploadResult> {
  const form = new FormData()
  form.append('file', file)
  form.append('project', project)
  if (path) form.append('path', path)
  return request('/api/sources', { method: 'POST', body: form }, () =>
    mockUploadResult(file.name, path),
  )
}

/** 粘贴文章 URL 导入：由后端抓取网页、转 Markdown 后走同一条 ingest 链路。 */
export function importSourceUrl(url: string, project: string, path?: string): Promise<UrlImportResult> {
  return request(
    '/api/sources/url',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, project, path }),
    },
    () => mockImportResult(url, path),
  )
}

export function retryJob(id: string): Promise<OkResult> {
  return request(`/api/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' }, mockRetryResult)
}

export function cancelJob(id: string): Promise<OkResult> {
  return request(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }, mockRetryResult)
}

/**
 * 删除任务：后端会连同该来源、该来源产出的全部 wiki 页面及磁盘文件一起删除，不可恢复。
 * 仅终态（已完成/失败/已取消）任务可删，处理中或排队中会返回 409。
 */
export function deleteJob(id: string): Promise<DeleteJobResult> {
  return request(
    `/api/jobs/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
    () => ({ ok: true, path: '', deletedPages: 0, deletedFiles: 0 }),
  )
}

/* ------------------------------ SSE 聊天 ------------------------------- */

const MOCK_DELTA_INTERVAL_MS = 30

function dispatch(event: ChatEvent, handlers: ChatHandlers): void {
  switch (event.type) {
    case 'citations':
      handlers.onCitations?.(Array.isArray(event.items) ? event.items : [])
      break
    case 'reasoning':
      // 推理模型的思考过程：只用于展示「还在思考」，不进入正式回答正文
      if (typeof event.text === 'string' && event.text) handlers.onReasoning?.(event.text)
      break
    case 'delta':
      if (typeof event.text === 'string' && event.text) handlers.onDelta?.(event.text)
      break
    case 'done':
      handlers.onDone?.()
      break
    case 'error':
      handlers.onError?.(event.message || '生成失败')
      break
    default:
      break
  }
}

/** 从单个 SSE 事件块（以空行分隔）解析 data: 载荷。 */
function parseEventBlock(block: string): ChatEvent | null {
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith('data:')) continue
    dataLines.push(trimmed.slice('data:'.length).trimStart())
  }
  if (dataLines.length === 0) return null
  const raw = dataLines.join('\n').trim()
  if (!raw) return null
  if (raw === '[DONE]') return { type: 'done' }
  try {
    return JSON.parse(raw) as ChatEvent
  } catch {
    return null
  }
}

/** 手动解析 SSE（POST 请求无法使用 EventSource）。 */
async function readSSE(
  body: ReadableStream<Uint8Array>,
  handlers: ChatHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let doneSeen = false

  const consume = (chunk: string) => {
    let index = chunk.indexOf('\n\n')
    while (index >= 0) {
      const block = chunk.slice(0, index)
      chunk = chunk.slice(index + 2)
      const event = parseEventBlock(block)
      if (event) {
        if (event.type === 'done') doneSeen = true
        dispatch(event, handlers)
      }
      index = chunk.indexOf('\n\n')
    }
    return chunk
  }

  try {
    for (;;) {
      if (signal?.aborted) return
      const { done, value } = await reader.read()
      if (done) break
      buffer = consume((buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n'))
    }
    const tail = parseEventBlock(buffer)
    if (tail) {
      if (tail.type === 'done') doneSeen = true
      dispatch(tail, handlers)
    }
  } finally {
    reader.releaseLock()
  }

  if (!doneSeen) handlers.onDone?.()
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** 后端不可用时，按 ~30ms 逐字输出 mock 回答，模拟流式效果。 */
async function mockChatStream(
  question: string,
  handlers: ChatHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const answer = mockChat(question)
  handlers.onCitations?.(answer.citations)
  await delay(120)
  for (const char of answer.text) {
    if (signal?.aborted) return
    handlers.onDelta?.(char)
    await delay(MOCK_DELTA_INTERVAL_MS)
  }
  handlers.onDone?.()
}

export async function sendChat(
  project: string,
  question: string,
  handlers: ChatHandlers,
  signal?: AbortSignal,
): Promise<void> {
  // 真实请求任何环境下都要发出去；MOCK_ALLOWED 只决定「失败后能否回退 mock」，
  // 不能用来决定「是否请求」——否则生产构建会静默走 mock，答案看着正常但不是 LLM 产的。
  let response: Response | null = null
  try {
    response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ project, question }),
      signal,
    })
  } catch (error) {
    // fetch 本身失败：网络不可达，或 Nginx 反代的目标 api-svc 不可达
    if (!MOCK_ALLOWED || !isNetworkError(error)) throw error
  }

  if (response) {
    if (response.ok && response.body) {
      setMockActive(false)
      // 已经进入流式读取就不再回退 mock：半截真实回答后面接一段 mock 会更难排查
      await readSSE(response.body, handlers, signal)
      return
    }
    // 4xx 是真实业务错误，直接抛；5xx 视为服务不可用，仅开发态允许回退
    if (response.status < 500) {
      throw new ApiError(response.status, `请求失败：HTTP ${response.status} /api/chat`)
    }
    if (!MOCK_ALLOWED) {
      throw new ApiError(response.status, `问答服务不可用：HTTP ${response.status} /api/chat`)
    }
  }

  setMockActive(true)
  await mockChatStream(question, handlers, signal)
}