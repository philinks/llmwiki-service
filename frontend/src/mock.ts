/**
 * 开发态 mock 数据：后端未启动时由 src/api.ts 兜底使用，
 * 保证 `npm run dev` 直接可跑，不出现报错页面。
 */

import type {
  Citation,
  GraphData,
  GuidanceDefaults,
  Health,
  JobItem,
  PageContent,
  PageMeta,
  Project,
  ProjectDeleteResult,
  ProjectGuidance,
  ProjectUpdateResult,
  SearchResult,
  SourceItem,
  StatsData,
} from './api'

export function mockHealth(): Health {
  return {
    status: 'ok',
    db: 'mock（未连接后端）',
    llm: { baseUrl: 'http://llm-inference.llm-namespace.svc:8000/v1', chatModel: 'Qwen2.5-72B-Instruct' },
    storage: { rawRoot: '/data/mock/raw/sources', wikiRoot: '/data/mock/wiki' },
    search: { mode: 'keyword+graph', vector: false },
  }
}

/** mock 领域：id 用固定 UUID 形状，避免前端把它当成真实 id 去做其他请求时形态不符。 */
const MOCK_PROJECTS: Project[] = [
  { id: '11111111-1111-4111-8111-111111111111', name: '光通信', pageCount: 9, sourceCount: 3 },
  { id: '22222222-2222-4222-8222-222222222222', name: 'AI 基础设施', pageCount: 0, sourceCount: 0 },
]

export function mockProjects(): Project[] {
  return MOCK_PROJECTS.map((project) => ({ ...project }))
}

export function mockCreateProject(name: string): Project {
  return { id: `mock-${Date.now()}`, name, pageCount: 0, sourceCount: 0 }
}

export function mockUpdateProject(id: string, name?: string): ProjectUpdateResult {
  const known = MOCK_PROJECTS.find((project) => project.id === id)
  return { ok: true, id, name: name ?? known?.name ?? id }
}

export function mockDeleteProject(id: string): ProjectDeleteResult {
  const known = MOCK_PROJECTS.find((project) => project.id === id)
  return { ok: true, name: known?.name ?? id }
}

export function mockProjectGuidance(id: string): ProjectGuidance {
  const known = MOCK_PROJECTS.find((project) => project.id === id)
  const defaults = mockGuidanceDefaults()
  return {
    id,
    name: known?.name ?? id,
    purpose: defaults.purpose,
    schema: defaults.schema,
    // mock 一律视为「用全局默认」，界面上的默认值提示因此可见
    usingDefault: { purpose: true, schema: true },
  }
}

export function mockGuidanceDefaults(): GuidanceDefaults {
  return {
    purpose: '把原始来源编译为可追溯、可人工修订的持久化知识库。',
    schema: '页面类型：concept / entity / source / synthesis / comparison；正文用 [[wikilink]] 互链。',
  }
}

export function mockPages(): PageMeta[] {
  // mock 页面统一归到第一个领域：单领域视图行为不变，切到「全部领域」时分组也不会落空
  return PAGES.map((page) => ({
    ...page,
    projectId: MOCK_PROJECTS[0]?.id ?? null,
    projectName: MOCK_PROJECTS[0]?.name ?? null,
  }))
}

interface MockPageSeed {
  id: string
  path: string
  type: string
  title: string
  updatedAt: string
  frontmatter: Record<string, unknown>
  body: string
  source?: { id: string; path: string }
}

