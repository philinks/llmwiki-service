import type { ChatMessage } from '../llm';

/**
 * 两步 CoT 的提示词（设计文档 §4.2）：
 *   第 1 步 analyze —— 只输出 JSON 的结构化分析（主题/实体/关系/矛盾/建议页面）；
 *   第 2 步 generate —— 按 `---BEGIN FILE: <path>---` 协议输出多页 Markdown。
 * 之所以拆两步：一步直出容易「边想边写」导致长文被截断且无法复用既有页；
 * 先分析再生成，可把分析结果与实际页面路径固定下来，也便于失败时只重试一步。
 */

export interface AnalysisEntity {
  name: string;
  type: string;
}

export interface AnalysisRelation {
  from: string;
  to: string;
  kind: string;
}

export interface SuggestedPage {
  path: string;
  type: string;
  title: string;
}

export interface Analysis {
  summary: string;
  topics: string[];
  entities: AnalysisEntity[];
  relations: AnalysisRelation[];
  contradictions: string[];
  suggested_pages: SuggestedPage[];
}

/** 注入 purpose/schema 作为「规则层」上下文，限定 LLM 的页面类型与字段写法。 */
function guidanceBlock(purpose: string, schema: string): string {
  return [
    '【wiki purpose（方向意图）】',
    purpose.trim() || '（未定义，请遵循通用知识库写法）',
    '',
    '【wiki schema（页面类型与字段规则，必须遵守）】',
    schema.trim() || '（未定义，请使用 entity/concept/source/query/synthesis/comparison 六种类型）',
  ].join('\n');
}

