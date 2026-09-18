import { Router } from 'express';
import { createLogger } from '../../logger';
import { getLlmClient, type ChatMessage } from '../../llm';
import { search, type SearchHit } from '../../search';
import { resolveProjectScope } from './health';

/**
 * 问答：SSE 流式透传（设计文档 §3.2 查询流 / §4.3）。
 * 事件序列：citations → (reasoning | delta)* → done（异常 → error），每个事件为 `data: {json}\n\n`。
 * reasoning 为推理模型的思考过程（非推理模型则不会出现该事件）。
 */

export const chatRouter = Router();

const log = createLogger({ mod: 'api.chat' });

/** 作为上下文的 Top 命中数：兼顾召回与 prompt 体积/首 token 延迟。 */
const CITATION_LIMIT = 8;

const SYSTEM_PROMPT = [
  '你是 LLM Wiki 的问答助手。',
  '只依据用户消息中给出的 wiki 片段回答，不使用片段之外的知识，也不要编造内容。',
  '在正文中用 [[path]] 标注引用来源（path 为片段对应的 wiki 页面相对路径）。',
  '片段可能来自不同知识领域，回答涉及多个领域时请指明各自来自哪个领域；',
  '若不同领域的片段存在矛盾，要分别说明而不是合并成一句。',
  '如果片段无法支撑答案，请明确说明「根据现有 wiki 片段无法回答」，并指出还缺哪些信息。',
].join('\n');

/** 组装 prompt：把检索片段作为唯一事实来源，并标注每个片段所属领域。 */
function buildMessages(
  question: string,
  hits: SearchHit[],
  nameOf: (projectId: string) => string | null,
): ChatMessage[] {
  const context =
    hits.length > 0
      ? hits
          .map((h) => {
            const domain = nameOf(h.projectId);
            return `[[${h.path}]] (${domain ? `领域=${domain}, ` : ''}type=${h.type ?? 'unknown'}, title=${h.title ?? h.path})\n${h.snippet}`;
          })
          .join('\n\n')
      : '（本次未检索到任何相关 wiki 片段）';

  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: `以下是检索到的 wiki 片段：\n\n${context}\n\n问题：${question}` },
  ];
}

/** POST /api/chat  body: { project?, question } → text/event-stream */
chatRouter.post('/chat', async (req, res, next) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  const projectName =
    typeof body.project === 'string' && body.project.trim() !== '' ? body.project.trim() : null;

  if (question === '') {
    res.status(400).json({ error: { message: 'question is required' } });
    return;
  }

  try {
    const scope = await resolveProjectScope(projectName);
    if (!scope) {
      res.status(404).json({ error: { message: `project not found: ${projectName ?? ''}` } });
      return;
    }
    const nameOf = (projectId: string): string | null => scope.nameById.get(projectId) ?? null;

    // 先检索（search 内部含中文 2-gram 分词）：此阶段失败仍可返回普通 JSON 5xx，故放在建流之前
    const { hits } = await search(scope.ids, question, CITATION_LIMIT);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    // 关闭反向代理（Nginx/Ingress）侧缓冲，保证逐块下发
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const send = (payload: unknown): void => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    send({
      type: 'citations',
      items: hits.map((h) => ({
        id: h.id,
        path: h.path,
        title: h.title,
        projectName: nameOf(h.projectId),
      })),
    });

    // 客户端断开 → 中止上游 LLM 流，避免推理资源空跑
    const controller = new AbortController();
    let aborted = false;
    req.on('close', () => {
      aborted = true;
      controller.abort();
    });

    try {
      const stream = getLlmClient().chatStream(buildMessages(question, hits, nameOf), {
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (aborted) break;
        // 推理模型的思考过程单独成一类事件：思考期实测可达数十秒且不产出正文，
        // 若只转发正文，前端在这段时间里完全没有反馈，看起来像卡死。
        if (chunk.kind === 'reasoning') send({ type: 'reasoning', text: chunk.text });
        else send({ type: 'delta', text: chunk.text });
      }
      if (!aborted) send({ type: 'done' });
    } catch (err) {
      if (!aborted) {
        log.error('chat stream failed', { project: projectName ?? '*', err: String(err) });
        send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      res.end();
    }
  } catch (err) {
    next(err);
  }
});