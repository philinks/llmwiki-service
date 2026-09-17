import { closePool, query, queryOne, withTransaction } from '../db';
import { detectCommunities, SPARSE_COHESION_THRESHOLD } from '../graph/community';
import { loadGraph } from '../graph/store';

/**
 * 周期性社区重建（CronJob，见 deploy/k8s/60-cronjob-graph.yaml；设计文档 §4.4）。
 * 对每个 project：loadGraph → detectCommunities（Louvain 简化实现）→ 事务内整体替换 wiki_communities。
 * 用法：node dist/worker/community-rebuild.js [--project=<name>]
 */

type ProjectRow = { id: string; name: string };

function parseProjectArg(argv: string[]): string | null {
  for (const arg of argv) {
    if (arg.startsWith('--project=')) return arg.slice('--project='.length).trim() || null;
  }
  return null;
}

async function loadProjects(name: string | null): Promise<ProjectRow[]> {
  if (name) {
    const row = await queryOne<ProjectRow>(`SELECT id, name FROM projects WHERE name = $1`, [name]);
    if (!row) throw new Error(`project 不存在: ${name}`);
    return [row];
  }
  return query<ProjectRow>(`SELECT id, name FROM projects ORDER BY name`);
}

async function rebuildProject(project: ProjectRow): Promise<void> {
  const result = await rebuildProjectCommunities(project.id);
  process.stdout.write(
    `[community-rebuild] project=${project.name} nodes=${result.nodes} `
      + `communities=${result.communities} sparse=${result.sparse} `
      + `(cohesion < ${SPARSE_COHESION_THRESHOLD})\n`,
  );
}

/**
 * 重建单个 project 的社区划分（Louvain 简化实现），整体替换 wiki_communities。
 *
 * ingest 完成后会调用它（见 worker/ingest.ts），让新页面的社区归属立即可用，
 * 不必等下一天的 CronJob；因此这里不负责日志与进程退出，只返回统计结果。
 */
export async function rebuildProjectCommunities(projectId: string): Promise<{
  nodes: number;
  communities: number;
  sparse: number;
}> {
  const graph = await loadGraph(projectId);
  const communities = detectCommunities(graph);
  const sparse = communities.filter((c) => c.sparse).length;

  await withTransaction(async (client) => {
    // 整体替换：先清空该项目旧划分，再批量写入（社区 id 每次重算都会变，增量更新无意义）
    await client.query(`DELETE FROM wiki_communities WHERE project_id = $1`, [projectId]);
    for (const community of communities) {
      if (community.members.length === 0) continue;
      await client.query(
        `INSERT INTO wiki_communities (project_id, community_id, page_id, size, cohesion, computed_at)
         SELECT $1::uuid, $2::int, t, $3::int, $4::real, now()
           FROM unnest($5::uuid[]) AS t
         ON CONFLICT DO NOTHING`,
        [projectId, community.id, community.members.length, community.cohesion, community.members],
      );
    }
  });

  return { nodes: graph.nodes.size, communities: communities.length, sparse };
}

async function main(): Promise<void> {
  const name = parseProjectArg(process.argv.slice(2));
  const projects = await loadProjects(name);
  if (projects.length === 0) {
    process.stdout.write('[community-rebuild] 没有可处理的 project\n');
    return;
  }
  for (const project of projects) {
    await rebuildProject(project);
  }
}

// 被 ingest worker import 时不要执行脚本主体（否则每次 ingest 都会跑全量 project）
if (require.main === module) {
  main()
    .then(async () => {
      await closePool().catch(() => undefined);
      process.exit(0);
    })
    .catch(async (err: unknown) => {
      process.stderr.write(`[community-rebuild] failed: ${String(err)}\n`);
      await closePool().catch(() => undefined);
      process.exit(1);
    });
}