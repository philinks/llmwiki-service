# LLM Wiki — Kubernetes 部署设计文档

> 面向 k8s 集群托管的 **LLM Wiki** 服务化设计。
> 模式参考开源项目 [nashsu/llm\_wiki](https://github.com/nashsu/llm_wiki)（其思想源自 Andrej Karpathy 的 "LLM Wiki" 模式），LLM 能力复用**集群内已部署的 OpenAI 兼容推理服务**，将原先的桌面级应用改造为可水平伸缩、可运维的 Web 服务。

***

## 目录

1. [背景与目标](#1-背景与目标)
2. [参考项目架构分析](#2-参考项目架构分析)
3. [总体架构](#3-总体架构)
4. [核心模块设计](#4-核心模块设计)
5. [Kubernetes 部署架构](#5-kubernetes-部署架构)
6. [配置项设计](#6-配置项设计)
7. [技术栈选型](#7-技术栈选型)
8. [分阶段实施计划](#8-分阶段实施计划)
9. [风险与注意事项](#9-风险与注意事项)
10. [附录](#10-附录)

***

## 1. 背景与目标

### 1.1 背景

传统 RAG 每次查询都重新「切片 → 向量检索 → 现场生成」，状态无累积、跨会话遗忘、且无法发现并维护源之间的矛盾。LLM Wiki 模式与之相反：**LLM 阅读原始材料，增量构建并持续维护一个持久的、互相链接的 Markdown 知识库**——知识被「编译」一次并随来源更新，查询时从预构建的 wiki 中检索，而不是每次从零推理。

`nashsu/llm_wiki` 已把该模式落地为一款功能完备的桌面应用（Tauri v2 / Rust + React）。本项目的目标是把这一思路**服务化并部署到 k8s**，使其成为团队共享的、可运维的在线知识库服务。

### 1.2 关键约束（本次已确认）

| 项        | 决策                                                                          |
| -------- | --------------------------------------------------------------------------- |
| LLM 接入形态 | **OpenAI 兼容 API**（集群内推理服务，如 vLLM / KServe / TGI 暴露的 `/v1/chat/completions`） |
| 检索方案     | **仅关键词 + 图谱检索**，第一版不引入向量（不做 LanceDB / embedding）                            |
| 认证方式     | **先不鉴权，内网使用**，后续经 Ingress/网关层补充 OAuth                                       |

### 1.3 目标 (Goals)

- 在 k8s 集群内运行一个 Web 化的 LLM Wiki 服务（前端 + API + 后台任务）。
- 复用集群中已部署的 OpenAI 兼容推理服务作为唯一 LLM 来源。
- 遵循「不可变原始来源 → LLM 生成 wiki → 规则/schema」三层数据模型，保持 Obsidian 兼容（`[[wikilink]]` + YAML frontmatter 的 Markdown 文件）。
- 具备增量 ingest、来源可追溯、知识图谱/关联检索能力。
- 可运维：PVC 持久化、ConfigMap/Secret 配置、温和伸缩、日志与健康探针。

### 1.4 非目标 (Non-Goals)

- 第一版不做向量语义检索（后续通过 OpenAI 兼容 embedding 端点 + LanceDB/外部向量库接入）。
- 第一版不在应用层做复杂鉴权/多租户 RBAC。
- 不追求把 `llm_wiki` 桌面端二进制原样搬上集群；而是**按同一模式做服务化重实现**，保留其核心数据模型与能力。
- 不做跨命名空间、多集群部署的通用编排。

***

## 2. 参考项目架构分析

### 2.1 核心思想：Karpathy 三层架构

```
┌────────────────────────────────────────────────────────────┐
│  raw/sources                                             │
│  (不可变原始材料: PDF → md 抽取 / 网页剪藏 / Office...)    │
│  ——「真相」(truth)，只读，永不修改                         │
└────────────────────────────────────────────────────────────┘
                            │ LLM 阅读、分析、写入
                            ▼
┌────────────────────────────────────────────────────────────┐
│  wiki/                                                     │
│  (LLM 生成的 Markdown 页: entities/ concepts/ sources/     │
│   queries/ synthesis/ comparisons/ ...)                    │
│  ——「编译产物」，带 [[wikilink]] 互链 + YAML frontmatter     │
│  ——与 Obsidian 兼容，可作为 vault 直接打开                  │
└────────────────────────────────────────────────────────────┘
                            │ 约束 LLM 如何写
                            ▼
┌────────────────────────────────────────────────────────────┐
│  schema + purpose.md                                    │
│  (规则/分类 schema，方向意图 purpose)                      │
│  ——「程序员」只需要遵守的约定                              │
└────────────────────────────────────────────────────────────┘
```

- **原始来源不可变**：LLM 只读 `raw/sources`，绝不改写，保证可随时重建/重算 wiki。
- **Wiki 是「代码库」**：LLM 是「程序员」，Obsidian 是「IDE」。知识文件增量累积、互相链接。
- **Schema 是「规则」**：限定实体/概念/来源等页面类型、字段与写法。

### 2.2 参考项目的关键能力（需服务化迁移）

`nashsu/llm_wiki` 的核心能力清单，以及它们在 Web 服务中的落点：

| 参考能力                    | 说明                                                                                                              | 本次服务化落点                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 两步 CoT Ingest           | LLM 先分析、再生成带来源追溯与增量缓存的 wiki 页                                                                                   | 后台 **ingest worker**（串行队列） |
| 多格式文档解析                 | PDF/Office/EPUB/Org/image/web clip                                                                              | worker 内嵌的文档抽取管道           |
| 4-信号知识图谱                | relevance = `directLink:3.0 + sourceOverlap:4.0 + Adamic-Adar:1.5 + typeAffinity:1.0`（源重叠权重最高——**来源追溯 > 显式引用**） | 图谱服务（进程内计算 + DB 邻接表）       |
| Louvain 社区发现            | 自动发现知识簇并按其密度打分                                                                                                  | 图谱服务（周期性离线任务）              |
| 关键词检索                   | 分词检索 wiki 页                                                                                                     | 检索服务（先做关键词）                |
| 持久化 ingest 队列           | 崩溃恢复、取消、重试、进度可视化                                                                                                | 基于 DB 的 job 队列 + 单 worker  |
| Deep Research / 联网      | Tavily/SerpApi 等                                                                                                | **本次不做**（后续可选）             |
| 本地 HTTP API + Skill/MCP | `127.0.0.1:19828` HTTP API 供外部 Agent 检索                                                                         | **升级为集群内正规 HTTP API 服务**   |

> 备注：参考项目是 **Tauri 桌面应用**，前端与 Rust 后端通过 Tauri IPC 通信，并附带本地 HTTP API。服务化时需把后端能力抽离为独立的 HTTP 服务（REST + Server-Sent Events），前端从「桌面内嵌」改为「浏览器访问」。

***

## 3. 总体架构

### 3.1 分层组件图

```mermaid
flowchart TB
    subgraph USER["用户/浏览器（内网）"]
        U["浏览器 SPA"]
    end

    subgraph K8S["Kubernetes 集群"]
        subgraph INGRESS_SUB["Ingress"]
            ING["Ingress / 网关"]
        end

        subgraph FE["前端层 Deployment（无状态，Nginx 托管 React SPA）"]
            SPA["React 前端 + 静态资源"]
        end

        subgraph APISUB["API 层 Deployment（无状态，可多副本）"]
            API_SVC["API 服务<br/>REST + SSE 流式"]
            GRAPH["图谱/关联计算<br/>进程内，就近 API"]
        end

        subgraph WORKER["后台任务层 StatefulSet（单副本串行）"]
            INGEST["Ingest Worker<br/>两步 CoT + 文档解析 + 生成 wiki 页"]
        end

        subgraph LLMSUB["集群内推理服务（OpenAI 兼容，复用已有）"]
            LLM_SVC["LLM 推理服务<br/>/v1/chat/completions"]
        end

        subgraph DATA["数据层"]
            DB[("PostgreSQL<br/>元数据 + job 队列 + 图邻接")]
            PVC[("PVC / RWX<br/>raw + wiki markdown + 索引")]
        end
    end

    U --> ING
    ING --> SPA
    SPA -->|REST/SSE| API_SVC
    API_SVC --> GRAPH
    API_SVC --> DB
    API_SVC --> PVC
    INGEST --> DB
    INGEST --> PVC
    API_SVC -->|OpenAI 兼容| LLM_SVC
    INGEST -->|OpenAI 兼容| LLM_SVC
```

### 3.2 请求/任务两类主流程

**查询流（在线，经 API）**

```mermaid
sequenceDiagram
    participant U as 浏览器
    participant A as API 服务
    participant G as 图谱服务
    participant DB as PostgreSQL
    participant LLM as 集群推理服务

    U->>A: GET /api/search?q=关键词 / POST /api/chat
    A->>DB: 关键词检索 wiki 元数据/正文
    A->>G: 计算相关页面(4信号 relevance)
    DB-->>A: 命中页面列表(带来源追溯)
    A->>LLM: 置上下文流式生成 (chat/completions)
    LLM-->>A: stream tokens
    A-->>U: SSE 流式返回 + 引用页链接
```

**ingest 流（离线，后台 worker）**

```mermaid
sequenceDiagram
    participant U as 用户/上传
    participant A as API 服务
    participant DB as Job 队列
    participant W as Ingest Worker
    participant PV as PVC
    participant LLM as 集群推理服务

    U->>A: 上传文档 / POST /api/ingest
    A->>PV: raw/sources 写入原始文件(不可变)
    A->>DB: enqueue job
    loop 串行消费
        W->>DB: 取下一 job
        W->>PV: 解析 raw(抽取正文/图片)
        W->>LLM: 1) CoT 分析，2) 生成/更新 wiki 页
        W->>PV: 落盘 wiki/*.md (含 frontmatter + [[links]])
        W->>DB: 更新图邻接表 / 来源追溯 / job 状态
    end
```

***

## 4. 核心模块设计

### 4.1 数据模型（三层）

#### 4.1.1 原始层 `raw/sources/`

存储于 PV（RWX），目录结构保留、内容**只读不可变**：

```
raw/sources/
├── <project>/...
│   ├── 2024-annual-report.pdf      # 原始 PDF
│   ├── design-principles.md        # 用户上传/剪藏
│   └── images/...                  # PDF 中抽出的图片(若启用多模态)
```

数据模型（DB 表）：

- `sources(id, project_id, path, doc_type, sha256, status, created_at)`
- sha256 用于去重与增量判断。

#### 4.1.2 Wiki 层 `wiki/`

```
wiki/
├── index.md                 # 内容目录(自动维护, Obsidian 兼容)
├── log.md                   # 操作历史
├── overview.md              # 全局摘要(随更新)
├── entities/                # 人物/组织/产品
├── concepts/                # 理论/方法/技术
├── sources/                 # 来源摘要
├── queries/                 # 保存的对话答案+研究
├── synthesis/               # 跨源分析
└── comparisons/             # 并排比较
```

每页 Markdown 带 **YAML frontmatter** 与 **`[[wikilink]]`** 互链，例如：

```markdown
---
type: concept                     # 页面类型(受 schema 约束)
source: sources/2024-annual-report.pdf
tags: [llm, rag, wiki]
title: "持久化知识库"
---

# 持久化知识库

与 RAG 的对比参见 [[概念：检索增强生成]]。
来源：[[sources/2024-annual-report.chat]] 等
```

DB 表：

- `wiki_pages(id, project_id, path, type, title, frontmatter, body, checksum, updated_at)`
- `wiki_links(from_page_id, to_page_id, link_type)` —— **图邻接表**（驱动 4-信号 relevance）。

#### 4.1.3 Schema/规则层

- `schema.md`：定义页面类型、允许的分类、字段命名规范（约束 LLM 生成格式）。
- `purpose.md`：wiki 的方向/意图，ingest 与查询时由 LLM 作为上下文参考。
- 存储于 PV 配置区，属「规则/配置」，而非数据。

### 4.2 Ingest 管线（两步 Chain-of-Thought）

worker 消费串行 job，对每个来源执行两步 CoT：

```mermaid
flowchart TD
    A["来源文档"] --> B["文档解析<br/>PDF/Office/EPUB → 结构化文本 + 表格 + 可选图片"]
    B --> C{"增量判断<br/>sha256 与上次一致？"}
    C -- 未变 --> D["跳过，仅更新 log"]
    C -- 新增/变更 --> E["第 1 步 CoT：分析<br/>LLM 提炼主题/实体/矛盾关系"]
    E --> F["第 2 步 CoT：生成/更新<br/>LLM 产出多页 wiki md + 建议链接"]
    F --> G["解析文件块 parseFileBlocks<br/>防御流截断与分隔符边界问题"]
    G --> H["落盘 + 更新 DB（页/链接/来源追溯）+ 更新 log.md"]
    H --> I["可选：触发图/社区重建"]
```

关键设计点（从参考项目 `ingest.ts` 3000 行炼出的教训）：

- **parseFileBlocks 防御性解析**：LLM 输出是「流式序列化协议」，需处理
  1. 流截断（`---END FILE---` 未收到 → 标记警告，避免整页静默丢失）；
  2. 分隔符出现在代码块内部（Mermaid/示例代码里 `---END FILE---` → 懒匹配误切 → 需 fence 感知解析）；
  3. CRLF 换行导致的锚定失败。
- **增量缓存**：按来源 sha256 判断是否需要重生成，命中缓存则跳过，节省 LLM 调用与成本。
- **来源追溯**：每个 wiki 页保留其来源引用，检索回源可跳转到原始出处。
- **冲突标记**：新来源与既有页面矛盾时，在页内高亮标注，交由人工审核（Review）。

### 4.3 LLM 接入设计（复用集群内 OpenAI 兼容服务）

- 仅通过 **OpenAI 兼容 REST** 调用，客户端抽象统一 nadapter：
  - `chat/completions`（支持 `stream: true` 的 SSE 流式）
  - 预留 `embeddings`（后续向量检索用）
- 集群内**服务发现**：通过 k8s DNS 访问，如 `http://<inference-svc>.<namespace>.svc.cluster.local:8000`。
- **模型路由**：
  - `LLM_CHAT_MODEL`：对话与查询（骨干/强模型）
  - `LLM_INGEST_MODEL`（可选）：ingest 分析/生成（可单独配置，成本/速度快模型）
  - 无需 embedding 模型（第一版不做向量）。
- **配置化**：endpoint、api\_key、model、timeout、max\_tokens（如密钥）经 **Secret/ConfigMap** 注入。
- **流式**：API 层用 SSE 透传推理流给前端，减少首 token 延迟，接查询体验。

```
API/Worker --HTTP--> /v1/chat/completions (stream=true)
                          (vLLM/KServe/TGI 等, 集群内已有)
```

### 4.4 检索设计（关键词 + 4-信号图谱）

第一版检索分两段：

1. **关键词检索**：对 `wiki_pages` 的 title/frontmatter/body 做分词（中文可配合简单内置分词或 `pg_trgm`/全文检索），返回候选页。
2. **图谱重排/关联**：用 4-信号 relevance 对候选页邻域加权排序，并返回关联页面：

```
score(page) =
    3.0 × directLink        (被 [[wikilink]] 直接指向)
  + 4.0 × sourceOverlap     (与命中页共享同一 raw source —— 权重最高)
  + 1.5 × adamicAdar         (共同邻居的度数加权, hub 邻居价值降低)
  + 1.0 × typeAffinity      (entity↔concept 等类型亲和)
```

实现落点：

- 邻接表存于 `wiki_links` 表；
- relevance 计算放在 **API 进程内**（图规模可控），或抽为独立「图谱服务」；
- 周期性任务跑 **Louvain 社区发现**，输出知识簇与内聚度分数，供前端图谱可视化与洞察展示。

### 4.5 前端设计

- 单页应用（React + Vite），由 Nginx 托管静态资源，纯 API 调用后端（无桌面 IPC）。
- 三栏布局，参考原版：
  - 左栏：知识树 / 文件树 / 搜索 / 图谱 / Lint / Review；
  - 中栏：/ 编辑（Markdown，Obsidian 风格 `[[链接]]` 即时提示）；
  - 右栏：LLM 聊天（流式）与页面预览/回源。
- 交互流程：上传/导入来源 → 查看 ingest 进度（job 状态实时推送）→ 审阅生成页 → 编辑/手动修正 → 对话问答。

```mermaid
flowchart LR
    KB["知识树"] --- EDIT["Markdown 编辑器"]
    KB --- SEARCH["关键词 + 图谱搜索"]
    SEARCH --- CHAT["LLM 聊天 SSE"]
    EDIT --- PREVIEW["预览/回源"]
    CHAT --- GRAPH_VIEW["图谱视图"]
    INGEST_UI["导入/上传"] --- QUEUE["ingest 进度条"]
```

***

## 5. Kubernetes 部署架构

### 5.1 工作负载与资源清单

| 负载类型          | Workload            | 副本    | 状态      | 说明                          |
| ------------- | ------------------- | ----- | ------- | --------------------------- |
| 前端            | Deployment          | 2（可缩） | 无状态     | Nginx 托管 React SPA          |
| API           | Deployment          | 2（可缩） | 无状态     | REST + SSE；进程内做图谱 relevance |
| 图谱/社区任务       | CronJob             | —     | 无状态     | 周期性 Louvain 与索引重建           |
| Ingest Worker | **StatefulSet**     | 1（串行） | **有状态** | 消费 DB job 队列；写入 PV          |
| PostgreSQL    | StatefulSet（或集群内已有） | 1     | 有状态     | 元数据/job/图邻接                 |

> 说明：ingest 按参考项目的「持久化串行队列」语义，保持**单副本串行**。若未来需要并行：
>
> - worker 水平扩展 + 共享队列（DB 行锁 / 分片 key），by-project 或 by-source 分片；
> - 此时 `wiki/` 写入量较大，建议改用 **RWX 存储**或改为「wiki 实时写 DB、批量刷盘」两轨。

### 5.2 存储方案

| 数据                               | 载体         | 存储类型                                                    | 说明                  |
| -------------------------------- | ---------- | ------------------------------------------------------- | ------------------- |
| raw 原始材料                         | PV         | **RWX**（NFS/CSI 等的 ReadWriteMany），否则走 API 落 ObjectStore | 多个 pod 只读访问         |
| wiki markdown、schema、purpose、log | PV         | RWX                                                     | 保持 Obsidian 兼容的文件结构 |
| 元数据、图邻接、job 队列                   | PostgreSQL | 集群内 DB PVC/RWO                                          | 结构化管理与查询            |

- **首选**：raw+wiki 放 **RWX PV**，API 与 worker 都能读写，Obsidian（或任意工具）能直接挂载查看。
- **备选**：raw+wiki 放 **对象存储（MinIO/集群内 S3）**，DB 只存元数据与版本指针，适合 wiki 很大、多 worker 并行场景。
- 体积不大且单读单写时，可用 **RWO** + 单 StatefulSet，但会牺牲 API 并行读 wiki，不推荐。

### 5.3 网络与暴露

- **Service**：`frontend-svc`、`api-svc`、`worker-...svc`（ClusterIP）。
- **Ingress**：暴露前端与 `/api/*`（内网域名，不强制 TLS，或由 Ingress 终止 TLS）。
- **认证**：第一版不做。预留位置，后续可在 Ingress/网关层挂 OAuth 或 sidecar TokenReview。

### 5.4 伸缩、健康与运维

- **探针**：API/前端配置 `liveness`/`readiness`/`startup`；worker 配置 `startup`（拉起时校验 DB/PV 连接）。
- **资源**：API 轻量；worker 做文档解析 + LLM，需适度 CPU/内存，`requests`/`limits` 分设。
- **水平伸缩**：
  - API/前端：HPA（按 QPS/CPU）。
  - Worker：默认固定 1 副本串行；需要并行时改 config，不强制 HPA（队列在 DB，可安全扩展）。
- **日志/监控**：结构化 JSON 日志到 stdout（建议接 Loki/EFK）；可选 Prometheus 指标（job 队列长度、ingest 耗时、LLM 调用/失败率）。
- **排障**：ingest job 状态含 `pending|running|failed|cancelled`，失败保留重试与错误信息，可人工重放。

***

## 6. 配置项设计

### 6.1 ConfigMap（非敏感）

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: llmwiki-config
data:
  llm-config.yaml: |
    provider: openai-compat
    base_url: http://llm-inference.llm-namespace.svc.cluster.local:8000/v1
    chat_model: Qwen2.5-72B-Instruct
    ingest_model: Qwen2.5-72B-Instruct   # 可单独路由
    stream: true
    timeout_sec: 300
    max_tokens: 8192
  storage: |
    raw_root: /data/raw/sources
    wiki_root: /data/wiki
    schema_root: /data/schema
  ingest: |
    concurrency: 1
    retry_max: 3
    incremental_cache: true
  search: |
    mode: keyword+graph
    vector: false
  api: |
    port: 8080
    auth: none
```

### 6.2 Secret（敏感）

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: llmwiki-secret
type: Opaque
stringData:
  LLM_API_KEY: "<inference-key>"   # 若集群内服务需认证
  DB_DSN: "postgres://llmwiki:${PASSWORD}@postgres-svc:5432/llmwiki"
```

### 6.3 环境变量注入点

- 容器统一读取 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_CHAT_MODEL`、`LLM_INGEST_MODEL`、`DB_DSN`、`STORAGE_ROOT`。
- ConfigMap 挂载 `llm-config.yaml`，Secret 挂载 `api-key`；应用启动时热加载校验。

***

## 7. 技术栈选型

| 层             | 技术选型                                                                        | 理由                                                 |
| ------------- | --------------------------------------------------------------------------- | -------------------------------------------------- |
| 前端            | React + Vite + TS（Tauri 前端同栈）                                               | 与参考项目一致；生态成熟；Tailwind/shadcn；Milkdown(Markdown 编辑) |
| 图谱可视化         | sigma.js + graphology + ForceAtlas2                                         | 与参考项目一致，可直接复用思路                                    |
| 后端 API        | Go 或 Node(TS)。推荐 **Node/TS** 以复用参考项目大量 TS 逻辑（ingest/图/检索），或 **Go** 求更高并发与体积 | 参考核心在 Rust+TS，Web 化首选 TS 复用                        |
| Ingest Worker | 同一语言实现的独立进程                                                                 | 解耦长任务，避免阻塞 API                                     |
| 文档解析          | pdf-extract / docx-rs / calamine（参考所用）+ server 化封装                          | 复用现成解析器                                            |
| 状态/队列         | PostgreSQL（job 表 + 行锁实现队列）                                                  | 统一存储，避免引入 Redis（第一版）                               |
| 图谱/社区         | 4-信号 relevance + Louvain（graphology-louvain）                                | 与参考一致，进程内可实现                                       |
| 存储            | RWX PV（raw+wiki）+ PostgreSQL                                                | 保 Obsidian 兼容文件结构                                  |
| LLM           | 集群内 OpenAI 兼容服务                                                             | 复用既有推理基础设施                                         |

> 决策点：**语言选 Node/TS 还是 Go？** 建议：若希望最大化复用 `llm_wiki` 已沉淀的 87 个 TS 模块（parseFileBlocks、图 relevance、ingest 编排），选 **Node/TS**；若看重单二进制体积、冷启动与高并发，选 **Go** 并重写核心逻辑。本文按「TS + Node」给出默认，可切换。

***

## 8. 分阶段实施计划

### Phase 1 — 核心闭环（MVP）

- 脚手架：monorepo（`frontend/` + `api/` + `worker/` + `deploy/`）。
- 数据层：建表（sources/wiki\_pages/wiki\_links/jobs）、PV、DB。
- API：上传/导入来源、关键词检索、SSE 聊天、ingest 提交。
- Worker：串行消费、PDF/md 解析、两步 CoT 生成 wiki 页、落盘 + 更新 DB。
- 前端：三栏骨架 + 上传 + ingest 进度 + 页面浏览 + 聊天。
- K8s：最小清单（Deployment/StatefulSet/Service/Ingress/PVC/ConfigMap/Secret），打通集群内 LLM。
- **验收**：上传一份 PDF → 自动生成带链接的 wiki 实体页 → 可关键词搜索 → 可对话问答并回源。

### Phase 2 — 图谱与质量

- 4-信号 relevance + 邻接表查询 + 相关页推荐。
- Louvain 社区发现 + 前端图谱可视化。
- 增量缓存、来源追溯、冲突标记、parseFileBlocks 防御性解析完善。
- Ingress 增加 HTTPS/TLS 终止。

### Phase 3 — 运维与扩展

- 指标/告警、结构化日志、HPA。
- 向量检索接入（OpenAI 兼容 embedding + LanceDB 或外部向量库）。
- 认证（网关层 OAuth）、可选 Deep Research / 多项目隔离。

***

## 9. 风险与注意事项

| 风险                   | 影响            | 缓解                                   |
| -------------------- | ------------- | ------------------------------------ |
| LLM 输出被截断/格式漂移       | wiki 页丢失/损坏   | 防御性 parseFileBlocks + 校验 + 失败重试保留原始流 |
| 串行 ingest 慢、长队阻塞     | 高吞吐下体验差       | DB 队列持久化、取消/重试、后续按项目分片并行             |
| 集群推理服务无 api\_key 或超时 | 全链路故障         | 超时/重试/熔断；探针校验可达性；配置化收敛               |
| RWO 存储限制多读           | API 读 wiki 受限 | 采用 RWX；或 wiki 内容落 DB、PV 仅作镜像         |
| 无鉴权暴露内网              | 数据泄露面         | 第一版明确内网边界；立刻规划网关层认证                  |
| 长 Prompt/大文档         | token/成本超限    | 分块 ingest、增量缓存、ingest 用低成本模型路由       |

***

## 10. 附录

### 10.1 关键 DB Schema 草案

```sql
CREATE TABLE projects (
  id UUID PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  purpose_md TEXT,
  schema_md TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE sources (
  id UUID PRIMARY KEY,
  project_id UUID REFERENCES projects(id),
  path TEXT NOT NULL,
  doc_type TEXT,
  sha256 TEXT,
  status TEXT DEFAULT 'pending',   -- pending/ingesting/done/failed
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE (project_id, path)
);

CREATE TABLE wiki_pages (
  id UUID PRIMARY KEY,
  project_id UUID REFERENCES projects(id),
  path TEXT NOT NULL,
  type TEXT,                        -- entity/concept/source/...
  title TEXT,
  frontmatter JSONB,
  body TEXT,
  checksum TEXT,
  source_id UUID REFERENCES sources(id),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE wiki_links (
  from_page UUID REFERENCES wiki_pages(id),
  to_page   UUID REFERENCES wiki_pages(id),
  link_type TEXT,
  PRIMARY KEY (from_page, to_page)
);

CREATE TABLE ingest_jobs (
  id BIGSERIAL PRIMARY KEY,
  source_id UUID REFERENCES sources(id),
  state TEXT DEFAULT 'pending',     -- pending/running/failed/cancelled/done
  retries INT DEFAULT 0,
  error TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
```

### 10.2 参考项目资料来源

- 项目仓库：[nashsu/llm\_wiki](https://github.com/nashsu/llm_wiki)
- 思路来源：Andrej Karpathy 的 "LLM Wiki" 模式文档
- 相关分析：`graph-relevance.ts`（4-信号权重）、`ingest.ts`（防御性 parseFileBlocks）、`parseFileBlocks`/`calculateRelevance`

***

*本设计为第一版基线，后续随实现推进在仓库* *`docs/`* *下增量更新。*
