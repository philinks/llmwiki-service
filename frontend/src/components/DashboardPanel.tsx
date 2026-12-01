import { useMemo } from 'react'
import { colorOf, labelOf } from './GraphPanel'
import type { StatsData } from '../api'

/**
 * 知识库统计看板。
 *
 * 图表全部手写（div 条形 + SVG 柱状），不引入图表库：
 * 这里只需要「横向条形 + 一条时间柱状」，用现成库反而多一份依赖与打包体积。
 * 数据由 App 统一拉取后传入（与图谱同款做法），左栏榜单与本组件共用同一份 stats。
 */

/** 非知识类型（来源状态、文档类型、任务状态）的柱子统一用中性灰蓝，不与页面类型配色抢眼。 */
const NEUTRAL = '#64748b'

const SOURCE_STATUS_LABELS: Record<string, string> = {
  pending: '待处理',
  ingesting: '摄取中',
  done: '已完成',
  failed: '失败',
}

const JOB_STATE_LABELS: Record<string, string> = {
  pending: '排队中',
  running: '执行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

const basename = (filePath: string) => filePath.split('/').pop() ?? filePath

const titleOf = (title: string | null, path: string) => title || path

const th = (value: number) => value.toLocaleString('zh-CN')

interface BarItem {
  key: string
  label: string
  value: number
  color?: string
  hint?: string
  onClick?: () => void
}

/** 横向条形榜单：条目多、标签长（中文标题）时比纵向柱状更好读。 */
function BarList({ items, empty }: { items: BarItem[]; empty: string }) {
  if (items.length === 0) return <p className="empty">{empty}</p>
  const max = Math.max(1, ...items.map((item) => item.value))
  return (
    <ul className="bar-list">
      {items.map((item) => {
        const label = (
          <>
            <span className="bar-dot" style={{ background: item.color ?? NEUTRAL }} />
            <span className="bar-label-text">{item.label}</span>
          </>
        )
        return (
          <li key={item.key} className="bar-row">
            {item.onClick ? (
              <button
                type="button"
                className="bar-label"
                title={item.hint ? `${item.label} · ${item.hint}` : item.label}
                onClick={item.onClick}
              >
                {label}
              </button>
            ) : (
              <span className="bar-label" title={item.hint ? `${item.label} · ${item.hint}` : item.label}>
                {label}
              </span>
            )}
            <span className="bar-track">
              <span
                className="bar-fill"
                style={{ width: `${(item.value / max) * 100}%`, background: item.color ?? NEUTRAL }}
              />
            </span>
            <span className="bar-value">{th(item.value)}</span>
          </li>
        )
      })}
    </ul>
  )
}

/** 指标卡：一行六个关键总量。 */
function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat-card" title={hint}>
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
      {hint && <span className="stat-hint muted">{hint}</span>}
    </div>
  )
}

/** 趋势窗口（天），与后端 GROWTH_DAYS / VIEW_DAYS 对齐。 */
const TREND_DAYS = 30

const pad2 = (value: number) => String(value).padStart(2, '0')

interface DayPoint {
  day: string
  value: number
}

/**
 * 后端只返回「有数据的日子」，直接用会让柱子按索引等距排列、把空档挤掉，时间轴就失真了。
 * 这里补齐成连续 30 天（缺失日补 0），柱子间距才等于一天。
 */
function fillDays(points: DayPoint[]): DayPoint[] {
  const byDay = new Map(points.map((point) => [point.day, point.value]))
  const out: DayPoint[] = []
  const today = new Date()
  for (let offset = TREND_DAYS - 1; offset >= 0; offset -= 1) {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset)
    const key = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    out.push({ day: key, value: byDay.get(key) ?? 0 })
  }
  return out
}

/** 纵轴刻度：峰值 / 中值 / 0，去重后从大到小（峰值为 1 时就只剩 1 和 0）。 */
function yTicks(max: number): number[] {
  return [...new Set([max, Math.round(max / 2), 0])].sort((a, b) => b - a)
}

/**
 * 近 30 天按天柱状图（页面更新量与访问量共用）。
 * 纵向柱状，SVG 画柱子，日期与刻度用 HTML 文本（SVG 里的文字会被非等比缩放拉变形）。
 */
