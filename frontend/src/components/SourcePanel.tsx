import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  errMessage,
  formatSize,
  formatTime,
  getSources,
  sourceFileUrl,
  type SourceItem,
} from '../api'

/**
 * 源文件浏览器。
 *
 * 原始来源文件此前只能从各 concept 页的「来源追溯」零散点到，这里把当前领域的全部来源
 * 收成一张清单：文件名本身就是直达原文的链接（PDF/图片/md 由后端内联返回、其余按附件
 * 下载），上方过滤框按文件名（含路径）做大小写不敏感的子串匹配。
 *
 * 只读，不改动任何数据；过滤纯前端做——上千条以内的子串扫描足够快，不值得为它加接口。
 */

/** 一次取全：后端 /api/sources 的上限已放宽到 5000，光互联 983 个来源可以一次拿完。 */
const SOURCE_LIMIT = 5000

const STATUS_LABELS: Record<string, string> = {
  pending: '待处理',
  ingesting: '摄取中',
  done: '已完成',
  failed: '失败',
}

/** 路径按 basename 展示：来源可能带子目录，列表里只关心文件名本身。 */
const basename = (filePath: string) => filePath.split('/').pop() ?? filePath

interface SourcePanelProps {
  project: string
}

export default function SourcePanel({ project }: SourcePanelProps) {
  const [sources, setSources] = useState<SourceItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setSources(await getSources(project, SOURCE_LIMIT))
    } catch (err) {
      setSources([])
      setError(errMessage(err))
    } finally {
      setLoading(false)
    }
  }, [project])

  useEffect(() => {
    void load()
  }, [load])

  const needle = filter.trim().toLowerCase()
  const shown = useMemo(() => {
    if (needle === '') return sources
    return sources.filter((item) => item.path.toLowerCase().includes(needle))
  }, [sources, needle])

  if (loading) return <p className="empty">正在加载来源文件…</p>
  if (error) return <p className="error-text">来源加载失败：{error}</p>
  if (sources.length === 0) return <p className="empty">本领域还没有来源文件。</p>

  return (
    <div className="source-browser">
      <div className="source-filter">
        <input
          type="text"
          value={filter}
          placeholder="过滤文件名…"
          aria-label="过滤来源文件名"
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setFilter('')
          }}
        />
        <span className="muted source-count">
          {needle === '' ? `${sources.length} 个` : `${shown.length} / ${sources.length}`}
        </span>
      </div>

      {shown.length === 0 ? (
        <p className="empty">没有匹配「{filter.trim()}」的来源文件。</p>
      ) : (
        <ul className="source-list">
          {shown.map((item) => (
            <li key={item.id}>
              <a
                className="source-name"
                href={sourceFileUrl(item.id)}
                target="_blank"
                rel="noreferrer"
                title="在新标签页浏览原文"
              >
                {basename(item.path)}
              </a>
              <div className="source-meta muted">
                <span className="badge">{item.docType || 'unknown'}</span>
                {formatSize(item.sizeBytes)} · {STATUS_LABELS[item.status] ?? item.status} ·{' '}
                {formatTime(item.createdAt)}
              </div>
              {item.originUrl && (
                <a className="source-origin" href={item.originUrl} target="_blank" rel="noreferrer">
                  {item.originUrl}
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}