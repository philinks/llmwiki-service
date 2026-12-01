-- LLM Wiki 数据模型（对应设计文档 §4.1 / §10.1）
-- 该脚本由 kustomization.yaml 注入为 ConfigMap llmwiki-db-init，
-- 在 PostgreSQL 数据目录首次初始化时自动执行。

-- pg_trgm 用于中文等场景的子串检索（ILIKE '%kw%' 走 GIN 索引）
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------- projects
CREATE TABLE IF NOT EXISTS projects (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT UNIQUE NOT NULL,
  purpose_md  TEXT,                                  -- purpose.md：wiki 的方向意图
  schema_md   TEXT,                                  -- schema.md：页面类型/字段规则
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- sources（不可变原始材料）
CREATE TABLE IF NOT EXISTS sources (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,                         -- 相对 raw_root 的路径
  doc_type    TEXT,                                  -- pdf / md / txt / docx ...
  origin_url  TEXT,                                  -- 仅「粘贴 URL 导入」的来源非空，记录原文链接
  sha256      TEXT,                                  -- 当前内容的哈希（上传/导入时即更新）
  ingested_sha256 TEXT,                              -- 最近一次成功 ingest 时的内容哈希，用于增量跳过
  size_bytes  BIGINT,
  status      TEXT NOT NULL DEFAULT 'pending',       -- pending/ingesting/done/failed
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, path)
);
CREATE INDEX IF NOT EXISTS sources_project_idx ON sources (project_id, status);

-- ---------------------------------------------------------------- wiki_pages（LLM 生成的 Markdown 页）
CREATE TABLE IF NOT EXISTS wiki_pages (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,                         -- 相对 wiki_root，如 concepts/持久化知识库.md
  type        TEXT,                                  -- entity / concept / source / query / synthesis / comparison
  title       TEXT,
  frontmatter JSONB,
  body        TEXT,
  checksum    TEXT,                                  -- 用于跳过无变化的落盘
  source_id   UUID REFERENCES sources(id) ON DELETE SET NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, path)
);
CREATE INDEX IF NOT EXISTS wiki_pages_project_type_idx ON wiki_pages (project_id, type);
CREATE INDEX IF NOT EXISTS wiki_pages_title_trgm ON wiki_pages USING GIN (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS wiki_pages_path_trgm ON wiki_pages USING GIN (path gin_trgm_ops);
CREATE INDEX IF NOT EXISTS wiki_pages_body_trgm ON wiki_pages USING GIN (body gin_trgm_ops);
CREATE INDEX IF NOT EXISTS wiki_pages_fts ON wiki_pages
  USING GIN (to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(body, '')));

-- ---------------------------------------------------------------- wiki_links（图邻接表）
CREATE TABLE IF NOT EXISTS wiki_links (
  from_page   UUID NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
  to_page     UUID NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
  link_type   TEXT NOT NULL DEFAULT 'wikilink',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (from_page, to_page, link_type)
);
CREATE INDEX IF NOT EXISTS wiki_links_to_idx ON wiki_links (to_page);

-- ---------------------------------------------------------------- ingest_jobs（持久化队列）
CREATE TABLE IF NOT EXISTS ingest_jobs (
  id          BIGSERIAL PRIMARY KEY,
  source_id   UUID NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  state       TEXT NOT NULL DEFAULT 'pending',       -- pending/running/done/failed/cancelled
  retries     INT NOT NULL DEFAULT 0,
  progress    INT NOT NULL DEFAULT 0,                -- 0-100，供前端进度条
  message     TEXT,                                  -- 当前阶段描述
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 队列取任务：按创建时间串行消费
CREATE INDEX IF NOT EXISTS ingest_jobs_queue_idx ON ingest_jobs (state, created_at);
CREATE INDEX IF NOT EXISTS ingest_jobs_source_idx ON ingest_jobs (source_id);

-- ---------------------------------------------------------------- wiki_communities（Louvain/社区发现产物）
CREATE TABLE IF NOT EXISTS wiki_communities (
  project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  community_id  INT NOT NULL,
  page_id       UUID NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
  size          INT NOT NULL,
  cohesion      REAL NOT NULL,                       -- 社区内聚度（内部边 / 可能边）
  computed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, community_id, page_id)
);
CREATE INDEX IF NOT EXISTS wiki_communities_page_idx ON wiki_communities (page_id);

-- ---------------------------------------------------------------- page_views（词条访问量，按天累加）
-- 只存「某领域某页某天被打开了几次」的计数，不存单次明细：
-- 统计页只需要按天汇总与词条排行，明细会让表随访问量无限增长且没有查询价值。
-- day 用北京时间的自然日，与其它统计口径一致；页面被删除后历史访问量仍保留（path 是快照）。
CREATE TABLE IF NOT EXISTS page_views (
  project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  page_path   TEXT NOT NULL,
  day         DATE NOT NULL,
  views       INT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, page_path, day)
);
CREATE INDEX IF NOT EXISTS page_views_day_idx ON page_views (project_id, day);

-- ---------------------------------------------------------------- 默认项目
INSERT INTO projects (name, purpose_md)
VALUES ('default', '个人/团队知识库：把原始文档编译为持久、互相链接的 wiki。')
ON CONFLICT (name) DO NOTHING;