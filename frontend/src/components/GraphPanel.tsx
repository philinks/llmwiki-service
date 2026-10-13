import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { GraphData, GraphEdge, GraphNode } from '../api'

/** 节点类型配色，左栏清单、画布与统计看板共用。 */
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

export const colorOf = (type: string) => TYPE_COLORS[type] ?? '#475569'
export const labelOf = (type: string) => TYPE_LABELS[type] ?? type

// 画布用固定边长：SVG 靠 viewBox 等比缩放到可用空间，画布越大文字反而被缩得越小。
const CANVAS = 1000
/**
 * 节点半径区间：按被引用次数开方映射（圆面积正比于被引用次数，比线性映射更符合「重要性」直觉）。
 * 真实数据 483 节点 / 2779 边，圆一大就只剩线看不清：上限定在 14，
 * 与力导向的理想间距（约 32）拉开比例，枢纽页靠 3.5 倍半径差仍然一眼可辨。
 */
const R_MIN = 4
const R_MAX = 14
/** 力导向是 O(n²)：超过这个规模退回「按来源分簇的静态排布」，避免浏览器卡住。 */
const FORCE_NODE_LIMIT = 600
/** 簇边界在节点半径之外再外扩的距离，避免虚线穿过节点。 */
const CLUSTER_PAD = 14
/** 节点圆之间强制保留的间隙，硬球分离用。 */
const NODE_GAP = 6
/** 归一化时留的边距，给节点标签与簇名用。 */
const EDGE_PADDING = 70
/** 画布可用边长（去掉标签边距后的实际排布区域）。 */
const AVAIL = CANVAS - 2 * EDGE_PADDING
/**
 * 单个来源簇能占的半径预算系数：画布面积 ÷ 簇数 × 该系数开方。
 * 112 个来源簇要在同一张画布上互不重叠，簇大小就必须按「簇数」分预算，
 * 不能只看簇内节点数（3 个节点也给 59 的半径，簇一多必然糊成一片）。
 */
const CLUSTER_BUDGET = 0.9
/** 常显簇名的簇数上限：来源簇有一百多个，全标名字会盖住整张图，其余靠悬停显示。 */
const CLUSTER_LABEL_TOP = 20
/** 节点标签字号（CSS 里的 .graph-node text 必须与它一致，标签避让按此估算） */
const LABEL_FONT = 12
/** 单个字符的估算宽度：汉字约等于字号，西文更窄，取 0.95 折中 */
const LABEL_CHAR_W = LABEL_FONT * 0.95
/** 节点标签截断长度（约 10 个汉字） */
const LABEL_MAX = 10
/** 簇名截断长度（约 16 个汉字） */
const CLUSTER_LABEL_MAX = 16
/** 标签最长时的一半宽度，用于把簇名夹回画布内 */
const CLUSTER_LABEL_HALF = 130
/** 缩放范围与单步倍率 */
const MIN_ZOOM = 0.5
const MAX_ZOOM = 6
const ZOOM_STEP = 1.2
/** 判定「拖动」而非「点击」的位移阈值（客户端像素） */
const DRAG_THRESHOLD = 4

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function shorten(text: string, max: number): string {
  const value = text.trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

const titleOf = (node: GraphNode) => node.title || node.path

/** 搜索命中时最多在图上直接显示多少个名字：命中上百个时全标名字会糊成一片，其余靠高亮看位置。 */
const MAX_SEARCH_LABELS = 60

/**
 * 模糊匹配打分，返回 null 表示不匹配。
 *   1) 连续子串命中（「光模」→「光模块」）：位置越靠前、名字越短得分越高，完全相等再加一档；
 *   2) 否则按子序列命中（「硅光模」→「硅光子模块」）：查询字符须按原顺序出现，跳字越多扣分越多。
 * 只用小写化做归一，中文不受影响；不做拼音/编辑距离，够用且不会把无关节点也拉进来。
 */
function fuzzyScore(text: string, needle: string): number | null {
  const hay = text.toLowerCase()
  const hit = hay.indexOf(needle)
  if (hit >= 0) {
    return 1000 - hit * 2 - Math.min(300, hay.length) + (hay === needle ? 500 : 0)
  }
  let matched = 0
  let first = -1
  let gap = 0
  for (let i = 0; i < hay.length && matched < needle.length; i += 1) {
    if (hay[i] === needle[matched]) {
      if (first < 0) first = i
      matched += 1
    } else if (matched > 0) {
      gap += 1
    }
  }
  if (matched < needle.length) return null
  return 300 - first * 2 - Math.min(200, gap) - Math.min(100, hay.length)
}

/** 字符串 → [0,1) 的确定性伪随机（FNV-1a）。初始散射必须确定性，否则每次刷新布局都会变。 */
function hash01(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 100000) / 100000
}

type Point = { x: number; y: number }

interface Placed {
  node: GraphNode
  x: number
  y: number
  r: number
  /** 二级分簇键：领域 + 来源。同键的页面收成一团（簇心引力按它算） */
  group: string
  /** 一级分簇键：领域。斥力分组与领域边界按它算 */
  domain: string
  /** 入链数（被引用次数） */
  indegree: number
}

interface Cluster {
  key: string
  label: string
  size: number
  /** 簇边界的平滑闭合路径；成员过少时为 null（不画边界） */
  path: string | null
  labelX: number
  labelY: number
  /** 一级领域框：面积更大、线型与配色都与来源框区分 */
  kind: 'domain' | 'source'
}

interface Layout {
  placed: Placed[]
  /** 来源簇（二级） */
  clusters: Cluster[]
  /** 领域框（一级）；只有一个领域时为空数组，不画 */
  domains: Cluster[]
  /** 常显标签的节点 id（已做互斥避让，保证不互相压住） */
  labeledIds: Set<string>
  /** 常显簇名的簇 key（同样做了互斥避让，其余簇名靠悬停显示） */
  clusterLabelIds: Set<string>
  /** 常显标签的包围盒，悬停标签避让时直接复用，免得重算 */
  labelBoxes: Box[]
}

/** 无来源归属的页面（手工页、来源被删的旧数据）单独归为一簇。 */
const NONE_GROUP = '__none__'

/** 无领域归属的节点（老后端数据）归为一域，跨领域视图下显示为「未标注领域」。 */
const NONE_DOMAIN = '__none__'

/** 领域框的外扩距离比来源框更大，形成「大圈套小圈」的两级视觉层次。 */
const DOMAIN_PAD_SCALE = 2.6

