import { useEffect, useState } from 'react'
import {
  createProject,
  deleteProject,
  errMessage,
  getGuidanceDefaults,
  getProjectGuidance,
  updateProject,
  type Project,
} from '../api'

interface DomainDialogProps {
  /** 编辑既有领域时传入它；新建时为 null */
  project: Project | null
  onClose: () => void
  /**
   * 保存或删除成功后回调，带上「之后应该选中的领域名」：
   * 改名后要跟着新名字，删除后由上层挑一个还存在的领域。
   */
  onChanged: (name: string | null) => void
}

/**
 * 新建 / 设置领域弹窗。
 *
 * purpose 与 schema 是喂给 LLM 的写作规则：领域自己填了就用自己的，留空则沿用全局默认。
 * 因此编辑时只提交「用户真正改过的字段」——表单里预填的是生效值（可能是全局默认文本），
 * 若把未改动的预填文本一并提交，就等于把全局默认复制成了该领域私有的一份，之后全局默认再改也不会生效。
 */
export default function DomainDialog({ project, onClose, onChanged }: DomainDialogProps) {
  const [name, setName] = useState(project?.name ?? '')
  const [purpose, setPurpose] = useState('')
  const [schema, setSchema] = useState('')
  const [purposeDirty, setPurposeDirty] = useState(false)
  const [schemaDirty, setSchemaDirty] = useState(false)
  const [usingDefault, setUsingDefault] = useState({ purpose: true, schema: true })
  const [defaults, setDefaults] = useState<{ purpose: string; schema: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const fallback = await getGuidanceDefaults()
        if (project) {
          const guidance = await getProjectGuidance(project.id)
          if (!alive) return
          setPurpose(guidance.purpose)
          setSchema(guidance.schema)
          setUsingDefault(guidance.usingDefault)
        }
        if (alive) setDefaults(fallback)
      } catch (err) {
        if (alive) setError(errMessage(err))
      } finally {
        if (alive) setLoading(false)
      }
    }
    void load()
    return () => {
      alive = false
    }
  }, [project])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const save = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setError('领域名不能为空')
      return
    }
    setSaving(true)
    setError(null)
    try {
      if (project) {
        const patch: { name?: string; purpose?: string; schema?: string } = {}
        if (trimmed !== project.name) patch.name = trimmed
        if (purposeDirty) patch.purpose = purpose
        if (schemaDirty) patch.schema = schema
        if (Object.keys(patch).length === 0) {
          onClose()
          return
        }
        const result = await updateProject(project.id, patch)
        onChanged(result.name)
      } else {
        const created = await createProject(
          trimmed,
          purposeDirty ? purpose : undefined,
          schemaDirty ? schema : undefined,
        )
        onChanged(created.name)
      }
    } catch (err) {
      setError(errMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    if (!project) return
    if (!window.confirm(`删除领域「${project.name}」？该操作不可恢复。`)) return
    setSaving(true)
    setError(null)
    try {
      await deleteProject(project.id)
      onChanged(null)
    } catch (err) {
      setError(errMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const empty = project ? (project.pageCount ?? 0) === 0 && (project.sourceCount ?? 0) === 0 : true

  const purposeHint = project
    ? usingDefault.purpose
      ? '当前沿用全局默认（改动后才会另存为该领域专属）'
      : '该领域专属内容；清空后回退全局默认'
    : '留空则沿用全局默认'
  const schemaHint = project
    ? usingDefault.schema
      ? '当前沿用全局默认（改动后才会另存为该领域专属）'
      : '该领域专属内容；清空后回退全局默认'
    : '留空则沿用全局默认'

  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={project ? '领域设置' : '新建领域'}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <h2>{project ? `领域设置：${project.name}` : '新建领域'}</h2>
          <button type="button" className="modal-close" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>

        {loading ? (
          <p className="empty">正在加载领域设置…</p>
        ) : (
          <div className="modal-body">
            <label className="field">
              <span className="field-label">领域名称</span>
              <input
                type="text"
                value={name}
                maxLength={64}
                placeholder="例如：光通信 / AI 基础设施"
                onChange={(event) => setName(event.target.value)}
              />
              <span className="field-hint">
                一个领域一份知识库：页面、来源、图谱、问答都按领域隔离。改名不影响已导入的内容。
              </span>
            </label>

            <label className="field">
              <span className="field-label">领域 purpose（这批知识要解决什么）</span>
              <textarea
                rows={6}
                value={purpose}
                placeholder={defaults?.purpose ?? ''}
                onChange={(event) => {
                  setPurpose(event.target.value)
                  setPurposeDirty(true)
                }}
              />
              <span className="field-hint">{purposeHint}</span>
            </label>

            <label className="field">
              <span className="field-label">领域 schema（页面类型与写作约束）</span>
              <textarea
                rows={6}
                value={schema}
                placeholder={defaults?.schema ?? ''}
                onChange={(event) => {
                  setSchema(event.target.value)
                  setSchemaDirty(true)
                }}
              />
              <span className="field-hint">{schemaHint}</span>
            </label>

            {error && <p className="error-text">{error}</p>}

            <div className="modal-actions">
              {project && (
                <>
                  <button
                    type="button"
                    className="danger"
                    disabled={saving || !empty}
                    title={empty ? '删除该领域' : '领域下还有来源或页面，请先在「导入」里删除来源'}
                    onClick={remove}
                  >
                    删除领域
                  </button>
                  <span className="muted">
                    {empty
                      ? '空领域可直接删除'
                      : `还有 ${project.sourceCount ?? 0} 个来源、${project.pageCount ?? 0} 个页面`}
                  </span>
                </>
              )}
              <span className="modal-spacer" />
              <button type="button" onClick={onClose} disabled={saving}>
                取消
              </button>
              <button type="button" className="primary" onClick={save} disabled={saving || !name.trim()}>
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}