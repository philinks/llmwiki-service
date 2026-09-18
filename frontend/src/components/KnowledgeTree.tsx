import type { PageMeta } from '../api'

interface KnowledgeTreeProps {
  pages: PageMeta[]
  selectedPath: string | null
  // 页面上带着所属领域，跨领域视图下要把它一起回传，否则点开会去错的领域找
  onSelect: (path: string, projectName?: string | null) => void
}

const TYPE_ORDER = ['overview', 'entity', 'concept', 'source', 'synthesis', 'comparison', 'query']

const TYPE_LABELS: Record<string, string> = {
  overview: '概览',
  entity: '实体',
  concept: '概念',
  source: '来源',
  synthesis: '综合',
  comparison: '对比',
  query: '问答',
  other: '其它',
}

function typeLabel(type: string): string {
  return TYPE_LABELS[type] ?? type
}

function typeRank(type: string): number {
  const index = TYPE_ORDER.indexOf(type)
  return index === -1 ? TYPE_ORDER.length : index
}

/** 按页面类型分组渲染，单领域与跨领域的领域分组内共用同一套。 */
function TypeGroups({
  pages,
  selectedPath,
  onSelect,
}: {
  pages: PageMeta[]
  selectedPath: string | null
  onSelect: (path: string, projectName?: string | null) => void
}) {
  const groups = new Map<string, PageMeta[]>()
  for (const page of pages) {
    const type = page.type || 'other'
    const list = groups.get(type)
    if (list) list.push(page)
    else groups.set(type, [page])
  }

  const orderedTypes = [...groups.keys()].sort(
    (a, b) => typeRank(a) - typeRank(b) || a.localeCompare(b),
  )

  return (
    <>
      {orderedTypes.map((type) => {
        const list = [...(groups.get(type) ?? [])].sort((a, b) => a.path.localeCompare(b.path))
        return (
          <section className="tree-group" key={type}>
            <h3 className="tree-group-title">
              {typeLabel(type)}
              <span className="tree-count">{list.length}</span>
            </h3>
            <ul className="tree-list">
              {list.map((page) => (
                <li key={page.id}>
                  <button
                    type="button"
                    className={`tree-item${page.path === selectedPath ? ' is-active' : ''}`}
                    onClick={() => onSelect(page.path, page.projectName)}
                    title={page.path}
                  >
                    <span className="tree-item-title">{page.title || page.path}</span>
                    <span className="tree-item-path">{page.path}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )
      })}
    </>
  )
}

export default function KnowledgeTree({ pages, selectedPath, onSelect }: KnowledgeTreeProps) {
  if (pages.length === 0) {
    return <p className="empty">暂无页面，先在「导入」面板上传来源并等待 ingest 完成。</p>
  }

  // 跨领域视图下先按领域分组：不同领域的页面名可以完全相同，摊平后无法分辨来源
  const byProject = new Map<string, PageMeta[]>()
  for (const page of pages) {
    const key = page.projectName ?? ''
    const list = byProject.get(key)
    if (list) list.push(page)
    else byProject.set(key, [page])
  }

  // 只有一个领域时不额外加一层「领域」标题，保持单领域视图的原样
  if (byProject.size <= 1) {
    return (
      <div className="tree">
        <TypeGroups pages={pages} selectedPath={selectedPath} onSelect={onSelect} />
      </div>
    )
  }

  const projects = [...byProject.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  return (
    <div className="tree">
      {projects.map((name) => {
        const list = byProject.get(name) ?? []
        return (
          <section className="tree-domain" key={name || '__unknown__'}>
            <h2 className="tree-domain-title">
              {name || '未标注领域'}
              <span className="tree-count">{list.length}</span>
            </h2>
            <TypeGroups pages={list} selectedPath={selectedPath} onSelect={onSelect} />
          </section>
        )
      })}
    </div>
  )
}