function DayBarChart({
  points,
  unit,
  empty,
  ariaLabel,
}: {
  points: DayPoint[]
  /** 单位，用于悬停提示与底部汇总文案 */
  unit: string
  empty: string
  ariaLabel: string
}) {
  const days = useMemo(() => fillDays(points), [points])
  if (points.length === 0) return <p className="empty">{empty}</p>

  const W = 640
  const H = 150
  const PAD_TOP = 10
  const PLOT_H = H - PAD_TOP
  const slot = W / days.length
  const barW = Math.max(3, slot * 0.7)
  const max = Math.max(1, ...days.map((point) => point.value))
  const ticks = yTicks(max)
  // viewBox 高度与 .growth-chart 的 CSS 高度同为 150px，纵向 1 单位 = 1px，
  // 因此纵轴刻度可以直接按「数值 → 像素」换算定位，不必在 SVG 里写会被拉变形的文字。
  const tickY = (value: number) => PAD_TOP + PLOT_H * (1 - value / max)

  return (
    <div className="growth">
      <div className="growth-plot">
        <div className="growth-y-axis muted" style={{ height: H }}>
          {ticks.map((value) => (
            <span key={value} style={{ top: tickY(value) }}>
              {value}
            </span>
          ))}
        </div>
        <svg
          className="growth-chart"
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={ariaLabel}
        >
          {/* 刻度网格线：让左侧数字与柱子高度对得上 */}
          {ticks.map((value) => (
            <line
              key={`grid-${value}`}
              className="growth-grid"
              x1={0}
              x2={W}
              y1={tickY(value)}
              y2={tickY(value)}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {days.map((point, index) => {
            const height = (point.value / max) * PLOT_H
            return (
              <rect
                key={point.day}
                className="growth-bar"
                x={index * slot + (slot - barW) / 2}
                y={PAD_TOP + PLOT_H - height}
                width={barW}
                height={Math.max(height, 1)}
                rx={1.5}
              >
                <title>{`${point.day}：${point.value} ${unit}`}</title>
              </rect>
            )
          })}
        </svg>
      </div>
      <div className="growth-axis muted">
        <span>{days[0].day}</span>
        <span>
          峰值 {max} {unit}/天 · 共 {th(days.reduce((sum, point) => sum + point.value, 0))} {unit}
        </span>
        <span>{days[days.length - 1].day}</span>
      </div>
    </div>
  )
}

/** 左栏榜单：被引用最多的页面，点击即打开对应 wiki 页。 */
export function StatsRankList({
  stats,
  onOpen,
}: {
  stats: StatsData
  onOpen: (path: string, projectName?: string | null) => void
}) {
  const { topCited } = stats
  return (
    <div className="panel-stack">
      <section className="sub-section">
        <h3>引用排名（入链 Top {topCited.length}）</h3>
        {topCited.length === 0 ? (
          <p className="empty">还没有互相引用的页面。</p>
        ) : (
          <ul className="link-list">
            {topCited.map((page, index) => (
              <li key={page.id}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => onOpen(page.path, page.projectName)}
                >
                  <span className="rank-no">{index + 1}</span>
                  {titleOf(page.title, page.path)}
                </button>
                <span className="muted">被引用 {page.inLinks} 次</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

/** 中栏看板：指标卡 + 引用排名 + 各类分布 + 更新趋势 + 访问量。 */
export default function DashboardPanel({
  stats,
  onOpen,
}: {
  stats: StatsData
  /** 点击访问排行里的词条直接打开对应页面 */
  onOpen: (path: string, projectName?: string | null) => void
}) {
  const { totals, scope, views } = stats
  const avgLinks = totals.pages > 0 ? totals.links / totals.pages : 0
  const orphanRate = totals.pages > 0 ? (totals.orphans / totals.pages) * 100 : 0

  const citedItems: BarItem[] = stats.topCited.map((page) => ({
    key: page.id,
    label: titleOf(page.title, page.path),
    value: page.inLinks,
    color: colorOf(page.type ?? 'unknown'),
    hint: `${labelOf(page.type ?? 'unknown')} · ${page.path} · 出链 ${page.outLinks}`,
  }))

  const typeItems: BarItem[] = stats.byType.map((row) => ({
    key: row.type,
    label: `${labelOf(row.type)}（${row.type}）`,
    value: row.count,
    color: colorOf(row.type),
  }))

  const jobItems: BarItem[] = stats.byJobState.map((row) => ({
    key: row.state,
    label: JOB_STATE_LABELS[row.state] ?? row.state,
    value: row.count,
    color: row.state === 'failed' ? '#b91c1c' : row.state === 'running' ? '#2563eb' : NEUTRAL,
  }))

  const statusItems: BarItem[] = stats.bySourceStatus.map((row) => ({
    key: row.status,
    label: SOURCE_STATUS_LABELS[row.status] ?? row.status,
    value: row.count,
    color: row.status === 'failed' ? '#b91c1c' : row.status === 'done' ? '#0f766e' : NEUTRAL,
  }))

  const docTypeItems: BarItem[] = stats.byDocType.map((row) => ({
    key: row.docType,
    label: row.docType.toUpperCase(),
    value: row.count,
  }))

  const sourceItems: BarItem[] = stats.topSources.map((row) => ({
    key: row.id,
    label: basename(row.path),
    value: row.pages,
    hint: `${row.path}${row.projectName ? ` · ${row.projectName}` : ''}`,
  }))

  // 来源的「概念产出」：同一份来源里 concept / entity 各占多少
  const conceptSourceItems: BarItem[] = stats.topConceptSources.map((row) => ({
    key: row.id,
    label: basename(row.path),
    value: row.concept,
    color: colorOf('concept'),
    hint: `${row.path} · 共 ${row.pages} 页 = concept ${row.concept} + entity ${row.entity} + 其他 ${row.other}`,
  }))

  // 来源的「知识影响力」：它产出的页面被别的页面引用了多少次
  const citedSourceItems: BarItem[] = stats.topCitedSources.map((row) => ({
    key: row.id,
    label: basename(row.path),
    value: row.inLinks,
    color: colorOf('source'),
    hint: `${row.path} · 产出 ${row.pages} 页，累计被引用 ${row.inLinks} 次`,
  }))

  // 入链分布：后端已按区间升序返回，直接铺开就是一条分布曲线
  const bucketItems: BarItem[] = stats.inLinkBuckets.map((row) => ({
    key: row.bucket,
    label: row.bucket === '0' ? '0（孤岛页）' : `${row.bucket} 次`,
    value: row.count,
    color: row.bucket === '0' ? '#94a3b8' : '#2563eb',
  }))
  const bucketTotal = stats.inLinkBuckets.reduce((sum, row) => sum + row.count, 0)
  const hubCount = stats.inLinkBuckets
    .filter((row) => row.bucket === '16-31' || row.bucket === '32+')
    .reduce((sum, row) => sum + row.count, 0)

  // 词条访问排行：数值是窗口内被打开的次数，悬停显示路径、类型与今日次数
  const viewPageItems: BarItem[] = views.topPages.map((page) => ({
    key: `${page.projectName ?? ''}/${page.path}`,
    label: titleOf(page.title, page.path),
    value: page.views,
    color: colorOf(page.type ?? 'unknown'),
    hint: `${page.path}${page.projectName ? ` · ${page.projectName}` : ''} · 今日 ${page.today} 次`,
    onClick: () => onOpen(page.path, page.projectName),
  }))

  return (
    <div className="dashboard">
      <div className="stat-grid">
        <StatCard label="Wiki 页面" value={th(totals.pages)} />
        <StatCard label="引用链接" value={th(totals.links)} hint="页面之间的 [[wikilink]] 有向边总数" />
        <StatCard label="来源文档" value={th(totals.sources)} />
        <StatCard
          label="今日访问"
          value={th(views.today)}
          hint={`昨日 ${th(views.yesterday)} 次；词条被打开一次算一次`}
        />
        <StatCard
          label={`近 ${views.days} 天访问`}
          value={th(views.window)}
          hint={`其中近 7 天 ${th(views.last7)} 次；全部历史累计 ${th(views.total)} 次`}
        />
        <StatCard
          label="平均每页出链"
          value={avgLinks.toFixed(1)}
          hint="链接总数 ÷ 页面数，衡量知识互联密度"
        />
        <StatCard
          label="孤岛页（零入链）"
          value={th(totals.orphans)}
          hint={`占全部页面 ${orphanRate.toFixed(1)}%：没有任何页面引用它`}
        />
        <StatCard label="平均正文" value={`${th(totals.avgBodyChars)} 字`} hint="页面正文平均字符数" />
      </div>

      <section className="dash-section">
        <h3>知识引用排名（入链 Top {stats.topCited.length}）</h3>
        <p className="muted dash-note">
          数值 = 有多少个页面用 [[wikilink]] 指向它；被引用越多，说明它越是这套知识的枢纽。
        </p>
        <BarList items={citedItems} empty="还没有互相引用的页面。" />
      </section>

      <div className="dash-columns">
        <section className="dash-section">
          <h3>页面类型分布</h3>
          <BarList items={typeItems} empty="暂无页面。" />
        </section>
        <section className="dash-section">
          <h3>导入任务状态</h3>
          <p className="muted dash-note">含历史任务；failed 会拖住对应来源的页面产出。</p>
          <BarList items={jobItems} empty="暂无导入任务。" />
        </section>
      </div>

      <div className="dash-columns">
        <section className="dash-section">
          <h3>来源状态</h3>
          <BarList items={statusItems} empty="暂无来源。" />
        </section>
        <section className="dash-section">
          <h3>来源文档类型</h3>
          <BarList items={docTypeItems} empty="暂无来源。" />
        </section>
      </div>

      <section className="dash-section">
        <h3>近 30 天页面更新趋势</h3>
        <p className="muted dash-note">按页面 updated_at 归日统计（北京时间），反映入库活跃度。</p>
        <DayBarChart
          points={stats.growth.map((point) => ({ day: point.day, value: point.count }))}
          unit="页"
          empty="最近 30 天没有页面更新记录。"
          ariaLabel="近 30 天页面更新趋势"
        />
      </section>

      <section className="dash-section">
        <h3>近 {views.days} 天访问量趋势</h3>
        <p className="muted dash-note">
          每打开一个词条记一次（北京时间归日）。今日 {th(views.today)} 次，昨日 {th(views.yesterday)} 次，
          全部历史累计 {th(views.total)} 次。
        </p>
        <DayBarChart
          points={views.daily.map((point) => ({ day: point.day, value: point.views }))}
          unit="次"
          empty={`最近 ${views.days} 天没有访问记录。`}
          ariaLabel={`近 ${views.days} 天访问量趋势`}
        />
      </section>

      <section className="dash-section">
        <h3>词条访问排行（近 {views.days} 天 Top {views.topPages.length}）</h3>
        <p className="muted dash-note">
          点击条目可直接打开该页。共 {th(views.pages)} 个词条有访问记录；数值为窗口内被打开的次数。
        </p>
        <BarList items={viewPageItems} empty="还没有访问记录。" />
      </section>

      <div className="dash-columns">
        <section className="dash-section">
          <h3>产出页面最多的来源</h3>
          <p className="muted dash-note">一份来源生成了多少 wiki 页；数值高的通常是综述类文献。</p>
          <BarList items={sourceItems} empty="还没有来源产出页面。" />
        </section>
        <section className="dash-section">
          <h3>concept 产出最多的来源（Top {stats.topConceptSources.length}）</h3>
          <p className="muted dash-note">
            按该来源生成的 concept 页数排序；悬停可见同一份来源里 entity / 其他的占比。
          </p>
          <BarList items={conceptSourceItems} empty="还没有来源产出 concept 页。" />
        </section>
      </div>

      <section className="dash-section">
        <h3>被引用最多的来源（Top {stats.topCitedSources.length}）</h3>
        <p className="muted dash-note">
          把一份来源产出的所有页面收到的入链加总。页面多不等于贡献大——这张榜衡量的是「这份文档的知识被引用得有多频繁」。
        </p>
        <BarList items={citedSourceItems} empty="还没有来源的页面被引用。" />
      </section>

      <section className="dash-section">
        <h3>页面被引用次数分布</h3>
        <p className="muted dash-note">
          全部 {th(bucketTotal)} 个页面按入链数分桶。悬停横条看区间；长尾越厚说明越依赖少数枢纽页。
        </p>
        <BarList items={bucketItems} empty="暂无页面。" />
        {bucketTotal > 0 && (
          <p className="muted dash-note">
            其中被引用 16 次以上的是 {th(hubCount)} 个（{((hubCount / bucketTotal) * 100).toFixed(1)}%），
            它们承载了大多数引用；而零入链的孤岛页有 {th(totals.orphans)} 个。
          </p>
        )}
      </section>

      {scope.all && (
        <section className="dash-section">
          <h3>领域对比</h3>
          <BarList
            items={stats.byProject.map((row) => ({
              key: row.id,
              label: `${row.name}（${row.sources} 个来源）`,
              value: row.pages,
              color: '#2563eb',
              hint: `${row.pages} 页 · ${row.sources} 个来源`,
            }))}
            empty="暂无领域。"
          />
        </section>
      )}
    </div>
  )
}