export function buildAnalyzePrompt(
  docText: string,
  opts: { purpose: string; schema: string },
): ChatMessage[] {
  const system = [
    '你是「LLM Wiki」知识库编译器的分析阶段。你的任务不是写 wiki 页，而是先读懂原始文档，产出结构化分析，供下一步生成页面时复用。',
    '必须只输出一个 JSON 对象：不要输出任何解释文字，不要用 ```json 代码围栏包裹。',
    '',
    guidanceBlock(opts.purpose, opts.schema),
  ].join('\n');

  const user = [
    '请阅读下面的原始文档，输出以下结构的 JSON：',
    '',
    '{',
    '  "summary": "文档的一句话摘要",',
    '  "topics": ["主题1", "主题2"],',
    '  "entities": [{ "name": "实体名", "type": "entity" }],',
    '  "relations": [{ "from": "实体A", "to": "实体B", "kind": "关系类型（如 属于/依赖/对比）" }],',
    '  "contradictions": ["与常识或文档内部自相矛盾之处，无则空数组"],',
    '  "suggested_pages": [{ "path": "entities/实体名.md", "type": "entity", "title": "实体名" }]',
    '}',
    '',
    '要求：',
    '1. 只输出 JSON 对象本身，第一个字符必须是 {，最后一个字符必须是 }。',
    '2. suggested_pages[].path 必须是相对 wiki 根目录的路径，形如 entities/xxx.md、concepts/xxx.md、sources/xxx.md；'
      + '不得使用绝对路径，不得包含 ".."。',
    '3. path 的文件名用页面主题命名（可用中文），不要包含空格与特殊字符之外的杂项。',
    '4. 页面数量控制在 1~8 个，只对真正值得独立成页的实体/概念建页；纯细节不要建页。',
    '',
    '=== 原始文档开始 ===',
    docText,
    '=== 原始文档结束 ===',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export function buildGeneratePrompt(
  docText: string,
  analysis: Analysis,
  existingPages: Array<{ path: string; title: string | null }>,
): ChatMessage[] {
  // 已有页面清单的作用：让 LLM 复用/链接既有页，而不是每次 ingest 都重复建同名页
  const MAX_LISTED = 300;
  const listed = existingPages.slice(0, MAX_LISTED);
  const listLines =
    listed.length === 0
      ? '（当前 wiki 为空，可自由建页）'
      : listed.map((p) => `- ${p.path}${p.title ? `（标题：${p.title}）` : ''}`).join('\n')
        + (existingPages.length > listed.length
          ? `\n（列表已截断，共 ${existingPages.length} 页）`
          : '');

  const system = [
    '你是「LLM Wiki」知识库编译器。你的任务是根据分析结果，生成或更新 wiki 的 Markdown 页面。',
    '输出必须是「文件块」序列，格式严格如下（每页一个块，块之间不要写任何其它文字）：',
    '',
    '---BEGIN FILE: <相对路径>.md---',
    '---',
    'type: <页面类型>',
    'title: "<页面标题>"',
    'tags: [tag1, tag2]',
    'source: <原始来源路径>',
    '---',
    '',
    '# <页面标题>',
    '（正文，使用 [[path]] 互链）',
    '---END FILE---',
  ].join('\n');

  const user = [
    '【已有 wiki 页面（必须优先复用/链接这些页面，不要重复建同名页）】',
    listLines,
    '',
    '【本来源的结构化分析（第 1 步 CoT 结果）】',
    JSON.stringify(analysis, null, 2),
    '',
    '【输出要求】',
    '1. 每个页面一个文件块，路径必须是相对 wiki 根目录的路径（如 concepts/持久化知识库.md），'
      + '不得使用绝对路径，不得包含 ".."。',
    '2. 每页正文必须以 YAML frontmatter 开头，至少包含 type / title / tags / source 四个字段。',
    '3. 正文用 [[path]] 或 [[页面标题]] 互链；指向上面「已有页面」时，路径必须与既有路径完全一致。',
    '4. 与既有页面内容矛盾之处，用 `> [!warning] 冲突` 引用块在正文中指出冲突双方，交由人工审核。',
    '5. 正文里不要出现 ---END FILE--- 字样（除非它出现在 ``` 代码围栏内部）；'
      + '否则会被当成块结束标记，导致页面被截断。',
    '6. 只输出文件块，不要输出任何块外说明、问候或总结。',
    '',
    '【原始文档】',
    docText,
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * 从 LLM 输出里提取分析 JSON：允许被 ```json 包裹或前后带解释文字，
 * 取第一个 `{` 到最后一个 `}`。解析失败抛错，由上层决定是否重试。
 */
export function parseAnalysisJson(text: string): Analysis {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('分析输出中找不到 JSON 对象（缺少 { }）');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new Error(`分析输出 JSON 解析失败: ${String(err)}`);
  }

  const obj = record(parsed);
  if (!obj) throw new Error('分析输出不是 JSON 对象');

  // 字段级兜底：LLM 偶尔漏字段/类型漂移，缺失一律按空值处理，避免上层崩溃
  return {
    summary: typeof obj.summary === 'string' ? obj.summary : '',
    topics: stringArray(obj.topics),
    entities: (Array.isArray(obj.entities) ? obj.entities : [])
      .map((e) => {
        const r = record(e);
        return r ? { name: String(r.name ?? ''), type: String(r.type ?? 'entity') } : null;
      })
      .filter((e): e is AnalysisEntity => e !== null && e.name !== ''),
    relations: (Array.isArray(obj.relations) ? obj.relations : [])
      .map((rel) => {
        const r = record(rel);
        return r
          ? { from: String(r.from ?? ''), to: String(r.to ?? ''), kind: String(r.kind ?? 'related') }
          : null;
      })
      .filter((r): r is AnalysisRelation => r !== null && r.from !== '' && r.to !== ''),
    contradictions: stringArray(obj.contradictions),
    suggested_pages: (Array.isArray(obj.suggested_pages) ? obj.suggested_pages : [])
      .map((p) => {
        const r = record(p);
        if (!r) return null;
        const path = typeof r.path === 'string' ? r.path : '';
        return path ? { path, type: String(r.type ?? 'concept'), title: String(r.title ?? '') } : null;
      })
      .filter((p): p is SuggestedPage => p !== null),
  };
}