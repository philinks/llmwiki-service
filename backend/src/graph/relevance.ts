import type { PageNodeMeta } from '../types';

/**
 * 4-信号关联模型（对齐设计文档 §4.4 与参考项目 graph-relevance.ts）。
 *
 *   score = 3.0 × directLink   （[[wikilink]] 直接相连）
 *         + 4.0 × sourceOverlap（共享同一 raw source —— 权重最高：来源追溯 > 显式引用）
 *         + 1.5 × adamicAdar   （共同邻居的度数加权）
 *         + 1.0 × typeAffinity （entity↔concept 等类型亲和）
 */

export const WEIGHTS = {
  directLink: 3.0,
  sourceOverlap: 4.0,
  commonNeighbor: 1.5,
  typeAffinity: 1.0,
} as const;

/** 类型亲和：两个页面类型之间存在语义互补关系时给一分。 */
export const TYPE_AFFINITY: Record<string, readonly string[]> = {
  entity: ['concept', 'source', 'comparison'],
  concept: ['entity', 'synthesis', 'comparison'],
  source: ['entity', 'concept', 'synthesis'],
  synthesis: ['concept', 'source', 'comparison'],
  comparison: ['entity', 'concept', 'synthesis'],
  query: ['concept', 'entity'],
};

export interface Graph {
  nodes: Map<string, PageNodeMeta>;
  /** 出边：from → to（[[wikilink]] 方向） */
  out: Map<string, Set<string>>;
  /** 入边：to → from（反向索引，便于回源） */
  in: Map<string, Set<string>>;
}

export function buildGraph(nodes: PageNodeMeta[], edges: Array<{ from: string; to: string }>): Graph {
  const g: Graph = { nodes: new Map(), out: new Map(), in: new Map() };
  for (const n of nodes) {
    g.nodes.set(n.id, n);
    g.out.set(n.id, new Set());
    g.in.set(n.id, new Set());
  }
  for (const e of edges) {
    if (!g.nodes.has(e.from) || !g.nodes.has(e.to)) continue;
    g.out.get(e.from)!.add(e.to);
    g.in.get(e.to)!.add(e.from);
  }
  return g;
}

function degree(g: Graph, id: string): number {
  return (g.out.get(id)?.size ?? 0) + (g.in.get(id)?.size ?? 0);
}

function neighbors(g: Graph, id: string): Set<string> {
  const set = new Set<string>();
  for (const t of g.out.get(id) ?? []) set.add(t);
  for (const s of g.in.get(id) ?? []) set.add(s);
  return set;
}

/** Adamic-Adar：共同邻居按 1/log(degree) 加权，hub 邻居价值更低。 */
export function adamicAdar(g: Graph, a: string, b: string): number {
  const na = neighbors(g, a);
  const nb = neighbors(g, b);
  let score = 0;
  for (const shared of na) {
    if (!nb.has(shared)) continue;
    score += 1 / Math.log(Math.max(degree(g, shared), 2));
  }
  return score;
}

export function calculateRelevance(g: Graph, target: string, candidate: string): number {
  if (target === candidate) return 0;
  const a = g.nodes.get(target);
  const b = g.nodes.get(candidate);
  if (!a || !b) return 0;

  let score = 0;

  if (g.out.get(target)?.has(candidate) || g.out.get(candidate)?.has(target)) {
    score += WEIGHTS.directLink;
  }

  if (a.sourceId && a.sourceId === b.sourceId) {
    score += WEIGHTS.sourceOverlap;
  }

  score += WEIGHTS.commonNeighbor * adamicAdar(g, target, candidate);

  if (a.type && b.type && a.type !== b.type) {
    if (TYPE_AFFINITY[a.type]?.includes(b.type)) score += WEIGHTS.typeAffinity;
  }

  return score;
}

/** 与目标页关联度最高的邻居页（排除自身）。 */
export function relatedPages(g: Graph, target: string, limit = 10): Array<{ id: string; score: number }> {
  const candidates = new Set<string>();
  for (const n of neighbors(g, target)) candidates.add(n);
  // 二跳候选：覆盖「共享来源但无直接链接」的页面
  for (const n of [...candidates]) {
    for (const nn of neighbors(g, n)) if (nn !== target) candidates.add(nn);
  }

  return [...candidates]
    .map((id) => ({ id, score: calculateRelevance(g, target, id) }))
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, limit);
}