const PAGES: MockPageSeed[] = [
  {
    id: 'page-index',
    path: 'index.md',
    type: 'overview',
    title: '内容目录',
    updatedAt: '2026-09-10T08:30:00Z',
    frontmatter: { type: 'overview', title: '内容目录', tags: ['index'] },
    body: [
      '# 内容目录',
      '',
      '本 wiki 由 ingest worker 依据 raw/sources 增量生成，保持 Obsidian 兼容。',
      '',
      '## 概念',
      '',
      '- [[概念：持久化知识库]]',
      '- [[概念：检索增强生成]]',
      '- [[概念：四信号关联度]]',
      '',
      '## 实体与来源',
      '',
      '- [[LLM Wiki]]',
      '- [[sources/2024-annual-report]]',
      '',
      '## 分析与对比',
      '',
      '- [[synthesis/rag-vs-wiki]]',
      '- [[comparisons/关键词检索与向量检索]]',
      '',
    ].join('\n'),
  },
  {
    id: 'page-overview',
    path: 'overview.md',
    type: 'overview',
    title: '全局摘要',
    updatedAt: '2026-09-12T09:05:00Z',
    frontmatter: { type: 'overview', title: '全局摘要', tags: ['overview'] },
    body: [
      '# 全局摘要',
      '',
      '当前 vault 覆盖 3 个来源、9 个页面，主要围绕「知识编译一次、随来源更新」这一模式展开。',
      '',
      '与 RAG 的差异参见 [[synthesis/rag-vs-wiki]]，关联度计算参见 [[概念：四信号关联度]]。',
      '',
      '## 待审阅',
      '',
      '- [[comparisons/关键词检索与向量检索]] 中仍有未决结论。',
      '',
    ].join('\n'),
  },
  {
    id: 'page-llm-wiki',
    path: 'entities/llm-wiki.md',
    type: 'entity',
    title: 'LLM Wiki',
    updatedAt: '2026-09-11T02:20:00Z',
    frontmatter: {
      type: 'entity',
      title: 'LLM Wiki',
      tags: ['llm', 'wiki', 'karpathy'],
      source: 'raw/sources/default/karpathy-llm-wiki.md',
    },
    body: [
      '# LLM Wiki',
      '',
      '一种将「阅读—编译—维护」交给 LLM 的持久化知识库模式，核心是三层结构：',
      '不可变原始来源、LLM 生成的 Markdown wiki、以及约束写入的 schema。',
      '',
      '与 [[概念：检索增强生成]] 的区别在于：知识被编译一次并持续维护，而不是每次查询现场推理。',
      '',
      '来源：[[sources/2024-annual-report]]',
      '',
    ].join('\n'),
    source: { id: 'src-1', path: 'raw/sources/default/karpathy-llm-wiki.md' },
  },
  {
    id: 'page-persist',
    path: 'concepts/持久化知识库.md',
    type: 'concept',
    title: '持久化知识库',
    updatedAt: '2026-09-11T03:00:00Z',
    frontmatter: { type: 'concept', title: '持久化知识库', tags: ['wiki', 'memory'] },
    body: [
      '# 持久化知识库',
      '',
      '把模型产出的结论落盘为可版本管理、可人工修订的文件，从而跨会话保留状态。',
      '',
      '实现载体通常是带 YAML frontmatter 与 [[wikilink]] 的 Markdown，例如 [[entities/llm-wiki]]。',
      '',
      '与 RAG 的对比参见 [[synthesis/rag-vs-wiki]]。',
      '',
    ].join('\n'),
  },
  {
    id: 'page-rag',
    path: 'concepts/检索增强生成.md',
    type: 'concept',
    title: '检索增强生成',
    updatedAt: '2026-09-11T03:12:00Z',
    frontmatter: { type: 'concept', title: '检索增强生成', tags: ['llm', 'rag'] },
    body: [
      '# 检索增强生成',
      '',
      'RAG 在查询时切分文档、做向量检索，再把候选片段拼进提示词。',
      '',
      '优点是无须预编译；缺点是无状态累积、跨会话遗忘、难以发现来源之间的矛盾。',
      '',
      '第一版检索不使用向量，仅关键词 + 图谱，参见 [[comparisons/关键词检索与向量检索]]。',
      '',
    ].join('\n'),
  },
  {
    id: 'page-relevance',
    path: 'concepts/四信号关联度.md',
    type: 'concept',
    title: '四信号关联度',
    updatedAt: '2026-09-12T06:40:00Z',
    frontmatter: { type: 'concept', title: '四信号关联度', tags: ['graph', 'relevance'] },
    body: [
      '# 四信号关联度',
      '',
      'score = 3.0 × directLink + 4.0 × sourceOverlap + 1.5 × adamicAdar + 1.0 × typeAffinity',
      '',
      '其中 sourceOverlap（共享同一原始来源）权重最高，体现「来源追溯 > 显式引用」的设计取向。',
      '',
      '相关：[[entities/llm-wiki]]、[[概念：持久化知识库]]',
      '',
    ].join('\n'),
  },
  {
    id: 'page-source-annual',
    path: 'sources/2024-annual-report.md',
    type: 'source',
    title: '2024 年度报告（来源摘要）',
    updatedAt: '2026-09-09T10:00:00Z',
    frontmatter: {
      type: 'source',
      title: '2024 年度报告（来源摘要）',
      source: 'raw/sources/default/2024-annual-report.pdf',
      tags: ['source', 'report'],
    },
    body: [
      '# 2024 年度报告（来源摘要）',
      '',
      '该来源为只读原始材料，ingest 后产出 [[entities/llm-wiki]]、[[概念：持久化知识库]] 等页面。',
      '',
      '原文路径：raw/sources/default/2024-annual-report.pdf',
      '',
    ].join('\n'),
    source: { id: 'src-1', path: 'raw/sources/default/2024-annual-report.pdf' },
  },
  {
    id: 'page-synthesis',
    path: 'synthesis/rag-vs-wiki.md',
    type: 'synthesis',
    title: 'RAG 与 Wiki 的取舍',
    updatedAt: '2026-09-13T01:15:00Z',
    frontmatter: { type: 'synthesis', title: 'RAG 与 Wiki 的取舍', tags: ['synthesis', 'rag', 'wiki'] },
    body: [
      '# RAG 与 Wiki 的取舍',
      '',
      '两者并非互斥：wiki 负责沉淀与互链，RAG 负责广覆盖召回。',
      '',
      '在本项目中，wiki 侧使用关键词 + 图谱（[[概念：四信号关联度]]）召回，暂不引入向量。',
      '',
      '相关页面：[[概念：检索增强生成]]、[[entities/llm-wiki]]',
      '',
    ].join('\n'),
  },
  {
    id: 'page-comparison',
    path: 'comparisons/关键词检索与向量检索.md',
    type: 'comparison',
    title: '关键词检索与向量检索',
    updatedAt: '2026-09-13T02:30:00Z',
    frontmatter: { type: 'comparison', title: '关键词检索与向量检索', tags: ['search', 'vector'] },
    body: [
      '# 关键词检索与向量检索',
      '',
      '| 维度 | 关键词 | 向量 |',
      '| --- | --- | --- |',
      '| 部署成本 | 低（DB 全文索引） | 高（embedding + 向量库） |',
      '| 语义召回 | 弱 | 强 |',
      '',
      '第一版选择关键词，配合 [[概念：四信号关联度]] 做邻域重排。',
      '',
    ].join('\n'),
  },
]

