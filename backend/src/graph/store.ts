import { query } from '../db';
import type { PageNodeMeta } from '../types';
import { buildGraph, type Graph } from './relevance';

/** 从 DB 载入项目图谱（节点 = wiki_pages，边 = wiki_links）。 */
export async function loadGraph(projectId: string): Promise<Graph> {
  const nodes = await query<{ id: string; type: string | null; source_id: string | null }>(
    'SELECT id, type, source_id FROM wiki_pages WHERE project_id = $1',
    [projectId],
  );
  const edges = await query<{ from_page: string; to_page: string }>(
    `SELECT l.from_page, l.to_page
       FROM wiki_links l
       JOIN wiki_pages p ON p.id = l.from_page
      WHERE p.project_id = $1`,
    [projectId],
  );
  const meta: PageNodeMeta[] = nodes.map((n) => ({ id: n.id, type: n.type, sourceId: n.source_id }));
  return buildGraph(meta, edges.map((e) => ({ from: e.from_page, to: e.to_page })));
}