/** 空集合常量：没有悬停时不显示任何浮动标签，避免每次渲染都新建一个 Set。 */
const EMPTY_IDS: Set<string> = new Set()

function basename(filePath: string): string {
  const file = filePath.split('/').pop() ?? filePath
  return file.replace(/\.[a-z0-9]+$/i, '')
}

function sourceLabelOf(key: string, members: Placed[]): string {
  if (key === NONE_GROUP) return '未归属来源'
  for (const member of members) {
    const path = member.node.sourcePath
    if (path) return basename(path)
  }
  return '来源文档'
}

function domainLabelOf(key: string, members: Placed[]): string {
  if (key === NONE_DOMAIN) return '未标注领域'
  for (const member of members) {
    const name = member.node.projectName
    if (name) return name
  }
  return '领域'
}

/** Andrew monotone chain：返回逆时针凸包顶点。 */
function convexHull(points: Point[]): Point[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y)
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

  const half = (input: Point[]): Point[] => {
    const out: Point[] = []
    for (const p of input) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop()
      out.push(p)
    }
    out.pop()
    return out
  }

  return [...half(pts), ...half([...pts].reverse())]
}

/** 用二次贝塞尔穿过各边中点，把折线凸包画成柔和的闭合曲线（比纯多边形少些呆板感）。 */
function blobPath(points: Point[]): string {
  const n = points.length
  if (n < 3) return ''
  const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
  const start = mid(points[n - 1], points[0])
  let d = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)}`
  for (let i = 0; i < n; i += 1) {
    const current = points[i]
    const next = points[(i + 1) % n]
    const m = mid(current, next)
    d += ` Q ${current.x.toFixed(1)} ${current.y.toFixed(1)} ${m.x.toFixed(1)} ${m.y.toFixed(1)}`
  }
  return `${d} Z`
}

/**
 * Fruchterman-Reingold 风格力导向：全局斥力 + 边引力 + 簇心/向心引力，温度线性退火。
 * 完全确定性（初始位置与重合拆解都不依赖 Math.random），同一份数据每次渲染结果一致。
 */
function relax(placed: Placed[], edges: GraphData['edges'], ids: Set<string>): void {
  const n = placed.length
  const center = CANVAS / 2
  const k = Math.sqrt((CANVAS * CANVAS * 0.5) / n)
  const iterations = n <= 120 ? 300 : n <= 300 ? 180 : 60

  const index = new Map(placed.map((p, i) => [p.node.id, i]))
  const links: Array<[number, number]> = []
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue
    const a = index.get(edge.from)
    const b = index.get(edge.to)
    if (a === undefined || b === undefined || a === b) continue
    links.push([a, b])
  }

  const dxs = new Float64Array(n)
  const dys = new Float64Array(n)
  let temp = CANVAS / 8
  const cooling = temp / (iterations + 1)
  // 只有一个领域时不做领域级收拢，保持单领域布局与原来一致
  const multiDomain = new Set(placed.map((p) => p.domain)).size > 1

  for (let step = 0; step < iterations; step += 1) {
    dxs.fill(0)
    dys.fill(0)

    // 每轮重算簇质心，用来把同簇节点收拢成团
    const centroids = new Map<string, { x: number; y: number; count: number }>()
    const domainCentroids = new Map<string, { x: number; y: number; count: number }>()
    for (const p of placed) {
      const c = centroids.get(p.group) ?? { x: 0, y: 0, count: 0 }
      c.x += p.x
      c.y += p.y
      c.count += 1
      centroids.set(p.group, c)

      const d = domainCentroids.get(p.domain) ?? { x: 0, y: 0, count: 0 }
      d.x += p.x
      d.y += p.y
      d.count += 1
      domainCentroids.set(p.domain, d)
    }

    // 斥力：同来源最弱、同领域次之、跨领域最强。
    // 只有边引力的话，跨簇的长边会把所有簇揉成一团；跨领域再加强，领域之间才有明显留白。
    for (let i = 0; i < n; i += 1) {
      const a = placed[i]
      for (let j = i + 1; j < n; j += 1) {
        const b = placed[j]
        let dx = a.x - b.x
        let dy = a.y - b.y
        let d2 = dx * dx + dy * dy
        if (d2 < 1e-6) {
          // 完全重合：按索引确定性拆开，避免除零
          dx = (i - j) * 0.01
          dy = 0.01
          d2 = dx * dx + dy * dy
        }
        const d = Math.sqrt(d2)
        const weight = a.group === b.group ? 0.55 : a.domain === b.domain ? 1.7 : 2.6
        const f = ((k * k) / d) * weight
        const ux = dx / d
        const uy = dy / d
        dxs[i] += ux * f
        dys[i] += uy * f
        dxs[j] -= ux * f
        dys[j] -= uy * f
      }
    }

    // 边引力：有 [[wikilink]] 关系的页面互相拉近
    for (const [i, j] of links) {
      const a = placed[i]
      const b = placed[j]
      const dx = a.x - b.x
      const dy = a.y - b.y
      const d = Math.max(0.01, Math.hypot(dx, dy))
      const f = (d * d) / k
      const ux = dx / d
      const uy = dy / d
      dxs[i] -= ux * f
      dys[i] -= uy * f
      dxs[j] += ux * f
      dys[j] += uy * f
    }

    // 簇心引力 + 领域心引力 + 轻微向心引力：防止孤立节点、外围小簇飘出画布
    for (let i = 0; i < n; i += 1) {
      const p = placed[i]
      const c = centroids.get(p.group)
      if (c && c.count > 1) {
        dxs[i] += (c.x / c.count - p.x) * 0.05
        dys[i] += (c.y / c.count - p.y) * 0.05
      }
      // 跨领域时才收拢领域：否则领域会被更强的跨领域斥力甩成互不相干的小岛
      if (multiDomain) {
        const d = domainCentroids.get(p.domain)
        if (d && d.count > 1) {
          dxs[i] += (d.x / d.count - p.x) * 0.04
          dys[i] += (d.y / d.count - p.y) * 0.04
        }
      }
      dxs[i] += (center - p.x) * 0.012
      dys[i] += (center - p.y) * 0.012
    }

    // 按温度限制单步位移并逐步降温：前期大步铺开，后期只做微调
    for (let i = 0; i < n; i += 1) {
      const p = placed[i]
      const d = Math.hypot(dxs[i], dys[i])
      if (d < 1e-9) continue
      const stepLength = Math.min(d, temp) / d
      p.x = clamp(p.x + dxs[i] * stepLength, 0, CANVAS)
      p.y = clamp(p.y + dys[i] * stepLength, 0, CANVAS)
    }
    temp = Math.max(0.5, temp - cooling)
  }
}

/** 硬球分离：把仍然压在一起的圆推开。力导向的斥力只保证「平均间距」，不保证不重叠。 */
function separate(placed: Placed[]): void {
  const iterations = placed.length > 300 ? 40 : 80
  for (let step = 0; step < iterations; step += 1) {
    let moved = 0
    for (let i = 0; i < placed.length; i += 1) {
      const a = placed[i]
      for (let j = i + 1; j < placed.length; j += 1) {
        const b = placed[j]
        const min = a.r + b.r + NODE_GAP
        let dx = b.x - a.x
        let dy = b.y - a.y
        let d = Math.hypot(dx, dy)
        if (d >= min) continue
        if (d < 1e-6) {
          // 圆心重合：按索引确定性拆开，避免除零
          dx = (i - j) * 0.01 || 0.01
          dy = 0.01
          d = Math.hypot(dx, dy)
        }
        const push = (min - d) / 2
        const ux = dx / d
        const uy = dy / d
        a.x -= ux * push
        a.y -= uy * push
        b.x += ux * push
        b.y += uy * push
        moved += 1
      }
    }
    if (moved === 0) break
  }
}

/** 等比缩放 + 平移，把整幅图摆到画布中间（只缩小不放大，节点少时不至于被拉得散乱）。 */
function fit(placed: Placed[]): void {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of placed) {
    minX = Math.min(minX, p.x - p.r)
    minY = Math.min(minY, p.y - p.r)
    maxX = Math.max(maxX, p.x + p.r)
    maxY = Math.max(maxY, p.y + p.r)
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return

  const scale = Math.min(1, AVAIL / Math.max(1, maxX - minX), AVAIL / Math.max(1, maxY - minY))
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  for (const p of placed) {
    p.x = CANVAS / 2 + (p.x - cx) * scale
    p.y = CANVAS / 2 + (p.y - cy) * scale
    // 半径同比缩放：位置与半径是同一相似变换，分离后的「不重叠」才不会被缩放破坏
    p.r = Math.max(R_MIN * 0.6, p.r * scale)
  }
}

interface Box {
  x1: number
  x2: number
  y1: number
  y2: number
}

/** 节点标签的估算包围盒（标签画在圆上方，居中）。 */
function labelBox(item: Placed): Box {
  const text = shorten(titleOf(item.node), LABEL_MAX)
  const half = (text.length * LABEL_CHAR_W + 6) / 2
  const baseline = item.y - item.r - 5
  return {
    x1: item.x - half,
    x2: item.x + half,
    y1: baseline - LABEL_FONT,
    y2: baseline + LABEL_FONT * 0.3,
  }
}

const boxesOverlap = (a: Box, b: Box, pad = 2) =>
  a.x1 - pad < b.x2 && b.x1 - pad < a.x2 && a.y1 - pad < b.y2 && b.y1 - pad < a.y2

/** 标签是否压到别的节点圆（用外接方框近似，偏保守，再留一点余量）。 */
function labelHitsNode(placed: Placed[], box: Box, skipId: string): boolean {
  const pad = 2
  for (const p of placed) {
    if (p.node.id === skipId) continue
    if (
      box.x1 - pad < p.x + p.r &&
      p.x - p.r < box.x2 + pad &&
      box.y1 - pad < p.y + p.r &&
      p.y - p.r < box.y2 + pad
    ) {
      return true
    }
  }
  return false
}

/**
 * 常显标签的挑选：按被引用次数从高到低贪心放置，与已放标签或别的节点圆相撞就跳过。
 * 这样「重要的先显示」，且显示出来的标签互不重叠；其余标签靠悬停邻域显示。
 * seeds 是已经占好位置的簇名/领域名包围盒，节点标签要一并避开它们。
 */
function pickLabels(
  placed: Placed[],
  seeds: Box[] = [],
): { labeledIds: Set<string>; labelBoxes: Box[] } {
  const keep = new Set<string>()
  const boxes: Box[] = [...seeds]
  const candidates = [...placed].sort(
    (a, b) => b.indegree - a.indegree || a.node.id.localeCompare(b.node.id),
  )
  for (const item of candidates) {
    const box = labelBox(item)
    if (boxes.some((other) => boxesOverlap(other, box))) continue
    if (labelHitsNode(placed, box, item.node.id)) continue
    boxes.push(box)
    keep.add(item.node.id)
  }
  return { labeledIds: keep, labelBoxes: boxes }
}

/**
 * 常显簇名的挑选：只显示最大的若干个（其余靠悬停），并做一次垂直避让。
 * 簇名默认贴在各自凸包顶点上方，相邻簇的顶点往往只差十几个像素，
 * 不避让就会叠成一坨；撞上已放簇名时逐次上移，实在放不下就交给悬停显示。
 */
function pickClusterLabels(clusters: Cluster[], limit: number): { ids: Set<string>; boxes: Box[] } {
  const ids = new Set<string>()
  const boxes: Box[] = []
  for (const cluster of clusters) {
    if (ids.size >= limit) break
    const text = `${cluster.label}（${cluster.size}）`
    const half = (text.length * LABEL_CHAR_W + 6) / 2
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const y = cluster.labelY - attempt * (LABEL_FONT + 4)
      if (y - LABEL_FONT < 4) break
      const box: Box = {
        x1: cluster.labelX - half,
        x2: cluster.labelX + half,
        y1: y - LABEL_FONT,
        y2: y + LABEL_FONT * 0.3,
      }
      if (boxes.some((other) => boxesOverlap(other, box, 3))) continue
      boxes.push(box)
      cluster.labelY = y
      ids.add(cluster.key)
      break
    }
  }
  return { ids, boxes }
}

/** 每个来源簇的凸包边界与簇名位置。 */
function buildClusters(placed: Placed[]): Cluster[] {
  const byGroup = new Map<string, Placed[]>()
  for (const p of placed) {
    const list = byGroup.get(p.group)
    if (list) list.push(p)
    else byGroup.set(p.group, [p])
  }

  const clusters: Cluster[] = []
  for (const [key, members] of byGroup) {
    const label = shorten(sourceLabelOf(key, members), CLUSTER_LABEL_MAX)
    const cx = members.reduce((sum, m) => sum + m.x, 0) / members.length
    const cy = members.reduce((sum, m) => sum + m.y, 0) / members.length

    // 一两个节点画凸包是退化的：只放簇名，不画边界
    if (members.length < 3) {
      clusters.push({
        key,
        label,
        size: members.length,
        path: null,
        labelX: clamp(cx, CLUSTER_LABEL_HALF, CANVAS - CLUSTER_LABEL_HALF),
        labelY: cy - 34,
        kind: 'source',
      })
      continue
    }

    const pad = Math.max(...members.map((m) => m.r)) + CLUSTER_PAD
    // 凸包穿过节点圆心，再沿「质心 → 顶点」方向外扩，保证节点圆都落在边界内
    const hull = convexHull(members.map((m) => ({ x: m.x, y: m.y })))
    const expanded = hull.map((p) => {
      const dx = p.x - cx
      const dy = p.y - cy
      const d = Math.hypot(dx, dy) || 1
      return { x: p.x + (dx / d) * pad, y: p.y + (dy / d) * pad }
    })
    const top = expanded.reduce((best, p) => (p.y < best.y ? p : best), expanded[0])

    clusters.push({
      key,
      label,
      size: members.length,
      path: blobPath(expanded),
      labelX: clamp(top.x, CLUSTER_LABEL_HALF, CANVAS - CLUSTER_LABEL_HALF),
      labelY: top.y - 8,
      kind: 'source',
    })
  }

  return clusters.sort((a, b) => b.size - a.size || a.key.localeCompare(b.key))
}

/**
 * 领域框（一级）：把整个领域的所有节点罩进一个大圈，圈住里面各来源簇。
 * 只有一个领域时返回空数组 —— 单领域视图下这一层没有信息量，画出来只是噪声。
 */
function buildDomainClusters(placed: Placed[]): Cluster[] {
  const byDomain = new Map<string, Placed[]>()
  for (const p of placed) {
    const list = byDomain.get(p.domain)
    if (list) list.push(p)
    else byDomain.set(p.domain, [p])
  }
  if (byDomain.size <= 1) return []

  const clusters: Cluster[] = []
  for (const [key, members] of byDomain) {
    const label = shorten(domainLabelOf(key, members), CLUSTER_LABEL_MAX)
    const cx = members.reduce((sum, m) => sum + m.x, 0) / members.length
    const cy = members.reduce((sum, m) => sum + m.y, 0) / members.length

    // 成员太少时不画框（凸包退化成一条线），只把领域名标出来
    if (members.length < 3) {
      clusters.push({
        key: `domain:${key}`,
        label,
        size: members.length,
        path: null,
        labelX: clamp(cx, CLUSTER_LABEL_HALF, CANVAS - CLUSTER_LABEL_HALF),
        labelY: cy - 46,
        kind: 'domain',
      })
      continue
    }

    const pad = (Math.max(...members.map((m) => m.r)) + CLUSTER_PAD) * DOMAIN_PAD_SCALE
    const hull = convexHull(members.map((m) => ({ x: m.x, y: m.y })))
    const expanded = hull.map((p) => {
      const dx = p.x - cx
      const dy = p.y - cy
      const d = Math.hypot(dx, dy) || 1
      return { x: p.x + (dx / d) * pad, y: p.y + (dy / d) * pad }
    })
    const top = expanded.reduce((best, p) => (p.y < best.y ? p : best), expanded[0])

    clusters.push({
      key: `domain:${key}`,
      label,
      size: members.length,
      path: blobPath(expanded),
      labelX: clamp(top.x, CLUSTER_LABEL_HALF, CANVAS - CLUSTER_LABEL_HALF),
      labelY: top.y - 12,
      kind: 'domain',
    })
  }

  return clusters.sort((a, b) => b.size - a.size || a.key.localeCompare(b.key))
}

function buildLayout(nodes: GraphNode[], edges: GraphData['edges']): Layout {
  const center = CANVAS / 2
  const ids = new Set(nodes.map((n) => n.id))

  // 被引用次数：只统计两端都可见的边（后端截断后可能落到节点集之外）
  const indegree = new Map<string, number>(nodes.map((n) => [n.id, 0]))
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1)
  }
  const maxIndeg = Math.max(1, ...nodes.map((n) => indegree.get(n.id) ?? 0))

  // 一级按领域分组，二级按来源文档分组：一次 ingest 产出的页面天然共享主题，
  // 比 Louvain 社区更符合「知识分区」直觉；领域再把这些主题簇归拢成更大的块。
  const byDomain = new Map<string, GraphNode[]>()
  for (const node of nodes) {
    const key = node.projectId ?? NONE_DOMAIN
    const list = byDomain.get(key)
    if (list) list.push(node)
    else byDomain.set(key, [node])
  }
  // 大领域先排布；同尺寸时按 key 兜底，保证初始位置不依赖 Map 迭代顺序
  const orderedDomains = [...byDomain.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  )
  const multiDomain = orderedDomains.length > 1

  const placed: Placed[] = []
  orderedDomains.forEach(([domain, domainNodes], domainIndex) => {
    // 领域中心：多个领域时沿外圈均匀分布，只有一个领域时就是画布中心（与单领域布局一致）
    const domainAngle = (2 * Math.PI * domainIndex) / orderedDomains.length - Math.PI / 2
    const domainRing = multiDomain ? CANVAS * (orderedDomains.length === 2 ? 0.22 : 0.3) : 0
    const cx = center + domainRing * Math.cos(domainAngle)
    const cy = center + domainRing * Math.sin(domainAngle)

    const groups = new Map<string, GraphNode[]>()
    for (const node of domainNodes) {
      const key = node.sourceId ?? NONE_GROUP
      const list = groups.get(key)
      if (list) list.push(node)
      else groups.set(key, [node])
    }
    const ordered = [...groups.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
    )
    // 簇心排布：按「簇数」分面积预算，再用金角螺旋铺满领域圆盘。
    // 早期实现把簇心放在固定半径的圆环上、簇半径只看簇内节点数，112 个来源簇相邻间距仅 17，
    // 而簇半径却有 59~76，必然大面积重叠；改成按簇数分预算后簇与簇才真正互不侵入。
    const budgetR =
      Math.sqrt((AVAIL * AVAIL) / (Math.PI * Math.max(1, ordered.length))) * CLUSTER_BUDGET
    const discCap = multiDomain ? CANVAS * 0.13 : CANVAS / 2 - EDGE_PADDING
    const discR = Math.min(discCap, budgetR * Math.sqrt(ordered.length) * 1.35)
    const phase = hash01(`cluster:${domain}`) * Math.PI * 2

    ordered.forEach(([sourceKey, members], groupIndex) => {
      // 半径按 √(i/N) 取：面积上均匀铺满圆盘，不会像等角度圆环那样在边缘挤成一圈
      const rr = ordered.length === 1 ? 0 : discR * Math.sqrt(groupIndex / (ordered.length - 1))
      const angle = groupIndex * 2.39996 + phase
      const gx = cx + rr * Math.cos(angle)
      const gy = cy + rr * Math.sin(angle)
      // 簇内用金角螺旋铺开（被引用多的排在中心），起始角由簇 key 决定，保证确定性
      const baseSpread = multiDomain
        ? Math.min(CANVAS * 0.09, 22 * Math.sqrt(members.length))
        : Math.min(CANVAS * 0.17, 34 * Math.sqrt(members.length))
      // 簇内铺开半径不得超过该簇的面积预算，否则簇间仍会互相压住
      const spread = Math.min(baseSpread, budgetR)
      const sorted = [...members].sort(
        (a, b) => (indegree.get(b.id) ?? 0) - (indegree.get(a.id) ?? 0) || a.id.localeCompare(b.id),
      )
      sorted.forEach((node, index) => {
        const radius = members.length === 1 ? 0 : spread * Math.sqrt((index + 0.6) / members.length)
        const theta = index * 2.39996 + hash01(`${domain}\u0000${sourceKey}`) * Math.PI * 2
        const count = indegree.get(node.id) ?? 0
        placed.push({
          node,
          x: clamp(gx + radius * Math.cos(theta), 0, CANVAS),
          y: clamp(gy + radius * Math.sin(theta), 0, CANVAS),
          r: R_MIN + (R_MAX - R_MIN) * Math.sqrt(count / maxIndeg),
          group: `${domain}\u0000${sourceKey}`,
          domain,
          indegree: count,
        })
      })
    })
  })

  if (placed.length > 1 && placed.length <= FORCE_NODE_LIMIT) {
    relax(placed, edges, ids)
  }
  // 顺序：先分离（消重叠）再 fit（同比缩放），最后才挑标签 —— 标签避让必须基于最终坐标
  separate(placed)
  fit(placed)

  const clusters = buildClusters(placed)
  const domains = buildDomainClusters(placed)
  // 先定簇名位置，再让节点标签避开它们：簇名是「这块区域是什么」的锚点，优先保住
  const clusterLabels = pickClusterLabels(clusters, CLUSTER_LABEL_TOP)

  return {
    placed,
    clusters,
    domains,
    clusterLabelIds: clusterLabels.ids,
    ...pickLabels(placed, clusterLabels.boxes),
  }
}

/**
 * 把若干条边压成一条 <path> 的 d。
 * 2779 个 <line> 每个都带 opacity，浏览器要为它们各自建一层透明度合成；
 * 合并成一条描边路径后，合成层、DOM 节点、重绘成本一起降下来。
 */
function edgePathOf(
  edges: GraphEdge[],
  positions: Map<string, Placed>,
  keep?: (edge: GraphEdge) => boolean,
): string {
  let d = ''
  for (const edge of edges) {
    if (keep && !keep(edge)) continue
    const from = positions.get(edge.from)
    const to = positions.get(edge.to)
    if (!from || !to) continue
    d += `M${from.x.toFixed(1)} ${from.y.toFixed(1)}L${to.x.toFixed(1)} ${to.y.toFixed(1)}`
  }
  return d
}

interface SceneProps {
  layout: Layout
  positions: Map<string, Placed>
  edges: GraphEdge[]
  hovered: string | null
  highlighted: Set<string> | null
  transientIds: Set<string>
  /** 搜索命中的节点 id：这些节点即使平时不常显标签，也要把名字显示出来 */
  matchedIds: Set<string>
  /** 图例点选的类型：非空时只画该类型的节点与「两端都可见」的边 */
  typeFilter: string | null
  /** useState 的 setter，引用天然稳定 */
  onHover: (id: string | null) => void
  onOpen: (path: string, projectName?: string | null) => void
  /** 节点上按下时的客户端坐标：click 与它比对，位移过大说明是拖画布而非点击 */
  downRef: { current: Point | null }
}

/**
 * 画布里除了 transform 之外的一切。
 * 缩放/平移只改外层 <g> 的 transform，绝不动这些子元素；
 * 把它们关进 memo 后，每帧只更新一个属性，而不是把 483 个节点、2779 条边重新 reconcile 一遍。
 * 传入的全是稳定引用（layout/positions/edges 有 useMemo，highlighted/transientIds 只在悬停时变），
 * 所以缩放期间 memo 必然命中。
 */
const GraphScene = memo(function GraphScene({
  layout,
  positions,
  edges,
  hovered,
  highlighted,
  transientIds,
  matchedIds,
  typeFilter,
  onHover,
  onOpen,
  downRef,
}: SceneProps) {
  const hoveredItem = hovered === null ? null : positions.get(hovered) ?? null
  const hoveredGroup = hoveredItem?.group ?? null
  const hoveredDomain = hoveredItem?.domain ?? null

  /**
   * 类型过滤是在渲染层做的，刻意不重跑 buildLayout：
   * 力导向一旦重排，点个图例整张图就会重新洗牌，反而看不出「同一批点少了大半」。
   * 位置沿用全量布局，只把其余类型节点连同它们的分组框一起隐藏。
   */
  const visibleIds = useMemo(() => {
    if (typeFilter === null) return null
    const set = new Set<string>()
    for (const item of layout.placed) {
      if (item.node.type === typeFilter) set.add(item.node.id)
    }
    return set
  }, [layout, typeFilter])
  /** 边只在「两端节点都还画着」时保留：单端可见的边会连向看不见的点，看着像断线 */
  const edgeVisible = useCallback(
    (edge: GraphEdge) =>
      visibleIds === null || (visibleIds.has(edge.from) && visibleIds.has(edge.to)),
    [visibleIds],
  )

  const tone = (id: string) => (highlighted === null ? '' : highlighted.has(id) ? ' is-active' : ' is-dim')
  const clusterTone = (key: string) =>
    hoveredGroup === null ? '' : hoveredGroup === key ? ' is-active' : ' is-dim'
  // 领域框的 key 带 domain: 前缀，悬停时要按领域而不是来源判断激活
  const domainTone = (key: string) =>
    hoveredDomain === null ? '' : key === `domain:${hoveredDomain}` ? ' is-active' : ' is-dim'
  const showLabel = (id: string) =>
    layout.labeledIds.has(id) || transientIds.has(id) || matchedIds.has(id)
  /** 悬停才冒出来的标签不可命中：鼠标扫过时不会被它抢走 hover，也不会压着圆点抢点击 */
  const isFloatLabel = (id: string) => !layout.labeledIds.has(id) && id !== hovered
  /** 实际要画的节点：无过滤时就是全量，有过滤时只留该类型 */
  const visibleNodes =
    visibleIds === null ? layout.placed : layout.placed.filter((item) => visibleIds.has(item.node.id))

  // 悬停时：底图整条淡化，与该节点相连的边另画一条高亮路径压在上面（等价于原来逐条换 class）
  const baseEdges = useMemo(
    () => edgePathOf(edges, positions, edgeVisible),
    [edges, positions, edgeVisible],
  )
  const activeEdges = useMemo(
    () =>
      hovered === null
        ? ''
        : edgePathOf(
            edges,
            positions,
            (edge) => (edge.from === hovered || edge.to === hovered) && edgeVisible(edge),
          ),
    [edges, positions, hovered, edgeVisible],
  )

  return (
    <>
      {/* 领域框先画：来源框与节点都压在它上面，两级层次才看得出来。
          类型过滤时整批隐藏：框的几何是按全量成员算出来的，留着会圈住一堆看不见的点 */}
      {visibleIds === null &&
        layout.domains.map((cluster) =>
          cluster.path ? (
            <path
              key={`dhull-${cluster.key}`}
              className={`graph-domain${domainTone(cluster.key)}`}
              d={cluster.path}
            />
          ) : null,
        )}

      {visibleIds === null &&
        layout.clusters.map((cluster) =>
          cluster.path ? (
            <path
              key={`hull-${cluster.key}`}
              className={`graph-cluster${clusterTone(cluster.key)}`}
              d={cluster.path}
            />
          ) : null,
        )}

      {baseEdges && (
        <path className={`graph-edge${highlighted === null ? '' : ' is-dim'}`} d={baseEdges} />
      )}
      {activeEdges && <path className="graph-edge is-active" d={activeEdges} />}

      {/* 每个节点一个 <g>：标签与圆点同组，鼠标在两者之间移动不会触发
          mouseleave/mouseenter 抖动；组内先画标签后画圆点，圆点永远压在标签上方 */}
      {visibleNodes.map(({ node, x, y, r }) => (
        <g
          key={node.id}
          className={`graph-node${tone(node.id)}`}
          role="button"
          tabIndex={0}
          onMouseEnter={() => onHover(node.id)}
          onMouseLeave={() => onHover(null)}
          onFocus={() => onHover(node.id)}
          onBlur={() => onHover(null)}
          onPointerDown={(event) => {
            if (event.button === 0) downRef.current = { x: event.clientX, y: event.clientY }
          }}
          onClick={(event) => {
            // 按下与抬起之间挪了位置说明是在拖画布，不当作点击
            const down = downRef.current
            if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) >= DRAG_THRESHOLD) return
            onOpen(node.path, node.projectName)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onOpen(node.path, node.projectName)
            }
          }}
        >
          <title>{`${titleOf(node)}（${node.path}）${node.projectName ? ` · ${node.projectName}` : ''}`}</title>
          {showLabel(node.id) && (
            <text
              className={isFloatLabel(node.id) ? 'is-float' : undefined}
              x={x}
              y={y - r - 5}
              textAnchor="middle"
            >
              {shorten(titleOf(node), LABEL_MAX)}
            </text>
          )}
          <circle cx={x} cy={y} r={r} fill={colorOf(node.type)} />
        </g>
      ))}

      {/* 簇名与领域名画在节点之后（压在最上层）：节点圆的白色描边会把压在它下面的文字切碎，
          所以标签必须最后画，靠 CSS 的 paint-order: stroke 白描边底保证「文字盖圆点」时依然清晰；
          同时 CSS 里把 pointer-events 设为 none，避免标签抢走节点的悬停与点击。 */}
      {visibleIds === null &&
        layout.clusters.map((cluster) => {
          // 常显的簇名已经做过互斥避让；其余簇（112 个来源簇里的大多数）靠悬停时临时显示
          if (!layout.clusterLabelIds.has(cluster.key) && clusterTone(cluster.key) !== ' is-active')
            return null
          return (
            <text
              key={`hull-label-${cluster.key}`}
              className={`graph-cluster-label${clusterTone(cluster.key)}`}
              x={cluster.labelX}
              y={cluster.labelY}
              textAnchor="middle"
            >
              {cluster.label}（{cluster.size}）
            </text>
          )
        })}

      {/* 领域名压在最上层，字号更大，作为「这是哪个知识领域」的锚点 */}
      {visibleIds === null &&
        layout.domains.map((cluster) => (
          <text
            key={`domain-label-${cluster.key}`}
            className={`graph-domain-label${domainTone(cluster.key)}`}
            x={cluster.labelX}
            y={cluster.labelY}
            textAnchor="middle"
          >
            {cluster.label}（{cluster.size}）
          </text>
        ))}
    </>
  )
})

/** 全幅图谱：节点大小=被引用次数，按「领域 → 来源文档」两级分簇；可拖拽/缩放/全屏，点节点打开页面。 */
export function GraphCanvas({
  graph,
  onOpen,
}: {
  graph: GraphData
  // 节点带着所属领域，跨领域视图下要一起回传，否则点开会去错的领域找
  onOpen: (path: string, projectName?: string | null) => void
}) {
  const [hovered, setHovered] = useState<string | null>(null)
  /** 图例点选的节点类型：null 表示不过滤。只影响渲染，不触发重新布局 */
  const [typeFilter, setTypeFilter] = useState<string | null>(null)
  /** 搜索框内容：非空时模糊匹配节点名并高亮显示（同样只影响渲染，不重跑布局） */
  const [query, setQuery] = useState('')
  const [view, setView] = useState({ k: 1, x: 0, y: 0 })
  const [panning, setPanning] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const shellRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const dragRef = useRef<{ view: Point; clientX: number; clientY: number } | null>(null)
  const movedRef = useRef(false)
  /** 节点上按下时的客户端坐标：click 与它比对，位移过大说明是拖画布而非点击 */
  const downRef = useRef<Point | null>(null)

  const layout = useMemo(() => buildLayout(graph.nodes, graph.edges), [graph.nodes, graph.edges])
  const positions = useMemo(
    () => new Map(layout.placed.map((item) => [item.node.id, item])),
    [layout],
  )
  // 过滤后还剩几个节点：头部给个数字，避免用户以为图例点坏了
  const filteredCount = useMemo(
    () =>
      typeFilter === null ? 0 : layout.placed.filter((item) => item.node.type === typeFilter).length,
    [layout, typeFilter],
  )

  /**
   * 搜索匹配：标题与路径都作为命中依据，取分高的一侧。
   * ids 用于高亮全部命中项；labelIds 只给分数靠前的一批显示名字。
   * 刻意只算「哪些点命中」，不动节点坐标 —— 一搜索就重排整张图反而认不出原来是哪些点。
   */
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return null
    const scored: Array<{ id: string; score: number }> = []
    for (const node of graph.nodes) {
      const score = Math.max(
        fuzzyScore(titleOf(node), needle) ?? Number.NEGATIVE_INFINITY,
        fuzzyScore(node.path, needle) ?? Number.NEGATIVE_INFINITY,
      )
      if (score > Number.NEGATIVE_INFINITY) scored.push({ id: node.id, score })
    }
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    return {
      count: scored.length,
      ids: new Set(scored.map((item) => item.id)),
      labelIds: new Set(scored.slice(0, MAX_SEARCH_LABELS).map((item) => item.id)),
    }
  }, [graph.nodes, query])
  /** 搜索为空时用模块级常量，避免每次渲染新建 Set 把 GraphScene 的 memo 冲掉 */
  const matchedIds = matches ? matches.labelIds : EMPTY_IDS

  // 边比节点多得多（真实数据 71 节点 393 条边），单靠放大仍难辨：
  // 悬停时只留该节点与其直接邻居，其余淡化。
  const neighborIds = useMemo(() => {
    if (hovered === null) return null
    const set = new Set([hovered])
    for (const edge of graph.edges) {
      if (edge.from === hovered) set.add(edge.to)
      else if (edge.to === hovered) set.add(edge.from)
    }
    return set
  }, [hovered, graph.edges])

  /**
   * 画布高亮集合：搜索优先 —— 正在看「哪些节点叫这个名字」时，
   * 鼠标扫过不该把结果集换成邻居集；清空搜索后自然回落到悬停邻居。
   */
  const highlighted = matches ? matches.ids : neighborIds

  // 只有头部文案用得到；画布内的淡化/高亮判断全在 GraphScene 里按 hovered 现算
  const hoveredItem = hovered === null ? null : positions.get(hovered) ?? null

  // 悬停时额外冒出来的邻居标签：依然只放在空白处（不压节点圆、不压已显示的标签）。
  // 否则标签会盖住圆点，而且「鼠标压住标签 → 标签被挤掉 → 又冒出来」来回抖动，点击也点不中。
  const transientIds = useMemo(() => {
    if (neighborIds === null || hovered === null) return EMPTY_IDS
    const boxes = [...layout.labelBoxes]
    const keep = new Set<string>()
    const candidates = layout.placed
      .filter(
        (item) =>
          neighborIds.has(item.node.id) &&
          !layout.labeledIds.has(item.node.id) &&
          !matchedIds.has(item.node.id),
      )
      .sort(
        (a, b) =>
          Number(a.node.id !== hovered) - Number(b.node.id !== hovered) ||
          b.indegree - a.indegree ||
          a.node.id.localeCompare(b.node.id),
      )
    for (const item of candidates) {
      const box = labelBox(item)
      if (boxes.some((other) => boxesOverlap(other, box))) continue
      if (labelHitsNode(layout.placed, box, item.node.id)) continue
      boxes.push(box)
      keep.add(item.node.id)
    }
    return keep
  }, [highlighted, hovered, layout])

  /** 客户端坐标 → SVG 视图坐标（viewBox 空间）：画布按 meet 等比缩放，必须走 CTM 反变换。 */
  const toView = useCallback((clientX: number, clientY: number): Point | null => {
    const svg = svgRef.current
    const ctm = svg?.getScreenCTM()
    if (!svg || !ctm) return null
    const point = svg.createSVGPoint()
    point.x = clientX
    point.y = clientY
    const mapped = point.matrixTransform(ctm.inverse())
    return { x: mapped.x, y: mapped.y }
  }, [])

  /** 以 anchor（视图坐标）为锚点缩放：该点在屏幕上的位置保持不动。 */
  const zoomAt = useCallback((anchor: Point, factor: number) => {
    setView((prev) => {
      const k = clamp(prev.k * factor, MIN_ZOOM, MAX_ZOOM)
      // 已经顶到缩放上下限：原样返回，省掉一次渲染
      if (k === prev.k) return prev
      const ratio = k / prev.k
      return {
        k,
        x: anchor.x - (anchor.x - prev.x) * ratio,
        y: anchor.y - (anchor.y - prev.y) * ratio,
      }
    })
  }, [])

  const zoomByStep = (factor: number) => zoomAt({ x: CANVAS / 2, y: CANVAS / 2 }, factor)

  // 滚轮缩放要 preventDefault，而 React 在根节点上的 wheel 监听是被动的，只能自己挂原生监听
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const anchor = toView(event.clientX, event.clientY)
      if (anchor) zoomAt(anchor, event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP)
    }
    svg.addEventListener('wheel', onWheel, { passive: false })
    return () => svg.removeEventListener('wheel', onWheel)
  }, [toView, zoomAt])

  // 全屏状态要与浏览器同步：用户按 Esc 退出时按钮文案也得跟着变
  useEffect(() => {
    const onFullscreenChange = () => setIsFullscreen(document.fullscreenElement === shellRef.current)
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange)
  }, [])

  const toggleFullscreen = () => {
    const shell = shellRef.current
    if (!shell) return
    if (document.fullscreenElement) void document.exitFullscreen()
    else void shell.requestFullscreen()
  }

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return
    const start = toView(event.clientX, event.clientY)
    if (!start) return
    dragRef.current = { view: start, clientX: event.clientX, clientY: event.clientY }
    movedRef.current = false
  }

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag) return
    if (!movedRef.current) {
      // 位移超过阈值才算拖动：否则在节点上按下时的手抖会被当成拖拽，页面就打不开了
      if (Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) < DRAG_THRESHOLD) return
      movedRef.current = true
      setPanning(true)
      try {
        // 确认是拖动之后才捕获指针（拖出画布也不断），普通点击不捕获，
        // 免得指针捕获把 click 事件重定向到 <svg>、导致点节点跳转失效
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        /* 指针已抬起：忽略，靠 pointerleave 收尾 */
      }
    }
    const current = toView(event.clientX, event.clientY)
    if (!current) return
    dragRef.current = { ...drag, view: current }
    setView((prev) => ({ ...prev, x: prev.x + (current.x - drag.view.x), y: prev.y + (current.y - drag.view.y) }))
  }

  const endDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    dragRef.current = null
    setPanning(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const dense = layout.labeledIds.size < layout.placed.length
  const hint = layout.domains.length > 0 ? '虚线大框=领域、小框=来源文档' : '虚线框=来源文档'

  return (
    <div className="graph" ref={shellRef}>
      <div className="graph-head">
        <div className="graph-meta">
          <span className="muted">
            {graph.nodes.length} 个节点 · {graph.edges.length} 条边 · {layout.clusters.length} 个来源簇
            {layout.domains.length > 0 ? ` · ${layout.domains.length} 个领域` : ''}
            {typeFilter !== null ? ` · 仅显示「${labelOf(typeFilter)}」${filteredCount} 个` : ''}
          </span>
          <span className="graph-hover muted">
            {hoveredItem
              ? `${titleOf(hoveredItem.node)}（${hoveredItem.node.path}）· 被引用 ${hoveredItem.indegree} 次`
              : dense
                ? `大小=被引用次数，${hint}；滚轮缩放、拖动平移，悬停看邻居`
                : `大小=被引用次数，${hint}；滚轮缩放、拖动平移，点击节点打开页面`}
          </span>
        </div>
        {/* 画布搜索：输入即模糊匹配节点名（连续子串优先，否则按字符顺序子序列），
            命中项高亮并在图上直接显示名字；只改渲染，不重跑布局 */}
        <div className="graph-search">
          <input
            type="text"
            className="graph-search-input"
            value={query}
            placeholder="搜索节点名称…"
            aria-label="搜索图谱节点"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setQuery('')
            }}
          />
          {query.trim() !== '' && (
            <>
              <span className="graph-search-count muted">
                {matches && matches.count > 0 ? `${matches.count} 个匹配` : '无匹配'}
              </span>
              <button type="button" className="graph-tool" title="清空搜索" onClick={() => setQuery('')}>
                ×
              </button>
            </>
          )}
        </div>
        <div className="graph-tools">
          <button
            type="button"
            className="graph-tool"
            title="缩小"
            aria-label="缩小"
            onClick={() => zoomByStep(1 / ZOOM_STEP)}
          >
            −
          </button>
          <button
            type="button"
            className="graph-tool"
            title="放大"
            aria-label="放大"
            onClick={() => zoomByStep(ZOOM_STEP)}
          >
            ＋
          </button>
          <span className="graph-zoom muted">{Math.round(view.k * 100)}%</span>
          <button
            type="button"
            className="graph-tool"
            title="恢复默认视图"
            onClick={() => setView({ k: 1, x: 0, y: 0 })}
          >
            重置
          </button>
          <button type="button" className="graph-tool" onClick={toggleFullscreen}>
            {isFullscreen ? '退出全屏' : '全屏'}
          </button>
        </div>
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${CANVAS} ${CANVAS}`}
        className={`graph-svg${panning ? ' is-panning' : ''}`}
        role="img"
        aria-label="知识图谱"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={endDrag}
      >
        {/* 缩放/平移只改这一个 transform：里面那棵由 GraphScene 承担，memo 住了不会跟着重算 */}
        <g transform={`translate(${view.x.toFixed(2)} ${view.y.toFixed(2)}) scale(${view.k.toFixed(4)})`}>
          <GraphScene
            layout={layout}
            positions={positions}
            edges={graph.edges}
            hovered={hovered}
            highlighted={highlighted}
            transientIds={transientIds}
            matchedIds={matchedIds}
            typeFilter={typeFilter}
            onHover={setHovered}
            onOpen={onOpen}
            downRef={downRef}
          />
        </g>
      </svg>

      {/* 画布图例：颜色 → 节点类型，同时兼作类型开关。
          点一项只看该类型，再点一次恢复全部；容器其余部分不挡画布拖动/缩放（见 CSS） */}
      <div className="graph-legend">
        {Object.entries(TYPE_LABELS).map(([type, label]) => (
          <button
            type="button"
            key={type}
            className={`graph-legend-item${typeFilter === type ? ' is-active' : ''}`}
            aria-pressed={typeFilter === type}
            title={typeFilter === type ? '显示全部类型' : `只看「${label}」`}
            onClick={() => {
              // 过滤后原来的悬停节点可能已被隐藏，顺手清掉，免得头部还挂着它的信息
              setHovered(null)
              setTypeFilter((prev) => (prev === type ? null : type))
            }}
          >
            <span className="legend-dot" style={{ background: colorOf(type) }} />
            {label}
          </button>
        ))}
      </div>
    </div>
  )
}

