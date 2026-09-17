import type { PageMeta } from '../api'

interface KnowledgeTreeProps {
  pages: PageMeta[]
  selectedPath: string | null
  onSelect: (path: string) => void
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

export default function KnowledgeTree({ pages, selectedPath, onSelect }: KnowledgeTreeProps) {
  if (pages.length === 0) {
    return <p className="empty">暂无页面，先在「导入」面板上传来源并等待 ingest 完成。</p>
  }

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
    <div className="tree">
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
                    onClick={() => onSelect(page.path)}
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
    </div>
  )
}