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

/** 从文档里抽出的候选插图（只给 LLM 元数据：它看不到图片内容）。 */
export interface CandidateImage {
  /** 清单编号，后续 LLM 用它指代这张图。 */
  id: number;
  /** 所在页码；docx 无页概念、网页文章没有页码时为 0。 */
  page: number;
  width: number;
  height: number;
  /**
   * 紧邻图片的原文文字。只有「没有页码」的来源（网页文章）才有，
   * 此时它是 LLM 判断这张图讲什么、该挂到哪一页的唯一线索。
   */
  hint?: string;
}

/** LLM 对一张候选图的归属判断。 */
export interface AnalysisImage {
  id: number;
  /** 归属的 wiki 页面路径，必须来自 suggested_pages。 */
  forPage: string;
  caption: string;
}

export interface Analysis {
  summary: string;
  topics: string[];
  entities: AnalysisEntity[];
  relations: AnalysisRelation[];
  contradictions: string[];
  suggested_pages: SuggestedPage[];
  images: AnalysisImage[];
}

/** 候选插图清单：图片内容不可见，因此页码（或紧邻文字）是 LLM 唯一的判断依据。 */
function candidateImageLines(images: CandidateImage[]): string {
  if (images.length === 0) return '（本文档没有抽取到候选插图）';
  return images
    .map((img) => {
      const base = `id=${img.id} page=${img.page} ${img.width}x${img.height}`;
      return img.hint ? `${base} near="${img.hint}"` : base;
    })
    .join('\n');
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
  opts: { purpose: string; schema: string; images: CandidateImage[] },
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
    '  "suggested_pages": [{ "path": "entities/实体名.md", "type": "entity", "title": "实体名" }],',
    '  "images": [{ "id": 1, "for_page": "concepts/xxx.md", "caption": "图注" }]',
    '}',
    '',
    '要求：',
    '1. 只输出 JSON 对象本身，第一个字符必须是 {，最后一个字符必须是 }。',
    '2. suggested_pages[].path 必须是相对 wiki 根目录的路径，形如 entities/xxx.md、concepts/xxx.md、sources/xxx.md；'
      + '不得使用绝对路径，不得包含 ".."。',
    '3. path 的文件名用页面主题命名（可用中文），不要包含空格与特殊字符之外的杂项。',
    '4. 页面数量控制在 1~8 个，只对真正值得独立成页的实体/概念建页；纯细节不要建页。',
    '',
    '【候选插图】',
    '这些图是从文档里抽出的、已过滤掉图标与水印的候选插图。你无法查看图片内容，'
      + '只能用「它所在的页码」和你从该页文字读到的信息来判断它的用途。'
      + '页码为 0 表示来源没有页码（如网页文章），此时看 near= 里的文字——'
      + '那是该图紧邻的前一段原文，用它判断这张图讲的是什么、该挂到哪一页。',
    candidateImageLines(opts.images),
    '',
    '对候选插图逐一判断：',
    '5. 只保留确实承载信息的图（结构图、示意图、曲线、参数表截图等）；判断不出用途、'
      + '或与任何一页都无关的，不要输出。',
    '6. for_page 必须是上面 suggested_pages 里出现过的 path（这张图应挂到哪一页）。',
    '7. caption 用中文，写成「该页主题 + 位置」这类中性描述：有页码时写成'
      + '「光模块接口速率一览（原文第 12 页）」，页码为 0 时写成「光模块接口速率一览（原文配图）」，'
      + '不要编造页码。不要描述你在图里看到的东西——你看不到图，'
      + '臆造图里细节会让读者误以为图注来自图片本身。',
    '8. 没有候选插图时输出 "images": []。',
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

/** 已落盘的插图：ref 是唯一允许在正文里使用的引用路径。 */
export interface PlacedImage {
  pagePath: string;
  ref: string;
  page: number;
  caption: string;
}

/** 插图引用清单：告诉 LLM「哪一页要插哪张图、图注写什么、路径必须逐字照抄」。 */
function placedImageLines(images: PlacedImage[]): string {
  if (images.length === 0) return '（本来源没有可插入的插图，正文不要出现任何图片引用）';
  return images
    .map((img) => {
      // 页码为 0 的来源（网页文章）没有页概念，不能对它说「来自第 0 页」
      const source = img.page > 0 ? `原文第 ${img.page} 页` : '原文配图';
      return `- 页面 ${img.pagePath}：在相关小节下插入 ![${img.caption}](${img.ref})（该图来自${source}）`;
    })
    .join('\n');
}

export function buildGeneratePrompt(
  docText: string,
  analysis: Analysis,
  existingPages: Array<{ path: string; title: string | null }>,
  images: PlacedImage[] = [],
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
    '7. 下面列出的插图必须被插入：图片路径逐字照抄，不得改写、不得编造清单之外的图片路径；'
      + '图片单独成行、前后各留一个空行，同一张图只插入一次。',
    '',
    '【本来源的插图】',
    placedImageLines(images),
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
    // 图片归属：id 必须是正整数（后面要拿它回查候选清单），for_page / caption 缺失则丢弃该条
    images: (Array.isArray(obj.images) ? obj.images : [])
      .map((item) => {
        const r = record(item);
        if (!r) return null;
        const id = Number(r.id);
        const forPage = typeof r.for_page === 'string' ? r.for_page.trim() : '';
        const caption = typeof r.caption === 'string' ? r.caption.trim() : '';
        if (!Number.isInteger(id) || id <= 0 || !forPage || !caption) return null;
        return { id, forPage, caption };
      })
      .filter((item): item is AnalysisImage => item !== null),
  };
}