function seedByPath(path: string): MockPageSeed {
  return (
    PAGES.find((page) => page.path === path) ??
    PAGES.find((page) => page.path === `${path}.md`) ?? {
      id: `page-${path}`,
      path,
      type: 'concept',
      title: path,
      updatedAt: new Date().toISOString(),
      frontmatter: { type: 'concept', title: path, tags: ['mock'] },
      body: `# ${path}\n\n该页面来自 mock 数据，仅用于本地无后端时预览。\n`,
    }
  )
}

export function mockPageContent(path: string): PageContent {
  const seed = seedByPath(path)
  const related = PAGES.filter(
    (page) => page.id !== seed.id && (page.type === seed.type || page.path.startsWith('concepts/')),
  )
    .slice(0, 3)
    .map((page) => ({ id: page.id, path: page.path, title: page.title, score: 6.5 }))
  const incoming = PAGES.filter(
    (page) =>
      page.id !== seed.id && (page.body.includes(seed.path) || page.body.includes(seed.title)),
  )
    .slice(0, 4)
    .map((page) => ({ id: page.id, path: page.path, title: page.title }))

  return {
    id: seed.id,
    path: seed.path,
    type: seed.type,
    title: seed.title,
    frontmatter: seed.frontmatter,
    body: seed.body,
    source: seed.source ?? null,
    related,
    incoming,
  }
}

const GRAPH_EDGES: Array<[string, string]> = [
  ['page-index', 'page-overview'],
  ['page-index', 'page-llm-wiki'],
  ['page-index', 'page-persist'],
  ['page-index', 'page-rag'],
  ['page-index', 'page-relevance'],
  ['page-llm-wiki', 'page-persist'],
  ['page-llm-wiki', 'page-source-annual'],
  ['page-persist', 'page-synthesis'],
  ['page-rag', 'page-comparison'],
  ['page-rag', 'page-synthesis'],
  ['page-relevance', 'page-comparison'],
  ['page-synthesis', 'page-comparison'],
  ['page-source-annual', 'page-overview'],
]

const COMMUNITIES: Record<string, number> = {
  'page-index': 0,
  'page-overview': 0,
  'page-llm-wiki': 1,
  'page-persist': 1,
  'page-source-annual': 1,
  'page-rag': 2,
  'page-relevance': 2,
  'page-synthesis': 2,
  'page-comparison': 2,
}

