import type { Graph } from './relevance';

/**
 * 社区发现：Louvain 的标签传播简化实现（确定性、无外部依赖）。
 * 输出社区划分与内聚度，供前端图谱视图与 CronJob（graph-rebuild）落库使用。
 * 内聚度低于 0.15 的社区按参考项目惯例标记为「稀疏」。
 */

export const SPARSE_COHESION_THRESHOLD = 0.15;

export interface Community {
  id: number;
  members: string[];
  cohesion: number;
  sparse: boolean;
}

function undirectedNeighbors(g: Graph, id: string): Set<string> {
  const set = new Set<string>();
  for (const t of g.out.get(id) ?? []) set.add(t);
  for (const s of g.in.get(id) ?? []) set.add(s);
  return set;
}

export function detectCommunities(g: Graph, maxRounds = 20): Community[] {
  // 标签传播：每个节点取邻居中出现次数最多的标签；票数相同时取字典序最小标签，保证结果稳定
  const labels = new Map<string, string>();
  for (const id of g.nodes.keys()) labels.set(id, id);

  const order = [...g.nodes.keys()].sort();
  for (let round = 0; round < maxRounds; round += 1) {
    let changed = false;
    for (const id of order) {
      const votes = new Map<string, number>();
      for (const n of undirectedNeighbors(g, id)) {
        const label = labels.get(n);
        if (!label) continue;
        votes.set(label, (votes.get(label) ?? 0) + 1);
      }
      if (votes.size === 0) continue;

      let best = labels.get(id)!;
      let bestCount = -1;
      for (const [label, count] of [...votes.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (count > bestCount) {
          best = label;
          bestCount = count;
        }
      }
      if (best !== labels.get(id)) {
        labels.set(id, best);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const grouped = new Map<string, string[]>();
  for (const [id, label] of labels) {
    const arr = grouped.get(label) ?? [];
    arr.push(id);
    grouped.set(label, arr);
  }

  const communities: Community[] = [];
  let nextId = 0;
  for (const members of [...grouped.values()].sort((a, b) => b.length - a.length)) {
    const cohesion = cohesionOf(g, members);
    communities.push({
      id: nextId,
      members: members.sort(),
      cohesion,
      sparse: cohesion < SPARSE_COHESION_THRESHOLD,
    });
    nextId += 1;
  }
  return communities;
}

/** 内聚度 = 社区内部边数 / 社区内可能的边数（无向）。 */
export function cohesionOf(g: Graph, members: string[]): number {
  if (members.length < 2) return 1;
  const set = new Set(members);
  let internal = 0;
  for (const m of members) {
    for (const t of g.out.get(m) ?? []) if (set.has(t)) internal += 1;
  }
  const possible = (members.length * (members.length - 1)) / 2;
  return possible === 0 ? 0 : Math.min(internal / possible, 1);
}