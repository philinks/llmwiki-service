import { getConfig, type LlmConfig } from './config';
import { createLogger } from './logger';

/**
 * 集群内 OpenAI 兼容推理服务客户端。
 * 只依赖 /chat/completions（含 stream: true 的 SSE），不引入厂商 SDK。
 * 后续接入向量检索时，在此补 embeddings()。
 */

export type Role = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: Role;
  content: string;
}

export interface ChatOptions {
  model?: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /**
   * 是否让模型输出内部思考（reasoning）。
   *
   * 默认 true：思考能提升问答质量，前端也把 reasoning 单独透出给人看。
   * ingest 的两步 CoT 显式传 false —— 思考与正文**共用同一个 max_tokens 预算**，
   * 实测密集文档的生成步会思考 6 分钟把 32768 全吃光、content 为空，
   * 整个 job 报「未返回任何正文内容」。关掉后同一请求 1.5s 直出正文，
   * 页面质量由我们自己的两步 CoT 提示词与 JSON 协议保证。
   */
  thinking?: boolean;
}

/** 关闭思考时附带的额外请求参数（vLLM 的 Qwen 模板据此跳过 reasoning）。 */
const NO_THINKING_BODY = { chat_template_kwargs: { enable_thinking: false } };

/**
 * 上游流式输出的一个分片。
 * 区分两类：推理模型（集群内 Qwen3.8-27B 即是）会先在 `delta.reasoning` 里输出思考过程，
 * 之后才在 `delta.content` 里输出正式回答。只转发 content 的话，
 * 调用方在思考期（实测可达数十秒）收不到任何字节，界面上看起来就是卡死。
 */
export interface StreamChunk {
  kind: 'reasoning' | 'content';
  text: string;
}

interface OpenAiChunk {
  choices?: Array<{
    delta?: { content?: string; reasoning?: string };
    message?: { content?: string };
    finish_reason?: string | null;
  }>;
}

export class LlmClient {
  private readonly cfg: LlmConfig;
  private readonly log = createLogger({ mod: 'llm' });

  constructor(cfg: LlmConfig = getConfig().llm) {
    this.cfg = cfg;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json' };
    if (this.cfg.apiKey) h.authorization = `Bearer ${this.cfg.apiKey}`;
    return h;
  }

  private signal(opts: ChatOptions): AbortSignal {
    if (opts.signal) return opts.signal;
    return AbortSignal.timeout(this.cfg.timeoutSec * 1000);
  }

  /**
   * 探测推理服务是否可达（worker 的「LLM 闸门」用）。
   *
   * 刻意用极短超时（默认 5s）且只看 HTTP 层：LLM 停服时这里会立刻拿到
   * ECONNREFUSED / 连接超时，从而让 worker 停下认领任务、避免把整批 job 打成失败。
   * 探测失败不抛错、只返回 false —— 它是控制信号，不是业务调用。
   */
  async ping(timeoutMs = 5000): Promise<boolean> {
    try {
      const res = await fetch(`${this.cfg.baseUrl}/models`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return true;
      // 5xx 说明服务本身异常（进程在但模型没就绪/网关报错），同样视为不可用；
      // 4xx 是鉴权/路由问题，不是「不可达」，仍返回 true 让 job 去暴露真实错误。
      return res.status < 500;
    } catch {
      return false;
    }
  }

  /**
   * 补全并返回完整文本，用于 ingest 的两步 CoT（需要完整 JSON / 完整文件块）。
   *
   * 这里**默认走流式再在本地拼接**，而不是发 stream: false，原因是实测踩到的坑：
   * 推理模型在思考阶段只产出 delta.reasoning，非流式请求下服务端在整个生成期间不回任何字节，
   * undici 的默认 bodyTimeout（300s）会把连接掐断，抛出与真实原因无关的 "fetch failed"
   * （实测 step 2 恰好在 301.0s 失败；此处报错原文为 fetch failed，而超我们自己的
   * AbortSignal 报的是 TimeoutError，二者可区分）。流式下首字节秒级到达，
   * 既不会触发 bodyTimeout，也与 llm-config.yaml 的 stream: true 一致。
   * 若显式配置 stream: false（例如上游不支持 SSE），则退回 chatOnce()。
   */
  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
    if (!this.cfg.stream) return this.chatOnce(messages, opts);

    let content = '';
    let reasoningChars = 0;
    // ingest 要的是稳定可复现的结构化产物，温度取低值
    for await (const chunk of this.chatStream(messages, { temperature: 0.2, ...opts })) {
      if (chunk.kind === 'content') content += chunk.text;
      else reasoningChars += chunk.text.length;
    }
    if (content.trim() === '') {
      // reasoning 模型可能把整个输出预算耗在思考上，此时 content 为空串：
      // 必须显式报错，否则上层只会看到「解析不出 JSON / 没有文件块」，排查方向是错的。
      // 带上思考字数是有用的判据：>0 说明确实是思考吃光了预算，=0 则多半是上游提前中断。
      throw new Error(
        `LLM 未返回任何正文内容（thinking=${opts.thinking === false ? 'off' : 'on'}，`
          + `思考 ${reasoningChars} 字，max_tokens=${opts.maxTokens ?? this.cfg.maxTokens}）`,
      );
    }
    return content;
  }

