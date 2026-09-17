import { useMemo, useState } from 'react'
import type { GraphData, GraphNode } from '../api'

/** 节点类型配色，左栏清单的图例与画布共用。 */
const TYPE_COLORS: Record<string, string> = {
  overview: '#2563eb',
  entity: '#0f766e',
  concept: '#7c3aed',
  source: '#b45309',
  synthesis: '#be123c',
  comparison: '#0369a1',
}

const TYPE_LABELS: Record<string, string> = {
  overview: '总览',
  entity: '实体',
  concept: '概念',
  source: '来源',
  synthesis: '综合',
  comparison: '对比',
}

const colorOf = (type: string) => TYPE_COLORS[type] ?? '#475569'
const labelOf = (type: string) => TYPE_LABELS[type] ?? type

// 画布用固定边长：SVG 靠 viewBox 等比缩放到可用空间，画布越大文字反而被缩得越小。
// 之前图谱挤在 320px 的左栏里、560 的画布被缩到约 0.57 倍，才是「太小看不清」的主因。
const CANVAS = 780
const CIRCLE_RADIUS = 320 // 圆周，外围留白给标签
const NODE_RADIUS = 13
// 一个标签横向大约占用这么多像素（10 个汉字 + 左右间距）。
// 圆周上均分给每个节点的弧长不足这个值时，常显标签必然互相压住，改为只在悬停邻域显示。
const LABEL_MAX = 10
const LABEL_BUDGET = 130

function shorten(text: string): string {
  const value = text.trim()
  return value.length > LABEL_MAX ? `${value.slice(0, LABEL_MAX)}…` : value
}

interface Placed {
  node: GraphNode
  x: number
  y: number
}

/** 等距圆环布局：按索引均分圆周，不引入图布局库。 */
function layout(nodes: GraphNode[]): Placed[] {
  const center = CANVAS / 2
  const total = Math.max(1, nodes.length)
  return nodes.map((node, index) => {
    const angle = (2 * Math.PI * index) / total - Math.PI / 2
    return {
      node,
      x: center + CIRCLE_RADIUS * Math.cos(angle),
      y: center + CIRCLE_RADIUS * Math.sin(angle),
    }
  })
}

/** 全幅图谱：点节点打开对应页面，悬停高亮该节点与其直接邻居。 */
export function GraphCanvas({ graph, onOpen }: { graph: GraphData; onOpen: (path: string) => void }) {
  const [hovered, setHovered] = useState<string | null>(null)

  const items = useMemo(() => layout(graph.nodes), [graph.nodes])
  const positions = useMemo(() => new Map(items.map((item) => [item.node.id, item])), [items])

  // 边比节点多得多（真实数据 15 节点 76 条边），单靠放大仍难辨：
  // 悬停时只留该节点与其直接邻居，其余淡化。
  const highlighted = useMemo(() => {
    if (hovered === null) return null
    const set = new Set([hovered])
    for (const edge of graph.edges) {
      if (edge.from === hovered) set.add(edge.to)
      else if (edge.to === hovered) set.add(edge.from)
    }
    return set
  }, [hovered, graph.edges])

  const hoveredNode = hovered === null ? null : graph.nodes.find((node) => node.id === hovered) ?? null
  const communities = new Set(graph.nodes.map((node) => node.community)).size
  const tone = (id: string) => (highlighted === null ? '' : highlighted.has(id) ? ' is-active' : ' is-dim')
  const edgeTone = (from: string, to: string) =>
    highlighted === null ? '' : from === hovered || to === hovered ? ' is-active' : ' is-dim'

  // 节点少时常显全部标签；节点多了常显只会叠成一团，改为只显示悬停邻域的名字
  const arcPerNode = (2 * Math.PI * CIRCLE_RADIUS) / Math.max(1, graph.nodes.length)
  const labelsAlways = arcPerNode >= LABEL_BUDGET
  const showLabel = (id: string) => labelsAlways || (highlighted !== null && highlighted.has(id))

  return (
    <div className="graph">
      <div className="graph-head">
        <span className="muted">
          {graph.nodes.length} 个节点 · {graph.edges.length} 条边 · {communities} 个社区
        </span>
        <span className="graph-hover muted">
          {hoveredNode
            ? `${hoveredNode.title}（${hoveredNode.path}）`
            : labelsAlways
              ? '点击节点打开对应页面，悬停可高亮其邻居'
              : '节点较多，已隐藏常显标签：悬停可显示名称与其邻居，点击节点打开页面'}
        </span>
      </div>

      <svg viewBox={`0 0 ${CANVAS} ${CANVAS}`} className="graph-svg" role="img" aria-label="知识图谱">
        {graph.edges.map((edge, index) => {
          const from = positions.get(edge.from)
          const to = positions.get(edge.to)
          if (!from || !to) return null
          return (
            <line
              key={index}
              className={`graph-edge${edgeTone(edge.from, edge.to)}`}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
            />
          )
        })}
        {items.map(({ node, x, y }) => (
          <g
            key={node.id}
            className={`graph-node${tone(node.id)}`}
            role="button"
            tabIndex={0}
            onMouseEnter={() => setHovered(node.id)}
            onMouseLeave={() => setHovered(null)}
            onFocus={() => setHovered(node.id)}
            onBlur={() => setHovered(null)}
            onClick={() => onOpen(node.path)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onOpen(node.path)
              }
            }}
          >
            <title>{`${node.title}（${node.path}）`}</title>
            <circle cx={x} cy={y} r={NODE_RADIUS} fill={colorOf(node.type)} />
            {showLabel(node.id) && (
              <text x={x} y={y - NODE_RADIUS - 7} textAnchor="middle">
                {shorten(node.title)}
              </text>
            )}
          </g>
        ))}
      </svg>
    </div>
  )
}

/** 左栏节点清单：按类型分组，点击即打开对应页面。 */
export function GraphNodeList({ graph, onOpen }: { graph: GraphData; onOpen: (path: string) => void }) {
  const groups = useMemo(() => {
    const map = new Map<string, GraphNode[]>()
    for (const node of graph.nodes) {
      const key = node.type || 'unknown'
      const list = map.get(key)
      if (list) list.push(node)
      else map.set(key, [node])
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [graph.nodes])

  return (
    <div className="panel-stack">
      {groups.map(([type, nodes]) => (
        <section className="sub-section" key={type}>
          <h3>
            <span className="legend-dot" style={{ background: colorOf(type) }} />
            {labelOf(type)}（{nodes.length}）
          </h3>
          <ul className="link-list">
            {nodes.map((node) => (
              <li key={node.id}>
                <button type="button" className="link-button" onClick={() => onOpen(node.path)}>
                  {node.title || node.path}
                </button>
                <span className="muted">{node.path}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}