import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { errMessage, sendChat, type Citation, type PageMeta } from '../api'
import WikiMarkdown from './WikiMarkdown'

interface ChatPanelProps {
  project: string
  /** 用于把回答里的 [[互链]] 解析成可跳转的页面；与中栏正文共用同一套解析规则。 */
  pages: PageMeta[]
  onOpen: (path: string, projectName?: string | null) => void
}

interface Message {
  id: number
  role: 'user' | 'assistant'
  text: string
  /** 推理模型的思考过程（集群内 Qwen3.8-27B 会产出）；仅折叠展示，不算回答正文。 */
  reasoning?: string
  citations?: Citation[]
  error?: boolean
}

export default function ChatPanel({ project, pages, onOpen }: ChatPanelProps) {
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)

  const abortRef = useRef<AbortController | null>(null)
  const aliveRef = useRef(true)
  const idRef = useRef(0)
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    const list = listRef.current
    if (list) list.scrollTop = list.scrollHeight
  }, [messages])

  const updateLast = (update: (message: Message) => Message) => {
    if (!aliveRef.current) return
    setMessages((prev) => {
      const last = prev[prev.length - 1]
      if (!last) return prev
      const next = prev.slice(0, -1)
      next.push(update(last))
      return next
    })
  }

  const stop = () => {
    abortRef.current?.abort()
    abortRef.current = null
    setStreaming(false)
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const question = input.trim()
    if (!question || streaming) return

    setInput('')
    idRef.current += 1
    const userMessage: Message = { id: idRef.current, role: 'user', text: question }
    idRef.current += 1
    const assistantMessage: Message = { id: idRef.current, role: 'assistant', text: '' }
    setMessages((prev) => [...prev, userMessage, assistantMessage])
    setStreaming(true)

    const controller = new AbortController()
    abortRef.current = controller
    try {
      await sendChat(
        project,
        question,
        {
          onCitations: (items) => updateLast((message) => ({ ...message, citations: items })),
          onReasoning: (text) =>
            updateLast((message) => ({ ...message, reasoning: (message.reasoning ?? '') + text })),
          onDelta: (text) => updateLast((message) => ({ ...message, text: message.text + text })),
          onError: (message) => updateLast((prev) => ({ ...prev, text: message, error: true })),
        },
        controller.signal,
      )
    } catch (error) {
      // 用户主动点「停止」会以 AbortError 结束，不是故障，别报成错误
      const aborted = error instanceof DOMException && error.name === 'AbortError'
      updateLast((message) => ({
        ...message,
        text: message.text || (aborted ? '已停止生成' : `请求失败：${errMessage(error)}`),
        error: !aborted,
      }))
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      if (aliveRef.current) setStreaming(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  }

  return (
    <div className="chat">
      <div className="chat-list" ref={listRef}>
        {messages.length === 0 && (
          <p className="empty">
            向当前 wiki 提问。回答基于关键词 + 图谱检索到的页面流式生成，并附带引用页面。
          </p>
        )}
        {messages.map((message) => (
          <div
            key={message.id}
            className={`msg msg-${message.role}${message.error ? ' is-error' : ''}`}
          >
            <div className="msg-role">{message.role === 'user' ? '我' : 'LLM'}</div>
            {message.citations && message.citations.length > 0 && (
              <div className="citations">
                {message.citations.map((citation) => (
                  <button
                    key={citation.id}
                    type="button"
                    className="citation"
                    title={`${citation.projectName ? `${citation.projectName} · ` : ''}${citation.path}`}
                    onClick={() => onOpen(citation.path, citation.projectName)}
                  >
                    {citation.title || citation.path}
                    {citation.projectName && (
                      <span className="citation-domain">{citation.projectName}</span>
                    )}
                  </button>
                ))}
              </div>
            )}
            {message.reasoning && (
              <details className="reasoning">
                <summary>思考过程</summary>
                <div className="reasoning-text">{message.reasoning}</div>
              </details>
            )}
            <div className="msg-text">
              {message.text ? (
                // 回答是 Markdown（含 [[路径]] 引用标注），用紧凑排版渲染；用户输入保持原样
                message.role === 'assistant' ? (
                  <WikiMarkdown text={message.text} pages={pages} onOpen={onOpen} compact />
                ) : (
                  message.text
                )
              ) : message.role === 'assistant' && streaming ? (
                message.reasoning ? (
                  '思考中…'
                ) : (
                  '生成中…'
                )
              ) : null}
            </div>
          </div>
        ))}
      </div>

      <form className="chat-form" onSubmit={submit}>
        <textarea
          value={input}
          rows={2}
          placeholder="输入问题，Enter 发送，Shift+Enter 换行"
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="chat-actions">
          <span className="muted">{streaming ? '正在流式生成' : '就绪'}</span>
          {streaming ? (
            <button type="button" onClick={stop}>
              停止
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!input.trim()}>
              发送
            </button>
          )}
        </div>
      </form>
    </div>
  )
}