  /** 非流式补全（stream: false 时的退路；长输出场景有 300s bodyTimeout 风险，不建议使用）。 */
  private async chatOnce(messages: ChatMessage[], opts: ChatOptions = {}): Promise<string> {
    const res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      signal: this.signal(opts),
      body: JSON.stringify({
        model: opts.model ?? this.cfg.chatModel,
        messages,
        max_tokens: opts.maxTokens ?? this.cfg.maxTokens,
        temperature: opts.temperature ?? 0.2,
        stream: false,
        ...(opts.thinking === false ? NO_THINKING_BODY : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(`LLM request failed: ${res.status} ${await res.text().catch(() => '')}`);
    }
    const json = (await res.json()) as OpenAiChunk;
    const choice = json.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || content.trim() === '') {
      throw new Error(
        `LLM 返回内容为空（finish_reason=${choice?.finish_reason ?? 'unknown'}，max_tokens=${opts.maxTokens ?? this.cfg.maxTokens}）`,
      );
    }
    return content;
  }

  /** 流式补全，用于问答 SSE 透传；chat() 也复用它。 */
  async *chatStream(
    messages: ChatMessage[],
    opts: ChatOptions = {},
  ): AsyncGenerator<StreamChunk, void, unknown> {
    const res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      signal: this.signal(opts),
      body: JSON.stringify({
        model: opts.model ?? this.cfg.chatModel,
        messages,
        max_tokens: opts.maxTokens ?? this.cfg.maxTokens,
        temperature: opts.temperature ?? 0.3,
        stream: true,
        ...(opts.thinking === false ? NO_THINKING_BODY : {}),
      }),
    });
    if (!res.ok || !res.body) {
      throw new Error(`LLM stream failed: ${res.status} ${await res.text().catch(() => '')}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE 以空行分隔事件；此处逐事件解析 data: 行
      let sep = buffer.indexOf('\n\n');
      while (sep !== -1) {
        const event = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of event.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === '[DONE]') return;
          try {
            const chunk = JSON.parse(payload) as OpenAiChunk;
            const delta = chunk.choices?.[0]?.delta;
            // 思考过程与正文分开透出，调用方自行决定是否展示
            if (delta?.reasoning) yield { kind: 'reasoning', text: delta.reasoning };
            if (delta?.content) yield { kind: 'content', text: delta.content };
          } catch {
            this.log.warn('skip malformed SSE payload', { payload: payload.slice(0, 200) });
          }
        }
        sep = buffer.indexOf('\n\n');
      }
    }
  }
}

let client: LlmClient | null = null;

export function getLlmClient(): LlmClient {
  if (!client) client = new LlmClient();
  return client;
}

/**
 * 判断一个错误是否属于「LLM 不可达」（连不上/服务端 5xx），而不是「这次任务本身有问题」。
 *
 * 用途：worker 据此把 job 退回 pending 且**不递增 retries**，避免推理服务停机时
 * 把整批任务逐条打成 failed（等 LLM 恢复后却已无人可重试）。
 *
 * 关键区分：超时/主动中断（TimeoutError、AbortError、"aborted due to timeout"、body 超时）
 * **不算**不可达 —— 那是单次任务太长导致的，仍走原有重试计数逻辑，否则会无限重跑同一条长任务。
 */
export function isLlmUnavailableError(err: unknown): boolean {
  const e = err as { message?: string; code?: string; cause?: { message?: string; code?: string } };
  const text = [e?.message, e?.code, e?.cause?.message, e?.cause?.code]
    .filter((v): v is string => typeof v === 'string' && v !== '')
    .join(' ');
  // 注意只排除「我们自己设的整次调用超时」（AbortSignal.timeout → TimeoutError/aborted due to timeout）
  // 与 undici 的 body 超时；undici 的「连接超时」（UND_ERR_CONNECT_TIMEOUT）属于不可达，不能排除。
  if (/aborted due to timeout|TimeoutError|AbortError|BODY_TIMEOUT/i.test(text)) return false;
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up/i.test(text)) {
    return true;
  }
  // 网关/上游 5xx：进程在但推理服务不可用，同样按「不可达」处理
  return /LLM (?:stream|request) failed: 5\d\d/.test(text);
}