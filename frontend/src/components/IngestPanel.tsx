import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  cancelJob,
  deleteJob,
  errMessage,
  formatSize,
  formatTime,
  getJobs,
  getSources,
  importSourceUrl,
  retryJob,
  uploadSource,
  type JobItem,
  type SourceItem,
} from '../api'

const POLL_INTERVAL_MS = 3000

const STATE_LABELS: Record<string, string> = {
  pending: '排队中',
  running: '处理中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

interface IngestPanelProps {
  project: string
  onChanged: () => void
}

function stateLabel(state: string): string {
  return STATE_LABELS[state] ?? state
}

function progressOf(job: JobItem): number {
  const value = Number(job.progress)
  if (Number.isNaN(value)) return 0
  return Math.min(100, Math.max(0, value))
}

export default function IngestPanel({ project, onChanged }: IngestPanelProps) {
  const [sources, setSources] = useState<SourceItem[]>([])
  const [jobs, setJobs] = useState<JobItem[]>([])
  const [file, setFile] = useState<File | null>(null)
  const [targetPath, setTargetPath] = useState('')
  const [articleUrl, setArticleUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [urlBusy, setUrlBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const aliveRef = useRef(true)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const refreshJobs = useCallback(async () => {
    try {
      const list = await getJobs(project)
      if (aliveRef.current) setJobs(list)
    } catch {
      // 轮询失败时静默保留上一次结果，避免刷屏报错
    }
  }, [project])

  const refreshSources = useCallback(async () => {
    try {
      const list = await getSources(project)
      if (aliveRef.current) setSources(list)
    } catch {
      // 同上
    }
  }, [project])

  // 每 3 秒刷新一次 ingest 进度，卸载时清理定时器。
  useEffect(() => {
    aliveRef.current = true
    void refreshJobs()
    void refreshSources()
    const timer = window.setInterval(() => {
      void refreshJobs()
    }, POLL_INTERVAL_MS)
    return () => {
      aliveRef.current = false
      window.clearInterval(timer)
    }
  }, [refreshJobs, refreshSources])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!file || busy) return
    setBusy(true)
    setError(null)
    try {
      await uploadSource(file, project, targetPath.trim() || undefined)
      setFile(null)
      setTargetPath('')
      if (fileInputRef.current) fileInputRef.current.value = ''
      await Promise.all([refreshSources(), refreshJobs()])
      onChanged()
    } catch (err) {
      setError(errMessage(err))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  // URL 导入：抓取在服务端完成（可能耗时十几秒），失败原因由后端返回并直接展示
  const submitUrl = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const url = articleUrl.trim()
    if (!url || urlBusy) return
    setUrlBusy(true)
    setError(null)
    try {
      await importSourceUrl(url, project)
      setArticleUrl('')
      await Promise.all([refreshSources(), refreshJobs()])
      onChanged()
    } catch (err) {
      setError(errMessage(err))
    } finally {
      if (aliveRef.current) setUrlBusy(false)
    }
  }

  const act = async (id: string, action: 'retry' | 'cancel') => {
    setError(null)
    try {
      await (action === 'retry' ? retryJob(id) : cancelJob(id))
      await refreshJobs()
      onChanged()
    } catch (err) {
      setError(errMessage(err))
    }
  }

  // 删除是不可逆的（连带该来源的全部 wiki 页面），因此先确认一次再发请求
  const remove = async (job: JobItem) => {
    const confirmed = window.confirm(
      `删除后不可恢复：\n\n来源：${job.sourcePath}\n\n` +
        '该来源生成的全部 wiki 页面、页面之间的链接，以及磁盘上的原始文件都会被一并删除。\n\n确认删除？',
    )
    if (!confirmed) return
    setError(null)
    try {
      await deleteJob(job.id)
      // 来源一并消失，两个列表都要刷新；页面也被删了，通知外层刷新知识树与图谱
      await Promise.all([refreshJobs(), refreshSources()])
      onChanged()
    } catch (err) {
      setError(errMessage(err))
    }
  }

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    setFile(event.target.files?.[0] ?? null)
  }

  return (
    <div className="panel-stack">
      <form className="upload-form" onSubmit={submit}>
        <label className="field">
          <span>原始文档（PDF / docx / pptx / Markdown / 图片）</span>
          <input ref={fileInputRef} type="file" onChange={onFileChange} />
        </label>
        <p className="muted hint">
          PDF 有文本层时直读；扫描件与图片（png/jpg/webp/tif）走 OCR 识别，页数多时较慢。
        </p>
        <label className="field">
          <span>目标路径（可选）</span>
          <input
            type="text"
            value={targetPath}
            placeholder="raw/sources/default/report.pdf"
            onChange={(event) => setTargetPath(event.target.value)}
          />
        </label>
        <button type="submit" className="primary" disabled={!file || busy}>
          {busy ? '上传中' : '上传并 ingest'}
        </button>
      </form>

      <form className="upload-form" onSubmit={submitUrl}>
        <label className="field">
          <span>或粘贴文章 URL（服务端抓取正文后 ingest）</span>
          <input
            type="text"
            value={articleUrl}
            placeholder="https://example.com/article"
            onChange={(event) => setArticleUrl(event.target.value)}
          />
        </label>
        <button type="submit" className="primary" disabled={!articleUrl.trim() || urlBusy}>
          {urlBusy ? '抓取中' : '导入 URL'}
        </button>
      </form>

      {error && <p className="error-text">操作失败：{error}</p>}

      <section className="sub-section">
        <h3>ingest 进度（每 3 秒刷新）</h3>
        {jobs.length === 0 ? (
          <p className="empty">暂无任务。</p>
        ) : (
          <ul className="job-list">
            {jobs.map((job) => (
              <li key={job.id} className="job">
                <div className="job-head">
                  <span className={`status status-${job.state}`}>{stateLabel(job.state)}</span>
                  <code className="job-path">{job.sourcePath || job.sourceId}</code>
                  <span className="score">{progressOf(job)}%</span>
                </div>
                <div className="progress">
                  <div className="progress-bar" style={{ width: `${progressOf(job)}%` }} />
                </div>
                {job.message && <p className="muted job-message">{job.message}</p>}
                {job.error && <p className="error-text job-message">{job.error}</p>}
                <div className="job-foot">
                  <span className="muted">
                    重试 {job.retries} 次 · {formatTime(job.updatedAt)}
                  </span>
                  <span className="job-actions">
                    {job.state === 'failed' && (
                      <button type="button" onClick={() => act(job.id, 'retry')}>
                        重试
                      </button>
                    )}
                    {(job.state === 'pending' || job.state === 'running') && (
                      <button type="button" onClick={() => act(job.id, 'cancel')}>
                        取消
                      </button>
                    )}
                    {/* 处理中/排队中不给删除：worker 可能正在写页面，先取消再删 */}
                    {job.state !== 'pending' && job.state !== 'running' && (
                      <button type="button" className="danger" onClick={() => remove(job)}>
                        删除
                      </button>
                    )}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="sub-section">
        <h3>已导入来源</h3>
        {sources.length === 0 ? (
          <p className="empty">暂无来源。</p>
        ) : (
          <ul className="source-list">
            {sources.map((source) => (
              <li key={source.id}>
                <div className="source-path">{source.path}</div>
                {source.originUrl && (
                  <a className="source-origin" href={source.originUrl} target="_blank" rel="noreferrer">
                    {source.originUrl}
                  </a>
                )}
                <div className="muted">
                  {source.docType || 'unknown'} · {formatSize(source.sizeBytes)} · {source.status} ·{' '}
                  {formatTime(source.createdAt)}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}