/** 左栏节点清单：按类型分组（跨领域时先按领域分组），点击即打开对应页面。 */
export function GraphNodeList({
  graph,
  onOpen,
}: {
  graph: GraphData
  onOpen: (path: string, projectName?: string | null) => void
}) {
  /** 领域 → 类型 → 节点；只有一个领域时外层直接摊平，与单领域视图一致。 */
  const domains = useMemo(() => {
    const byDomain = new Map<string, GraphNode[]>()
    for (const node of graph.nodes) {
      const key = node.projectName ?? ''
      const list = byDomain.get(key)
      if (list) list.push(node)
      else byDomain.set(key, [node])
    }

    const typeGroups = (nodes: GraphNode[]) => {
      const map = new Map<string, GraphNode[]>()
      for (const node of nodes) {
        const key = node.type || 'unknown'
        const list = map.get(key)
        if (list) list.push(node)
        else map.set(key, [node])
      }
      return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    }

    const entries = [...byDomain.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))
    return entries.map(([name, nodes]) => ({ name, groups: typeGroups(nodes) }))
  }, [graph.nodes])

  const singleDomain = domains.length <= 1

  return (
    <div className="panel-stack">
      {domains.map((domain) => (
        <div key={domain.name || '__unknown__'} className={singleDomain ? undefined : 'sub-domain'}>
          {!singleDomain && (
            <h2 className="tree-domain-title">
              {domain.name || '未标注领域'}
              <span className="tree-count">
                {domain.groups.reduce((sum, [, nodes]) => sum + nodes.length, 0)}
              </span>
            </h2>
          )}
          {domain.groups.map(([type, nodes]) => (
            <section className="sub-section" key={type}>
              <h3>
                <span className="legend-dot" style={{ background: colorOf(type) }} />
                {labelOf(type)}（{nodes.length}）
              </h3>
              <ul className="link-list">
                {nodes.map((node) => (
                  <li key={node.id}>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpen(node.path, node.projectName)}
                    >
                      {node.title || node.path}
                    </button>
                    <span className="muted">{node.path}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      ))}
    </div>
  )
}