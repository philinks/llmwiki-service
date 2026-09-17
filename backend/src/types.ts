/** 跨 API / Worker 共享的数据行类型（与 db/schema.sql 对齐）。 */

export interface ProjectRow {
  id: string;
  name: string;
  purpose_md: string | null;
  schema_md: string | null;
}

export interface SourceRow {
  id: string;
  project_id: string;
  path: string;
  doc_type: string | null;
  sha256: string | null;
  ingested_sha256: string | null;
  size_bytes: string | null;
  status: string;
}

export interface WikiPageRow {
  id: string;
  project_id: string;
  path: string;
  type: string | null;
  title: string | null;
  frontmatter: Record<string, unknown> | null;
  body: string | null;
  checksum: string | null;
  source_id: string | null;
  updated_at: Date;
}

export interface IngestJobRow {
  id: string; // BIGSERIAL 经 pg 返回为 string
  source_id: string;
  state: 'pending' | 'running' | 'done' | 'failed' | 'cancelled';
  retries: number;
  progress: number;
  message: string | null;
  error: string | null;
}

/** 供图谱计算使用的页面元数据。 */
export interface PageNodeMeta {
  id: string;
  type: string | null;
  sourceId: string | null;
}