export function mockGraph(): GraphData {
  return {
    nodes: PAGES.map((page) => ({
      id: page.id,
      path: page.path,
      type: page.type,
      title: page.title,
      community: COMMUNITIES[page.id] ?? 0,
      sourceId: page.source?.id ?? null,
      sourcePath: page.source?.path ?? null,
      projectId: MOCK_PROJECTS[0]?.id ?? null,
      projectName: MOCK_PROJECTS[0]?.name ?? null,
    })),
    edges: GRAPH_EDGES.map(([from, to]) => ({ from, to })),
  }
}

/** 统计 mock：直接由 PAGES / GRAPH_EDGES / mockSources 现算，口径与其余 mock 保持一致。 */
export function mockStats(): StatsData {
  const indeg = new Map<string, number>()
  const outdeg = new Map<string, number>()
  for (const [from, to] of GRAPH_EDGES) {
    outdeg.set(from, (outdeg.get(from) ?? 0) + 1)
    indeg.set(to, (indeg.get(to) ?? 0) + 1)
  }

  const byType = new Map<string, number>()
  for (const page of PAGES) byType.set(page.type, (byType.get(page.type) ?? 0) + 1)

  const sources = mockSources()
  const byDocType = new Map<string, number>()
  const byStatus = new Map<string, number>()
  for (const source of sources) {
    byDocType.set(source.docType, (byDocType.get(source.docType) ?? 0) + 1)
    byStatus.set(source.status, (byStatus.get(source.status) ?? 0) + 1)
  }

  const byJobState = new Map<string, number>()
  for (const job of mockJobs()) byJobState.set(job.state, (byJobState.get(job.state) ?? 0) + 1)

  const growth = new Map<string, number>()
  const sourcePages = new Map<string, number>()
  const sourceTypes = new Map<string, { concept: number; entity: number; other: number }>()
  const sourceInLinks = new Map<string, number>()
  let chars = 0
  for (const page of PAGES) {
    const day = page.updatedAt.slice(0, 10)
    growth.set(day, (growth.get(day) ?? 0) + 1)
    chars += page.body.length
    if (!page.source) continue

    const sid = page.source.id
    sourcePages.set(sid, (sourcePages.get(sid) ?? 0) + 1)
    sourceInLinks.set(sid, (sourceInLinks.get(sid) ?? 0) + (indeg.get(page.id) ?? 0))
    const mix = sourceTypes.get(sid) ?? { concept: 0, entity: 0, other: 0 }
    if (page.type === 'concept') mix.concept += 1
    else if (page.type === 'entity') mix.entity += 1
    else mix.other += 1
    sourceTypes.set(sid, mix)
  }

  // 入链分布分桶，边界与后端 CASE WHEN 保持一致
  const BUCKETS = ['0', '1', '2-3', '4-7', '8-15', '16-31', '32+']
  const bucketOf = (c: number) =>
    c === 0 ? '0' : c === 1 ? '1' : c <= 3 ? '2-3' : c <= 7 ? '4-7' : c <= 15 ? '8-15' : c <= 31 ? '16-31' : '32+'
  const bucketCounts = new Map<string, number>()
  for (const page of PAGES) {
    const key = bucketOf(indeg.get(page.id) ?? 0)
    bucketCounts.set(key, (bucketCounts.get(key) ?? 0) + 1)
  }

  const sourceById = new Map(sources.map((source) => [source.id, source]))

  const domainName = MOCK_PROJECTS[0]?.name ?? null

  return {
    scope: { all: false, projects: MOCK_PROJECTS.map((p) => ({ id: p.id, name: p.name })) },
    totals: {
      pages: PAGES.length,
      links: GRAPH_EDGES.length,
      sources: sources.length,
      orphans: PAGES.filter((page) => (indeg.get(page.id) ?? 0) === 0).length,
      sinks: PAGES.filter((page) => (outdeg.get(page.id) ?? 0) === 0).length,
      avgBodyChars: Math.round(chars / Math.max(1, PAGES.length)),
    },
    topCited: [...PAGES]
      .sort((a, b) => (indeg.get(b.id) ?? 0) - (indeg.get(a.id) ?? 0) || a.path.localeCompare(b.path))
      .map((page) => ({
        id: page.id,
        path: page.path,
        title: page.title,
        type: page.type,
        projectName: domainName,
        inLinks: indeg.get(page.id) ?? 0,
        outLinks: outdeg.get(page.id) ?? 0,
        bodyChars: page.body.length,
      })),
    byType: [...byType].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    byDocType: [...byDocType].map(([docType, count]) => ({ docType, count })),
    bySourceStatus: [...byStatus].map(([status, count]) => ({ status, count })),
    byJobState: [...byJobState].map(([state, count]) => ({ state, count })),
    byProject: MOCK_PROJECTS.map((project) => ({
      id: project.id,
      name: project.name,
      pages: project.pageCount ?? 0,
      sources: project.sourceCount ?? 0,
    })),
    growth: [...growth].map(([day, count]) => ({ day, count })).sort((a, b) => a.day.localeCompare(b.day)),
    topSources: [...sourcePages]
      .map(([id, pages]) => {
        const known = sourceById.get(id)
        return { id, path: known?.path ?? id, docType: known?.docType ?? null, projectName: domainName, pages }
      })
      .sort((a, b) => b.pages - a.pages),
    topConceptSources: [...sourceTypes]
      .filter(([, mix]) => mix.concept > 0)
      .map(([id, mix]) => {
        const known = sourceById.get(id)
        return {
          id,
          path: known?.path ?? id,
          docType: known?.docType ?? null,
          projectName: domainName,
          ...mix,
          pages: sourcePages.get(id) ?? 0,
        }
      })
      .sort((a, b) => b.concept - a.concept || b.pages - a.pages),
    topCitedSources: [...sourceInLinks]
      .map(([id, inLinks]) => {
        const known = sourceById.get(id)
        return {
          id,
          path: known?.path ?? id,
          docType: known?.docType ?? null,
          projectName: domainName,
          inLinks,
          pages: sourcePages.get(id) ?? 0,
        }
      })
      .sort((a, b) => b.inLinks - a.inLinks),
    inLinkBuckets: BUCKETS.map((bucket) => ({ bucket, count: bucketCounts.get(bucket) ?? 0 })),
    // 访问量 mock：用页面序号算一组确定性的次数，保证每次渲染一致、也能看出趋势形态
    ...(() => {
      const VIEW_DAYS = 30
      const today = new Date()
      const pad = (value: number) => String(value).padStart(2, '0')
      const daily = Array.from({ length: VIEW_DAYS }, (_, index) => {
        const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (VIEW_DAYS - 1 - index))
        return {
          day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
          views: (index * 11 + 7) % 37,
        }
      })
      const topPages = PAGES.slice(0, 20)
        .map((page, index) => ({
          path: page.path,
          title: page.title,
          type: page.type,
          projectName: domainName,
          views: Math.max(1, 40 - index * 2),
          today: index % 5,
        }))
        .sort((a, b) => b.views - a.views)
      const windowViews = daily.reduce((sum, point) => sum + point.views, 0)
      return {
        views: {
          days: VIEW_DAYS,
          today: daily[daily.length - 1]?.views ?? 0,
          yesterday: daily[daily.length - 2]?.views ?? 0,
          last7: daily.slice(-7).reduce((sum, point) => sum + point.views, 0),
          window: windowViews,
          total: windowViews * 3,
          pages: topPages.length,
          daily,
          topPages,
        },
      }
    })(),
  }
}

