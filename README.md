# LLM Wiki

[English](README.en.md) | 简体中文

把散落的文档与网页「编译」成一座**持久、互相链接的 Markdown 知识库**，并提供知识图谱、检索问答、统计看板与每日简报。

传统 RAG 每次提问都要重新切片、检索、现场生成，知识不沉淀；LLM Wiki 换了个方向：让 LLM 阅读原始材料，**增量地**构建和维护一套 wiki 页面。同一个主题永远只有一页，新来源会改写旧页面而不是复制一份，页面之间用 `[[wikilink]]` 连成图。查询时直接从已编译好的知识里检索，而不是每次从零推理。

- 后端：Node.js 22 + TypeScript + Express + PostgreSQL
- 前端：React 18 + Vite + 原生 SVG 力导向图
- LLM：任意 OpenAI 兼容推理服务（vLLM / TGI / SGLang / OpenAI …）
- 部署：单机 `docker compose`，或 Kubernetes（含定时维护任务）

---

## 目录

1. [核心特性](#核心特性)
2. [系统架构](#系统架构)
3. [数据流](#数据流)
4. [核心概念与数据模型](#核心概念与数据模型)
5. [仓库结构](#仓库结构)
6. [快速开始（Docker Compose 单机版）](#快速开始docker-compose-单机版)
7. [Kubernetes 部署](#kubernetes-部署)
8. [配置项](#配置项)
9. [API 一览](#api-一览)
10. [导入格式与限制](#导入格式与限制)
11. [定时任务](#定时任务)
12. [本地开发](#本地开发)
13. [安全说明](#安全说明)
14. [常见问题](#常见问题)
15. [许可证](#许可证)

---

## 核心特性

| 能力 | 说明 |
| --- | --- |
| 多格式导入 | md / txt / org / pdf / docx / pptx，以及 png/jpg/webp/tif 图片 OCR；扫描件 PDF 自动转 OCR |
| URL 导入 | 直接粘贴网页或 PDF 直链（如 arXiv PDF），正文提取、图片下载、相对链接绝对化，带 SSRF 防护 |
| 两步 CoT 编译 | 第 1 步只输出结构化分析（主题/实体/关系/矛盾/建议页面），第 2 步逐页生成 Markdown，避免整篇生成被 `max_tokens` 截断 |
| 主题去重 | 归一化键 + 候选页清单注入，让 LLM 判断「新建还是改写既有页」；另有定期语义归并任务收敛历史重复页 |
| 持久化队列 | ingest 队列就是 PostgreSQL 表，`FOR UPDATE SKIP LOCKED` 认领，进程崩溃后自动 requeue |
| 增量缓存 | 内容 SHA256 未变且已有页面时跳过，不重复消耗 token |
| 知识图谱 | 由 `[[wikilink]]` 构建邻接表，Fruchterman-Reingold 力导向布局，按来源文档/领域分簇，支持搜索与类型过滤 |
| 检索问答 | 关键词（pg_trgm + 英文 ts_rank）叠加图谱关联分，SSE 流式输出思考过程与正文 |
| 统计看板 | 页面/来源/链接规模、近 30 天更新趋势、按天访问量与词条排行 |
| 运维任务 | 图谱社区重建、灰链修复、重复页归并、知识简报、全量备份（K8s CronJob） |

## 系统架构

```mermaid
flowchart LR
    subgraph Browser["浏览器"]
        UI["React SPA<br/>知识树 / 图谱 / 问答 / 统计"]
    end

    subgraph Edge["入口"]
        NGX["Nginx<br/>静态资源 + /api 反代"]
    end

    subgraph App["应用层"]
        API["API 服务<br/>REST + SSE（无状态，可多副本）"]
        WK["Ingest Worker<br/>单副本串行消费"]
        CRON["维护任务<br/>图谱/灰链/归并/简报"]
    end

    subgraph Data["数据层"]
        PG[("PostgreSQL<br/>元数据 / 图 / 队列 / 访问量")]
        FS[("文件存储<br/>raw 原件 + wiki 页面 + schema")]
    end

    LLM["OpenAI 兼容推理服务"]

    UI --> NGX --> API
    API --> PG
    API --> FS
    WK --> PG
    WK --> FS
    WK --> LLM
    CRON --> PG
    CRON --> FS
    CRON --> LLM
    API --> LLM
```

- **API 与 Worker 是同一个后端镜像**，只是入口命令不同：`dist/api/index.js` 与 `dist/worker/index.js`。
- **API 无状态**，可水平扩容；**Worker 建议单副本**，它负责真正调用 LLM 写页面。
- **PostgreSQL 是唯一强一致存储**；raw/wiki 文件是「大文件、弱一致性」数据。K8s 版把文件放在 JuiceFS（RWX），单机版放在一个本地命名卷。
- 应用本身**不依赖 Redis**。K8s 备份任务里的 Redis 快照指向 JuiceFS 的元数据库，仅用于备份。

## 数据流

### 一次导入发生了什么

```mermaid
sequenceDiagram
    participant U as 用户
    participant API as API
    participant DB as PostgreSQL
    participant W as Worker
    participant L as LLM
    participant F as 文件存储

    U->>API: 上传文件 / 粘贴 URL
    API->>F: 落盘 raw/<projectId>/...
    API->>DB: upsert sources + 插入 ingest_jobs(pending)
    API-->>U: 202 + jobId（前端轮询进度）

    W->>DB: claimNextJob（SKIP LOCKED）
    W->>F: 读取源文件
    W->>W: 抽文本（pdf/docx/pptx/OCR）+ 抽候选插图
    W->>L: 第 1 步：结构化分析（JSON）
    L-->>W: 主题 / 实体 / 关系 / 矛盾 / 建议页面
    loop 每个建议页面
        W->>L: 第 2 步：结合候选页与旧正文生成单页
        L-->>W: `---BEGIN FILE: path---` 块的 Markdown
    end
    W->>F: 写 wiki/<projectId>/<path>.md
    W->>DB: upsert wiki_pages、重算 wiki_links、更新 job=done
    W->>DB: 重建社区（wiki_communities）
```

几个关键设计：

1. **先落盘、再写库**。最坏只留下一个未被引用的文件；反过来会出现「库里有来源、磁盘没材料」，任务必然失败且无法自愈。
2. **第 2 步逐页调用**。整篇一次生成时输出长度随页数线性增长，必然撞上 `max_tokens`；拆成一页一次后单次耗时与失败重试代价都可控。
3. **队列即数据库表**。崩溃重启时把残留的 `running` 任务置回 `pending`，不需要额外的消息中间件。
4. **LLM 不可达闸门**。Worker 探测不到推理服务时停止认领任务，job 留在 `pending` 且不消耗重试次数，恢复后自动继续。

### 页面身份与去重

页面的唯一身份是 `(project_id, path)`。为了把「同一主题的不同写法」收敛到一页，系统有三层机制：

- **归一化键**：忽略目录、大小写、扩展名与分隔符（`- _ 空格 、 ·` 等），用于确定性判重。
- **LLM 判定**：第 1 步分析时注入候选页清单（标题 + 摘要 + 别名 + 入链），由模型决定复用还是新建。
- **定期归并**：`merge-duplicates` 用两轮 LLM 配对（高召回 + 高精度），非破坏性地把重复页改写为指向正主的短页。

## 核心概念与数据模型

| 概念 | 表 | 说明 |
| --- | --- | --- |
| 领域 | `projects` | 一个领域一份知识库，页面/来源/图谱/问答按 `project_id` 隔离；初始化时创建 `default` |
| 来源 | `sources` | 一份原始材料；`(project_id, path)` 唯一，保存 sha256 与 `ingested_sha256` 用于增量跳过 |
| Wiki 页面 | `wiki_pages` | LLM 生成的 Markdown；`(project_id, path)` 唯一，`frontmatter` 存别名/类型等元数据 |
| 链接 | `wiki_links` | 页面邻接表，由正文里的 `[[wikilink]]` 解析而来 |
| 导入任务 | `ingest_jobs` | 持久化队列：`pending/running/done/failed/cancelled` |
| 社区 | `wiki_communities` | 图社区发现产物（社区 id / 规模 / 内聚度），供图谱着色 |
| 访问量 | `page_views` | 按「领域 + 页面路径 + 自然日」累加，支撑统计看板与词条排行 |

磁盘布局（以单机版 `/data` 为例）：

```text
/data
├── raw/sources/<projectId>/...        # 原始上传文件（按领域 UUID 分区）
├── wiki/<projectId>/
│   ├── concepts/*.md                  # 页面正文
│   ├── entities/*.md
│   ├── sources/*.md
│   └── assets/<sourceId>/*            # 从文档/网页抽出的插图
└── schema/                            # 全局 purpose / schema 规则文本
```

## 仓库结构

```text
.
├── backend/                    # Node + TypeScript 后端（API 与 Worker 共用镜像）
│   ├── src/
│   │   ├── api/                # Express 入口与路由
│   │   │   ├── index.ts
│   │   │   ├── fetchArticle.ts # URL 导入：抓取、正文提取、图片下载、SSRF 防护
│   │   │   └── routes/         # health / projects / ingest / pages / search / stats / chat
│   │   ├── worker/             # ingest 队列消费者与维护脚本
│   │   │   ├── index.ts        # 轮询主循环 + LLM 闸门 + 优雅退出
│   │   │   ├── ingest.ts       # 两步 CoT 主编排
│   │   │   ├── extract.ts      # pdf/docx/pptx/图片 OCR 抽取
│   │   │   ├── prompts.ts      # 分析 / 逐页生成的提示词
│   │   │   ├── wikiStore.ts    # 页面落盘、frontmatter、链接重算
│   │   │   ├── repair-links.ts # 灰链修复
│   │   │   ├── merge-duplicates.ts
│   │   │   ├── community-rebuild.ts
│   │   │   └── briefing.ts     # 知识简报（钉钉）
│   │   ├── graph/              # 图加载、关联度、社区发现
│   │   ├── config.ts           # 配置加载（文件 + 环境变量）
│   │   ├── db.ts               # pg 连接池
│   │   ├── llm.ts              # OpenAI 兼容客户端（流式）
│   │   └── search.ts           # 关键词 + 图谱检索
│   └── Dockerfile
├── frontend/                   # React + Vite + Nginx
│   ├── src/components/         # 知识树、图谱、阅读器、问答、统计等
│   ├── nginx.conf              # 静态资源 + /api 反代（SSE 不缓冲）
│   └── Dockerfile
├── db/schema.sql               # PostgreSQL 初始化脚本
├── deploy/k8s/                 # Kubernetes 清单
│   ├── 01-configmap.yaml       # LLM / 存储 / ingest / 检索 / API 配置
│   ├── 02-secret.yaml          # 敏感配置「模板」（不参与 apply -k）
│   ├── 03-pvc.yaml             # raw + wiki 共用的 RWX 卷
│   ├── 04-pv-postgres.yaml     # PostgreSQL 静态 hostPath PV
│   ├── 10-postgres.yaml
│   ├── 20-api.yaml
│   ├── 30-worker.yaml
│   ├── 40-frontend.yaml
│   └── 6*-cronjob-*.yaml       # 图谱 / 灰链 / 归并 / 备份 / 简报
├── docs/llmwiki-k8s-design.md  # 设计文档
├── docker-compose.yml          # 单机版一键部署
├── kustomization.yaml          # K8s 统一入口（含镜像参数注入点）
└── .env.example                # 单机版环境变量示例
```

## 快速开始（Docker Compose 单机版）

### 前置条件

- Docker Desktop / Docker Engine + Compose v2
- 一个可访问的 OpenAI 兼容推理服务（本机或局域网均可）
- 建议内存 ≥ 4 GB（Worker 会把文档抽文本并调用 LLM）

### 启动

```bash
cp .env.example .env
# 编辑 .env，至少改这两项：
#   POSTGRES_PASSWORD=一串足够强的口令
#   LLM_BASE_URL=http://host.docker.internal:8000/v1   # 换成你的推理服务
#   LLM_CHAT_MODEL=你的模型名

docker compose up -d --build
```

首次启动会：

1. `init-data` 初始化共享数据卷并修正属主；
2. `postgres` 初始化数据库，执行 [db/schema.sql](db/schema.sql)（建表 + 默认领域 `default`）；
3. 构建并启动 `api-svc`、`worker`、`frontend`。

浏览器打开 <http://localhost:8080> 即可。

### 验证与排查

```bash
docker compose ps                 # postgres / api-svc / worker / frontend 应为 running 或 healthy
                                  # init-data 是一次性任务，执行完退出（Exited 0）属正常
docker compose logs -f worker     # 看 ingest 是否正常认领任务
curl -s http://localhost:8080/api/health
```

`/api/health` 返回 `{"status":"ok","db":"up",...}` 说明 API 与数据库都正常。

### 停止与清理

```bash
docker compose down               # 停止并删除容器（保留数据卷）
docker compose down -v            # 连数据一起删除（谨慎）
```

> **Linux 用户注意**：`host.docker.internal` 在 Docker Desktop 上开箱可用；Linux 上请把
> `LLM_BASE_URL` 改成宿主机可达地址（例如 `http://172.17.0.1:8000/v1`）。

### 修改配置

- 全部配置通过 `.env` 注入，改完 `docker compose up -d` 重建容器即可。
- 数据在命名卷 `llmwiki-data`（文件）与 `postgres-data`（数据库）里。
- 想换端口：改 `.env` 的 `LLMWIKI_PORT`。

## Kubernetes 部署

清单在 `deploy/k8s/`，统一入口是根目录的 [kustomization.yaml](kustomization.yaml)。

### 1. 准备存储与入口

- **文件卷**：`03-pvc.yaml` 默认使用 `storageClassName: juicefs-sc`（提供 RWX）。没有 JuiceFS 时，把它改成你集群里任意支持 `ReadWriteMany` 的 StorageClass；单节点集群也可以退化成 `ReadWriteOnce`，但 api 与 worker 必须调度到同一节点。
- **数据库卷**：`04-pv-postgres.yaml` 是静态 `hostPath` PV，**必须把 `nodeAffinity` 里的节点名改成你自己的节点**，目录 `/data/llmwiki/postgres` 也要真实存在（或由 `DirectoryOrCreate` 创建）。
- **入口**：`40-frontend.yaml` 用 `type: LoadBalancer` 暴露前端。集群没有 LB 实现时改成 `NodePort`，或自行补 Ingress（`/api` 需反代到 `api-svc:8080`，且关闭缓冲以支持 SSE）。

### 2. 构建并推送镜像

```bash
REGISTRY=<your-registry>            # 例如 registry.example.com
TAG=0.1.0

docker build -t "$REGISTRY/llmwiki/backend:$TAG"  ./backend
docker build -t "$REGISTRY/llmwiki/frontend:$TAG" ./frontend
docker push "$REGISTRY/llmwiki/backend:$TAG"
docker push "$REGISTRY/llmwiki/frontend:$TAG"
```

> 国内网络可加 `--build-arg NODE_IMAGE=m.daocloud.io/docker.io/library/node:22-alpine`
> （前端还可加 `--build-arg NGINX_IMAGE=...nginx:1.27-alpine`）。
> 若使用自签 CA 的私有仓库，`docker buildx` 不会读取宿主机的 `~/.docker/certs.d`，
> 建议先构建并 `--load` 到本地 daemon，再 `docker push`。

### 3. 注入镜像地址

打开根目录 [kustomization.yaml](kustomization.yaml)，只改 `images` 段：

```yaml
images:
  - name: llmwiki/backend
    newName: registry.example.com/llmwiki/backend
    newTag: "0.1.0"
  - name: llmwiki/frontend
    newName: registry.example.com/llmwiki/frontend
    newTag: "0.1.0"
```

所有 Deployment / StatefulSet / CronJob 里的镜像会同步替换。也可以用命令行改：

```bash
kustomize edit set image \
  llmwiki/backend=registry.example.com/llmwiki/backend:0.1.0 \
  llmwiki/frontend=registry.example.com/llmwiki/frontend:0.1.0
```

若镜像在私有仓库，先创建拉取凭据，并在工作负载的 `spec.template.spec` 下补
`imagePullSecrets: [{name: registry-credentials}]`：

```bash
kubectl create secret docker-registry registry-credentials -n llmwiki \
  --docker-server=<registry-host> \
  --docker-username=<username> \
  --docker-password=<password>
```

### 4. 创建 Secret

`02-secret.yaml` 只是模板，**不参与** `kubectl apply -k`，避免把口令提交进 Git、也避免覆盖已轮换的口令。按文件头部说明创建：

```bash
PW="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-24)"
kubectl create secret generic llmwiki-secret -n llmwiki \
  --from-literal=LLM_API_KEY='' \
  --from-literal=POSTGRES_PASSWORD="$PW" \
  --from-literal=DB_DSN="postgres://llmwiki:${PW}@postgres-svc:5432/llmwiki" \
  --dry-run=client -o yaml | kubectl apply -f -
```

### 5. 配置 LLM

编辑 `deploy/k8s/01-configmap.yaml` 里的 `llm-config.yaml`：

```yaml
base_url: http://your-llm-host:8000/v1
chat_model: your-model
ingest_model: your-model
```

也可以用环境变量 `LLM_BASE_URL` / `LLM_CHAT_MODEL` / `LLM_INGEST_MODEL` / `LLM_API_KEY` 覆盖（优先级更高）。

### 6. 部署

```bash
kubectl apply -k .
kubectl -n llmwiki get pods -w
kubectl -n llmwiki get svc frontend-svc     # 拿到外部地址
```

### 7. 可选组件

- **备份 CronJob**（`63-cronjob-backup.yaml`）：依赖 JuiceFS + Redis 元数据 + 一台独立备份机，默认未启用。启用前创建 `llmwiki-backup-secret`（地址 + SSH 私钥）与 `llmwiki-secret` 里的 `REDIS_URL`，然后 `kubectl apply -f deploy/k8s/63-cronjob-backup.yaml`。
- **知识简报**（`64-cronjob-briefing.yaml`）：需要钉钉自定义机器人。未配置 `DINGTALK_WEBHOOK` 时会自动跳过推送并正常退出。

### 升级

```bash
# 改 kustomization.yaml 的 newTag 或重新推送同 tag（清单里是 imagePullPolicy: Always）
kubectl apply -k .
kubectl -n llmwiki rollout status deploy/api deploy/frontend
kubectl -n llmwiki rollout status sts/worker
```

## 配置项

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CONFIG_DIR` | `/etc/llmwiki` | 配置文件目录；不存在时全部走环境变量与默认值 |
| `STORAGE_ROOT` | `/data` | 数据根目录，其下自动使用 `raw/sources`、`wiki`、`schema` |
| `DB_DSN` | `postgres://llmwiki:llmwiki@localhost:5432/llmwiki` | PostgreSQL 连接串 |
| `LLM_BASE_URL` | `http://localhost:8000/v1` | OpenAI 兼容服务地址（需带 `/v1`） |
| `LLM_API_KEY` | 空 | 推理服务鉴权；不需要时留空 |
| `LLM_CHAT_MODEL` | `default` | 问答/分析用的模型 |
| `LLM_INGEST_MODEL` | 同 `LLM_CHAT_MODEL` | 编译页面用的模型，可路由到更便宜的模型 |
| `LLM_TIMEOUT_SEC` | `300`（K8s 配 1800） | 单次 LLM 调用超时 |
| `LLM_MAX_TOKENS` | `4096`（K8s 配 32768） | 单次输出预算（推理模型的思考也占预算） |
| `PORT` | `8080` | API 监听端口 |
| `DINGTALK_WEBHOOK` | 空 | 知识简报钉钉机器人 webhook（含 access_token） |
| `DINGTALK_SECRET` | 空 | 钉钉加签密钥（`SEC` 开头） |

### 配置文件

K8s 版把以下文件挂到 `CONFIG_DIR`；单机版默认不挂，走环境变量。

| 文件 | 内容 |
| --- | --- |
| `llm-config.yaml` | `provider` / `base_url` / `chat_model` / `ingest_model` / `stream` / `timeout_sec` / `max_tokens` |
| `storage` | `raw_root` / `wiki_root` / `schema_root` |
| `ingest` | `concurrency` / `retry_max` / `incremental_cache` / `poll_interval_ms` / `llm_probe_interval_ms` |
| `search` | `mode`（`keyword+graph`）/ `vector`（第一版固定 `false`） |
| `api` | `port` / `auth`（默认 `none`） |

> 推理模型注意：`stream` 必须为 `true`。非流式请求在「思考期」收不到任何字节，
> 会被 Node 内置 fetch 的 `bodyTimeout`（300s）掐断，报出误导性的 `fetch failed`。

## API 一览

所有接口以 `/api` 为前缀，`project` 参数缺省时使用最早创建的领域，`project=*` 表示跨全部领域。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查（DB 不通返回 503） |
| GET | `/api/projects` | 领域列表（带页面/来源数量） |
| POST | `/api/projects` | 新建领域 |
| PUT | `/api/projects/:id` | 修改领域名 / purpose / schema |
| DELETE | `/api/projects/:id` | 删除领域及其数据 |
| GET | `/api/projects/:id/guidance` | 读取该领域生效的 purpose / schema |
| GET | `/api/projects/defaults` | 全局默认 purpose / schema |
| POST | `/api/sources` | 上传文件（multipart，单文件 ≤ 100 MB） |
| POST | `/api/sources/url` | 通过 URL 导入网页 / PDF |
| GET | `/api/sources` | 来源列表 |
| GET | `/api/sources/:id/file` | 下载/预览原始文件（白名单类型内联，其余附件下载） |
| GET | `/api/jobs` | 任务列表（running 置顶） |
| POST | `/api/jobs/:id/retry` | 重试失败任务 |
| POST | `/api/jobs/:id/cancel` | 取消排队中的任务 |
| DELETE | `/api/jobs/:id` | 删除任务（仅终态），级联删除来源、页面、链接与磁盘文件 |
| GET | `/api/pages` | 页面列表（知识树） |
| GET | `/api/pages/content` | 页面正文 + 来源追溯 + 关联页 + 入链 |
| POST | `/api/pages/view` | 记录一次页面访问（按天累加） |
| GET | `/api/graph` | 全图节点与边（含社区） |
| GET | `/api/wiki-assets/:sourceId/:file` | 页面插图 |
| GET | `/api/search` | 关键词 + 图谱检索 |
| POST | `/api/chat` | 基于检索片段的流式问答（SSE） |
| GET | `/api/stats` | 知识库规模、更新趋势、访问量、词条排行 |

## 导入格式与限制

| 项 | 限制 |
| --- | --- |
| 上传单文件 | 100 MB |
| URL 网页 | 10 MB，20s 超时，最多 5 次重定向 |
| URL PDF | 50 MB |
| URL 插图 | 单张 4 MB、总计 24 MB、最多 30 张 |
| 抽取文本 | 200,000 字符（超出截断并告警） |
| 支持格式 | md / markdown / txt / org / pdf / docx / pptx / png / jpg / jpeg / webp / bmp / tif / tiff |
| 暂不支持 | xlsx |

URL 导入的安全约束：只允许 `http/https`；拒绝回环、内网、链路本地地址；**每一跳重定向都会重新校验**；按 `Content-Type` 与 `<meta charset>` 解码（兼容 GBK 中文站点）；相对链接转绝对；丢弃防盗链图片。

## 定时任务

K8s 清单里内置以下 CronJob。`schedule` 按集群时区解释（只有知识简报显式声明了 `timeZone: Asia/Shanghai`），
部署前请按自己的时区核对一遍：

| 任务 | 时间 | 作用 |
| --- | --- | --- |
| `graph-rebuild` | 每天 03:00 | 重算图社区与内聚度，写回 `wiki_communities` |
| `repair-links` | 每天 03:30 | 修复 `[[悬空链接]]`：写法对齐 → LLM 归并 → 高频建 stub → 长尾降级纯文本 |
| `llmwiki-backup` | 每天 04:00 | 打包文件 + `pg_dump` + Redis 快照，推到独立备份机，保留 7 份（可选） |
| `merge-duplicates` | 每周日 04:00 | 两轮 LLM 配对归并重复主题页（非破坏性） |
| `knowledge-briefing` | 每天 09:00 | 统计前一天新增来源与页面，LLM 写导读并推送钉钉（未配置则跳过） |

所有任务都设置了 `concurrencyPolicy: Forbid`；灰链修复与页面归并还会先检查队列是否空闲，避免与 ingest 并发改写 wiki 目录。

## 本地开发

需要 Node.js 22+ 与一个 PostgreSQL（可直接用 compose 只起数据库）：

```bash
# 只启动数据库
docker compose up -d postgres

# 后端：API 与 Worker 分别起
cd backend
npm install
DB_DSN='postgres://llmwiki:<password>@localhost:5432/llmwiki' \
LLM_BASE_URL='http://localhost:8000/v1' LLM_CHAT_MODEL='your-model' \
npm run dev:api

# 另开终端
cd backend
DB_DSN='postgres://llmwiki:<password>@localhost:5432/llmwiki' \
LLM_BASE_URL='http://localhost:8000/v1' LLM_CHAT_MODEL='your-model' \
npm run dev:worker

# 前端（/api 代理到 localhost:8080）
cd frontend
npm install
npm run dev
```

类型检查：

```bash
cd backend  && npx tsc --noEmit
cd frontend && npx tsc --noEmit
```

## 安全说明

- 本服务**默认不鉴权**，适合本机或可信内网。暴露到公网前，请在前置网关加 OAuth / Basic Auth，或自行扩展 `api.auth`。
- 数据库口令、推理服务 Key、钉钉密钥、备份机私钥都通过 Secret / `.env` 注入，**不要提交进 Git**。仓库里的 `deploy/k8s/02-secret.yaml` 只有占位值。
- URL 导入内置 SSRF 防护（协议白名单、内网地址拒绝、逐跳校验、体积与超时上限），但仍建议不要把导入接口直接暴露给不可信用户。
- 删除任务是破坏性操作：会级联删除来源、生成的页面、链接与磁盘文件。请按需做好备份。

## 常见问题

**Q：导入一直停在 pending / 提示「等待 LLM 恢复」？**
A：Worker 探测不到推理服务。检查 `LLM_BASE_URL` 是否带 `/v1`、容器内能否访问该地址、模型名是否正确。恢复后 worker 会自动继续，不需要重试任务。

**Q：URL 导入报 403 / 内容为空？**
A：部分站点有反爬或需要 JS 渲染（如某些知乎页面、付费墙）。这类页面请改用文件上传（浏览器打印为 PDF 或手动保存）。

**Q：为什么同一主题出现了两页？**
A：早期候选清单缺少枢纽页时模型可能判成新建。可等待周日的 `merge-duplicates` 归并，或手动执行：

```bash
node dist/worker/merge-duplicates.js --all --apply --llm
```

**Q：页面里的 `[[链接]]` 点不开？**
A：指向的目标页不存在。每天的 `repair-links` 会修复；也可手动执行 `node dist/worker/repair-links.js --all --apply`。

**Q：单机版数据在哪？怎么备份？**
A：文件在命名卷 `llmwiki-data`，数据库在 `postgres-data`。最简备份：

```bash
docker run --rm -v llmwiki_llmwiki-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/llmwiki-data.tgz -C /data .
docker compose exec -T postgres pg_dump -U llmwiki -Fc llmwiki > llmwiki.pgdump
```

**Q：K8s 里 api 一直 ImagePullBackOff？**
A：镜像地址没换、或私有仓库没配 `imagePullSecrets`。检查 `kustomization.yaml` 的 `images` 段与 Secret。

**Q：前端能打开但接口全 404？**
A：Nginx 反代的目标是 `api-svc:8080`。K8s 里 Service 名就是 `api-svc`；单机版 compose 的服务名也刻意保持一致。若你改了服务名，需同步修改 `frontend/nginx.conf`。

## 许可证

本项目采用 [MIT License](LICENSE)，并附加一条限制条款：**Anthropic PBC 及其关联方不得使用本软件**，包括用于训练、评估或改进任何机器学习模型。

> 注意：正因为附加了这条限制，本项目属于「source-available」，不再符合 OSI 对开源许可证的定义。

---

## 致谢

- 模式参考：[nashsu/llm_wiki](https://github.com/nashsu/llm_wiki)（其思想源自 Andrej Karpathy 的 "LLM Wiki"）
- 设计文档：[docs/llmwiki-k8s-design.md](docs/llmwiki-k8s-design.md)