export function mockSearch(q: string, limit = 20): SearchResult {
  const keyword = q.trim().toLowerCase()
  const hits = PAGES.filter((page) => {
    if (!keyword) return false
    return (
      page.title.toLowerCase().includes(keyword) ||
      page.path.toLowerCase().includes(keyword) ||
      page.body.toLowerCase().includes(keyword)
    )
  })
    .slice(0, limit)
    .map((page) => ({
      id: page.id,
      path: page.path,
      type: page.type,
      title: page.title,
      snippet: snippetOf(page.body, keyword),
      score: page.title.toLowerCase().includes(keyword) ? 9.4 : 5.2,
    }))

  return {
    hits,
    related: PAGES.filter((page) => page.type === 'concept')
      .slice(0, 3)
      .map((page) => ({ id: page.id, path: page.path, title: page.title, score: 4.1 })),
  }
}

function snippetOf(body: string, keyword: string): string {
  const lines = body.split('\n').filter((line) => line.trim() && !line.startsWith('#'))
  const hit = lines.find((line) => line.toLowerCase().includes(keyword))
  return (hit ?? lines[0] ?? '').trim().slice(0, 120)
}

export function mockSources(): SourceItem[] {
  return [
    {
      id: 'src-1',
      path: 'raw/sources/default/2024-annual-report.pdf',
      docType: 'pdf',
      status: 'done',
      sizeBytes: 2483200,
      createdAt: '2026-09-09T09:40:00Z',
    },
    {
      id: 'src-2',
      path: 'raw/sources/default/karpathy-llm-wiki.md',
      docType: 'md',
      status: 'done',
      sizeBytes: 18400,
      createdAt: '2026-09-11T02:05:00Z',
    },
    {
      id: 'src-3',
      path: 'raw/sources/default/design-principles.md',
      docType: 'md',
      status: 'ingesting',
      sizeBytes: 9200,
      originUrl: 'https://www.ruanyifeng.com/blog/2024/01/weekly-issue-286.html',
      createdAt: '2026-09-14T07:20:00Z',
    },
  ]
}

export function mockJobs(): JobItem[] {
  return [
    {
      id: '1001',
      sourceId: 'src-3',
      state: 'running',
      retries: 0,
      progress: 45,
      message: '第 1 步 CoT：分析来源主题与实体',
      error: null,
      sourcePath: 'raw/sources/default/design-principles.md',
      updatedAt: '2026-09-14T07:24:00Z',
    },
    {
      id: '1000',
      sourceId: 'src-1',
      state: 'failed',
      retries: 1,
      progress: 62,
      message: '生成 wiki 页时流被截断',
      error: 'LLM 响应超时（timeout_sec=300），已保留原始流',
      sourcePath: 'raw/sources/default/2024-annual-report.pdf',
      updatedAt: '2026-09-13T15:02:00Z',
    },
    {
      id: '999',
      sourceId: 'src-2',
      state: 'done',
      retries: 0,
      progress: 100,
      message: '已生成 4 个页面并更新图谱',
      error: null,
      sourcePath: 'raw/sources/default/karpathy-llm-wiki.md',
      updatedAt: '2026-09-11T02:12:00Z',
    },
  ]
}

export function mockUploadResult(fileName: string, path?: string): {
  sourceId: string
  jobId: string
  path: string
} {
  const stamp = Date.now()
  return {
    sourceId: `src-mock-${stamp}`,
    jobId: `job-mock-${stamp}`,
    path: path || `raw/sources/default/${fileName}`,
  }
}

export function mockImportResult(url: string, path?: string): {
  sourceId: string
  jobId: string
  path: string
  title: string
  url: string
} {
  const stamp = Date.now()
  const host = (() => {
    try {
      return new URL(url).hostname
    } catch {
      return 'example.com'
    }
  })()
  return {
    sourceId: `src-mock-${stamp}`,
    jobId: `job-mock-${stamp}`,
    path: path || `url/${host}/mock-article.md`,
    title: '（mock）抓取到的文章标题',
    url,
  }
}

export function mockRetryResult(): { ok: boolean } {
  return { ok: true }
}

export function mockChat(question: string): { citations: Citation[]; text: string } {
  const citations: Citation[] = [
    { id: 'page-llm-wiki', path: 'entities/llm-wiki.md', title: 'LLM Wiki' },
    { id: 'page-persist', path: 'concepts/持久化知识库.md', title: '持久化知识库' },
    { id: 'page-rag', path: 'concepts/检索增强生成.md', title: '检索增强生成' },
    { id: 'page-synthesis', path: 'synthesis/rag-vs-wiki.md', title: 'RAG 与 Wiki 的取舍' },
  ]
  const text =
    `（mock 回答）针对「${question}」，从当前 wiki 中共召回 ${citations.length} 个相关页面。\n\n` +
    'LLM Wiki 把知识「编译一次」并持续维护：原始来源保持只读不可变，LLM 在其上生成带 ' +
    '[[wikilink]] 与 YAML frontmatter 的 Markdown 页面，因此结论可以跨会话累积、可人工修订、可回溯到来源。\n\n' +
    '与之相对，检索增强生成在每次查询时重新切分与检索，语义召回更强但状态无累积。' +
    '本项目的第一版采用关键词检索 + 四信号图谱重排，暂不引入向量索引。\n\n' +
    '上述内容为本地 mock 数据，连接后端后会基于真实 wiki 页面流式生成并附带引用。'
  return { citations, text }
}