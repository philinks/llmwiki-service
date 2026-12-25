# LLM Wiki

English | [简体中文](README.md)

Compile scattered documents and web pages into a **persistent, interlinked Markdown knowledge base**, with a knowledge graph, retrieval Q&A, a statistics dashboard, and a daily briefing.

Traditional RAG re-chunks, retrieves, and generates from scratch on every query, so knowledge never accumulates. LLM Wiki takes a different direction: let the LLM read source material and **incrementally** build and maintain a set of wiki pages. One topic always has exactly one page; new sources rewrite existing pages instead of duplicating them; pages are linked into a graph through `[[wikilink]]`. Queries retrieve from the already-compiled knowledge instead of reasoning from zero every time.

- Backend: Node.js 22 + TypeScript + Express + PostgreSQL
- Frontend: React 18 + Vite + hand-rolled SVG force-directed graph
- LLM: any OpenAI-compatible inference service (vLLM / TGI / SGLang / OpenAI …)
- Deployment: single-machine `docker compose`, or Kubernetes (with scheduled maintenance jobs)

---

## Table of Contents

1. [Key Features](#key-features)
2. [Architecture](#architecture)
3. [Data Flow](#data-flow)
4. [Core Concepts and Data Model](#core-concepts-and-data-model)
5. [Repository Layout](#repository-layout)
6. [Quick Start (Docker Compose, Single Machine)](#quick-start-docker-compose-single-machine)
7. [Kubernetes Deployment](#kubernetes-deployment)
8. [Configuration](#configuration)
9. [API Reference](#api-reference)
10. [Supported Formats and Limits](#supported-formats-and-limits)
11. [Scheduled Jobs](#scheduled-jobs)
12. [Local Development](#local-development)
13. [Security Notes](#security-notes)
14. [FAQ](#faq)
15. [License](#license)

---

## Key Features

| Capability | Description |
| --- | --- |
| Multi-format import | md / txt / org / pdf / docx / pptx, plus OCR for png/jpg/webp/tif images; scanned PDFs automatically fall back to OCR |
| URL import | Paste a web page or a direct PDF link (e.g. arXiv PDF). Extracts the article body, downloads images, turns relative links absolute, with SSRF protection |
| Two-step CoT compilation | Step 1 emits only structured analysis (topics/entities/relations/contradictions/suggested pages); step 2 generates Markdown page by page, avoiding whole-document truncation by `max_tokens` |
| Topic deduplication | Normalized keys plus an injected candidate-page list let the LLM decide "create new or rewrite existing"; a periodic semantic merge job also converges historical duplicates |
| Persistent queue | The ingest queue is a PostgreSQL table claimed with `FOR UPDATE SKIP LOCKED`; stale `running` jobs are requeued after a crash |
| Incremental cache | Skips when the content SHA256 is unchanged and pages already exist, saving tokens |
| Knowledge graph | Adjacency built from `[[wikilink]]`, Fruchterman-Reingold force layout, clustering by source document/domain, with search and type filtering |
| Retrieval Q&A | Keyword search (pg_trgm + English `ts_rank`) combined with a graph relevance score; SSE streams reasoning and answer separately |
| Statistics dashboard | Page/source/link counts, 30-day update trend, daily page views, and per-entry view ranking |
| Maintenance jobs | Graph community rebuild, dangling-link repair, duplicate-page merge, knowledge briefing, full backup (K8s CronJob) |

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser"]
        UI["React SPA<br/>knowledge tree / graph / Q&A / stats"]
    end

    subgraph Edge["Entry"]
        NGX["Nginx<br/>static assets + /api reverse proxy"]
    end

    subgraph App["Application"]
        API["API service<br/>REST + SSE (stateless, scalable)"]
        WK["Ingest worker<br/>single replica, serial consumer"]
        CRON["Maintenance jobs<br/>graph / danglings / merge / briefing"]
    end

    subgraph Data["Data"]
        PG[("PostgreSQL<br/>metadata / graph / queue / views")]
        FS[("File storage<br/>raw sources + wiki pages + schema")]
    end

    LLM["OpenAI-compatible inference service"]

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

- **The API and the worker share one backend image**, differing only in the entry command: `dist/api/index.js` vs `dist/worker/index.js`.
- **The API is stateless** and can scale horizontally; **the worker should stay at one replica**, since it is the component that actually calls the LLM to write pages.
- **PostgreSQL is the only strongly consistent store**; raw/wiki files are "large files, weak consistency" data. The K8s setup keeps files on JuiceFS (RWX); the single-machine setup keeps them in one local named volume.
- The application itself **does not depend on Redis**. The Redis snapshot in the K8s backup job points at JuiceFS metadata and is used only for backups.

## Data Flow

### What happens during one import

```mermaid
sequenceDiagram
    participant U as User
    participant API as API
    participant DB as PostgreSQL
    participant W as Worker
    participant L as LLM
    participant F as File storage

    U->>API: Upload a file / paste a URL
    API->>F: Write raw/<projectId>/...
    API->>DB: Upsert sources + insert ingest_jobs(pending)
    API-->>U: 202 + jobId (frontend polls progress)

    W->>DB: claimNextJob (SKIP LOCKED)
    W->>F: Read the source file
    W->>W: Extract text (pdf/docx/pptx/OCR) + candidate images
    W->>L: Step 1: structured analysis (JSON)
    L-->>W: topics / entities / relations / contradictions / suggested pages
    loop For each suggested page
        W->>L: Step 2: generate one page with candidates + old body
        L-->>W: Markdown inside `---BEGIN FILE: path---` blocks
    end
    W->>F: Write wiki/<projectId>/<path>.md
    W->>DB: Upsert wiki_pages, recompute wiki_links, set job=done
    W->>DB: Rebuild communities (wiki_communities)
```

A few key design choices:

1. **Write files first, then the database.** In the worst case this leaves one unreferenced file; the reverse order would leave "a source row without bytes on disk", which can never self-heal.
2. **Step 2 runs page by page.** Generating the whole document at once makes output length grow linearly with page count and inevitably hits `max_tokens`; one call per page keeps both latency and retry cost bounded.
3. **The queue is just a database table.** On restart, leftover `running` jobs are reset to `pending` — no extra message broker required.
4. **LLM reachability gate.** When the worker cannot reach the inference service it stops claiming jobs; jobs stay `pending` without consuming retries and resume automatically once the service recovers.

### Page identity and deduplication

A page's unique identity is `(project_id, path)`. To converge "different spellings of the same topic" into one page, there are three layers:

- **Normalized key**: ignores directory, case, extension, and separators (`- _ space 、 ·` etc.) for deterministic deduplication.
- **LLM judgement**: step 1 injects a candidate-page list (title + excerpt + aliases + in-links), and the model decides whether to reuse or create.
- **Periodic merge**: `merge-duplicates` runs two LLM passes (high recall, then high precision) and non-destructively rewrites duplicate pages into short redirect pages pointing at the canonical one.

## Core Concepts and Data Model

| Concept | Table | Description |
| --- | --- | --- |
| Domain | `projects` | One domain = one knowledge base. Pages/sources/graph/Q&A are isolated by `project_id`; `default` is created during initialization |
| Source | `sources` | One piece of raw material; unique on `(project_id, path)`, stores `sha256` and `ingested_sha256` for incremental skipping |
| Wiki page | `wiki_pages` | LLM-generated Markdown; unique on `(project_id, path)`, with aliases/type metadata in `frontmatter` |
| Link | `wiki_links` | Page adjacency table parsed from `[[wikilink]]` references in the body |
| Ingest job | `ingest_jobs` | Persistent queue: `pending/running/done/failed/cancelled` |
| Community | `wiki_communities` | Graph community detection output (community id / size / cohesion) used for graph coloring |
| Page views | `page_views` | Accumulated by "domain + page path + calendar day", powering the dashboard and ranking |

On-disk layout (single-machine `/data` as an example):

```text
/data
├── raw/sources/<projectId>/...        # uploaded raw files (partitioned by domain UUID)
├── wiki/<projectId>/
│   ├── concepts/*.md                  # page bodies
│   ├── entities/*.md
│   ├── sources/*.md
│   └── assets/<sourceId>/*            # images extracted from documents/web pages
└── schema/                            # global purpose / schema guidance text
```

## Repository Layout

```text
.
├── backend/                    # Node + TypeScript backend (API and worker share one image)
│   ├── src/
│   │   ├── api/                # Express entry and routes
│   │   │   ├── index.ts
│   │   │   ├── fetchArticle.ts # URL import: fetch, readability, images, SSRF guard
│   │   │   └── routes/         # health / projects / ingest / pages / search / stats / chat
│   │   ├── worker/             # ingest consumer and maintenance scripts
│   │   │   ├── index.ts        # polling loop + LLM gate + graceful shutdown
│   │   │   ├── ingest.ts       # two-step CoT orchestration
│   │   │   ├── extract.ts      # pdf/docx/pptx/image OCR extraction
│   │   │   ├── prompts.ts      # analysis / per-page generation prompts
│   │   │   ├── wikiStore.ts    # page persistence, frontmatter, link recomputation
│   │   │   ├── repair-links.ts # dangling-link repair
│   │   │   ├── merge-duplicates.ts
│   │   │   ├── community-rebuild.ts
│   │   │   └── briefing.ts     # knowledge briefing (DingTalk)
│   │   ├── graph/              # graph loading, relevance, community detection
│   │   ├── config.ts           # config loading (files + environment variables)
│   │   ├── db.ts               # pg connection pool
│   │   ├── llm.ts              # OpenAI-compatible streaming client
│   │   └── search.ts           # keyword + graph retrieval
│   └── Dockerfile
├── frontend/                   # React + Vite + Nginx
│   ├── src/components/         # knowledge tree, graph, reader, Q&A, stats
│   ├── nginx.conf              # static assets + /api proxy (SSE unbuffered)
│   └── Dockerfile
├── db/schema.sql               # PostgreSQL initialization script
├── deploy/k8s/                 # Kubernetes manifests
│   ├── 01-configmap.yaml       # LLM / storage / ingest / search / API config
│   ├── 02-secret.yaml          # sensitive config template (not part of apply -k)
│   ├── 03-pvc.yaml             # shared RWX volume for raw + wiki
│   ├── 04-pv-postgres.yaml     # static hostPath PV for PostgreSQL
│   ├── 10-postgres.yaml
│   ├── 20-api.yaml
│   ├── 30-worker.yaml
│   ├── 40-frontend.yaml
│   └── 6*-cronjob-*.yaml       # graph / dangling links / merge / backup / briefing
├── docs/llmwiki-k8s-design.md  # design document (Chinese)
├── docker-compose.yml          # single-machine one-command deployment
├── kustomization.yaml          # K8s entry point (single image-parameter injection point)
└── .env.example                # environment template for the single-machine setup
```

## Quick Start (Docker Compose, Single Machine)

### Prerequisites

- Docker Desktop / Docker Engine + Compose v2
- A reachable OpenAI-compatible inference service (local or LAN)
- 4 GB RAM or more recommended (the worker extracts text and calls the LLM)

### Start

```bash
cp .env.example .env
# Edit .env and at least change:
#   POSTGRES_PASSWORD=a-strong-password
#   LLM_BASE_URL=http://host.docker.internal:8000/v1   # your inference service
#   LLM_CHAT_MODEL=your-model

docker compose up -d --build
```

On first start:

1. `init-data` initializes the shared data volume and fixes ownership;
2. `postgres` initializes the database by running [db/schema.sql](db/schema.sql) (tables + the default domain `default`);
3. `api-svc`, `worker`, and `frontend` are built and started.

Open <http://localhost:8080> in your browser.

### Verification and troubleshooting

```bash
docker compose ps                 # postgres / api-svc / worker / frontend should be running or healthy
                                  # init-data is a one-shot task; Exited (0) is expected
docker compose logs -f worker     # check whether ingest jobs are being claimed
curl -s http://localhost:8080/api/health
```

If `/api/health` returns `{"status":"ok","db":"up",...}`, the API and database are healthy.

### Stop and clean up

```bash
docker compose down               # stop and remove containers (keep volumes)
docker compose down -v            # also delete data (use with care)
```

> **Linux note**: `host.docker.internal` works out of the box on Docker Desktop. On Linux, point
> `LLM_BASE_URL` at a host address reachable from containers (e.g. `http://172.17.0.1:8000/v1`).

### Changing configuration

- All configuration is injected through `.env`; rerun `docker compose up -d` after editing.
- Data lives in the named volumes `llmwiki-data` (files) and `postgres-data` (database).
- To change the port, edit `LLMWIKI_PORT` in `.env`.

## Kubernetes Deployment

Manifests live in `deploy/k8s/`; the entry point is [kustomization.yaml](kustomization.yaml) at the repository root.

### 1. Prepare storage and ingress

- **File volume**: `03-pvc.yaml` uses `storageClassName: juicefs-sc` (RWX) by default. Without JuiceFS, change it to any StorageClass that supports `ReadWriteMany`; a single-node cluster can degrade to `ReadWriteOnce`, but the API and worker must then be scheduled on the same node.
- **Database volume**: `04-pv-postgres.yaml` is a static `hostPath` PV. **You must change the `nodeAffinity` node name to your own node**, and `/data/llmwiki/postgres` must exist (or be created by `DirectoryOrCreate`).
- **Ingress**: `40-frontend.yaml` exposes the frontend with `type: LoadBalancer`. If your cluster has no LB implementation, switch to `NodePort` or add an Ingress (proxy `/api` to `api-svc:8080` with buffering disabled for SSE).

### 2. Build and push images

```bash
REGISTRY=<your-registry>            # e.g. registry.example.com
TAG=0.1.0

docker build -t "$REGISTRY/llmwiki/backend:$TAG"  ./backend
docker build -t "$REGISTRY/llmwiki/frontend:$TAG" ./frontend
docker push "$REGISTRY/llmwiki/backend:$TAG"
docker push "$REGISTRY/llmwiki/frontend:$TAG"
```

> In mainland China you can add `--build-arg NODE_IMAGE=m.daocloud.io/docker.io/library/node:22-alpine`
> (for the frontend also `--build-arg NGINX_IMAGE=...nginx:1.27-alpine`).
> With a self-signed private registry, `docker buildx` does not read the host's `~/.docker/certs.d`;
> build and `--load` into the local daemon first, then `docker push`.

### 3. Inject the image addresses

Open [kustomization.yaml](kustomization.yaml) at the repository root and edit only the `images` section:

```yaml
images:
  - name: llmwiki/backend
    newName: registry.example.com/llmwiki/backend
    newTag: "0.1.0"
  - name: llmwiki/frontend
    newName: registry.example.com/llmwiki/frontend
    newTag: "0.1.0"
```

All Deployment / StatefulSet / CronJob images are replaced accordingly. You can also do it from the CLI:

```bash
kustomize edit set image \
  llmwiki/backend=registry.example.com/llmwiki/backend:0.1.0 \
  llmwiki/frontend=registry.example.com/llmwiki/frontend:0.1.0
```

If the images live in a private registry, create a pull secret and add
`imagePullSecrets: [{name: registry-credentials}]` under the workload's `spec.template.spec`:

```bash
kubectl create secret docker-registry registry-credentials -n llmwiki \
  --docker-server=<registry-host> \
  --docker-username=<username> \
  --docker-password=<password>
```

### 4. Create the Secret

`02-secret.yaml` is only a template and is **not** part of `kubectl apply -k`, so that credentials are not committed to Git and already-rotated credentials are not overwritten. Create it as described at the top of that file:

```bash
PW="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-24)"
kubectl create secret generic llmwiki-secret -n llmwiki \
  --from-literal=LLM_API_KEY='' \
  --from-literal=POSTGRES_PASSWORD="$PW" \
  --from-literal=DB_DSN="postgres://llmwiki:${PW}@postgres-svc:5432/llmwiki" \
  --dry-run=client -o yaml | kubectl apply -f -
```

### 5. Configure the LLM

Edit `llm-config.yaml` inside `deploy/k8s/01-configmap.yaml`:

```yaml
base_url: http://your-llm-host:8000/v1
chat_model: your-model
ingest_model: your-model
```

You can also override these with `LLM_BASE_URL` / `LLM_CHAT_MODEL` / `LLM_INGEST_MODEL` / `LLM_API_KEY` environment variables (higher priority).

### 6. Deploy

```bash
kubectl apply -k .
kubectl -n llmwiki get pods -w
kubectl -n llmwiki get svc frontend-svc     # obtain the external address
```

### 7. Optional components

- **Backup CronJob** (`63-cronjob-backup.yaml`): requires JuiceFS + Redis metadata + a separate backup host, and is disabled by default. Before enabling it, create `llmwiki-backup-secret` (remote address + SSH key) and `REDIS_URL` in `llmwiki-secret`, then run `kubectl apply -f deploy/k8s/63-cronjob-backup.yaml`.
- **Knowledge briefing** (`64-cronjob-briefing.yaml`): needs a DingTalk custom robot. When `DINGTALK_WEBHOOK` is unset, the job skips sending and exits successfully.

### Upgrading

```bash
# Change newTag in kustomization.yaml, or push the same tag again (imagePullPolicy: Always)
kubectl apply -k .
kubectl -n llmwiki rollout status deploy/api deploy/frontend
kubectl -n llmwiki rollout status sts/worker
```

## Configuration

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `CONFIG_DIR` | `/etc/llmwiki` | Config directory; if absent, everything comes from environment variables and defaults |
| `STORAGE_ROOT` | `/data` | Data root; `raw/sources`, `wiki`, `schema` are derived from it |
| `DB_DSN` | `postgres://llmwiki:llmwiki@localhost:5432/llmwiki` | PostgreSQL connection string |
| `LLM_BASE_URL` | `http://localhost:8000/v1` | OpenAI-compatible endpoint (must include `/v1`) |
| `LLM_API_KEY` | empty | Inference auth; leave empty if not required |
| `LLM_CHAT_MODEL` | `default` | Model for Q&A and analysis |
| `LLM_INGEST_MODEL` | same as `LLM_CHAT_MODEL` | Model for page compilation; can route to a cheaper model |
| `LLM_TIMEOUT_SEC` | `300` (1800 in K8s) | Timeout for a single LLM call |
| `LLM_MAX_TOKENS` | `4096` (32768 in K8s) | Output budget per call (reasoning also consumes it) |
| `PORT` | `8080` | API listen port |
| `DINGTALK_WEBHOOK` | empty | DingTalk robot webhook for the briefing (includes `access_token`) |
| `DINGTALK_SECRET` | empty | DingTalk signing secret (starts with `SEC`) |

### Config files

The K8s setup mounts the following files under `CONFIG_DIR`; the single-machine setup uses environment variables only.

| File | Contents |
| --- | --- |
| `llm-config.yaml` | `provider` / `base_url` / `chat_model` / `ingest_model` / `stream` / `timeout_sec` / `max_tokens` |
| `storage` | `raw_root` / `wiki_root` / `schema_root` |
| `ingest` | `concurrency` / `retry_max` / `incremental_cache` / `poll_interval_ms` / `llm_probe_interval_ms` |
| `search` | `mode` (`keyword+graph`) / `vector` (fixed `false` in v1) |
| `api` | `port` / `auth` (default `none`) |

> Reasoning models: `stream` must be `true`. A non-streaming request receives no bytes during the
> "thinking" phase and is cut off by Node's built-in fetch `bodyTimeout` (300s), producing a
> misleading `fetch failed`.

## API Reference

All endpoints are prefixed with `/api`. When `project` is omitted, the earliest-created domain is used; `project=*` means all domains.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | Health check (503 when the DB is down) |
| GET | `/api/projects` | Domain list (with page/source counts) |
| POST | `/api/projects` | Create a domain |
| PUT | `/api/projects/:id` | Rename a domain / update purpose / schema |
| DELETE | `/api/projects/:id` | Delete a domain and its data |
| GET | `/api/projects/:id/guidance` | Effective purpose / schema for a domain |
| GET | `/api/projects/defaults` | Global default purpose / schema |
| POST | `/api/sources` | Upload a file (multipart, ≤ 100 MB per file) |
| POST | `/api/sources/url` | Import a web page / PDF by URL |
| GET | `/api/sources` | Source list |
| GET | `/api/sources/:id/file` | Download/preview a raw file (whitelisted types inline, others as attachments) |
| GET | `/api/jobs` | Job list (running jobs first) |
| POST | `/api/jobs/:id/retry` | Retry a failed job |
| POST | `/api/jobs/:id/cancel` | Cancel a queued job |
| DELETE | `/api/jobs/:id` | Delete a job (terminal states only); cascades sources, pages, links, and files |
| GET | `/api/pages` | Page list (knowledge tree) |
| GET | `/api/pages/content` | Page body + source attribution + related pages + in-links |
| POST | `/api/pages/view` | Record one page view (aggregated per day) |
| GET | `/api/graph` | Full graph nodes and edges (including communities) |
| GET | `/api/wiki-assets/:sourceId/:file` | Page images |
| GET | `/api/search` | Keyword + graph retrieval |
| POST | `/api/chat` | Streaming Q&A over retrieved snippets (SSE) |
| GET | `/api/stats` | Knowledge base size, update trend, views, entry ranking |

## Supported Formats and Limits

| Item | Limit |
| --- | --- |
| Single upload | 100 MB |
| URL web page | 10 MB, 20s timeout, up to 5 redirects |
| URL PDF | 50 MB |
| URL images | 4 MB each, 24 MB total, at most 30 images |
| Extracted text | 200,000 characters (truncated with a warning) |
| Supported formats | md / markdown / txt / org / pdf / docx / pptx / png / jpg / jpeg / webp / bmp / tif / tiff |
| Not supported | xlsx |

URL import security constraints: only `http/https`; loopback, private, and link-local addresses are rejected; **every redirect hop is re-validated**; decoding follows `Content-Type` and `<meta charset>` (GBK Chinese sites included); relative links are made absolute; hotlink-protected images are dropped.

## Scheduled Jobs

The K8s manifests include the following CronJobs. `schedule` is interpreted in the cluster time zone (only the briefing sets `timeZone: Asia/Shanghai` explicitly), so check it against your own time zone before deploying:

| Job | Time | Purpose |
| --- | --- | --- |
| `graph-rebuild` | Daily 03:00 | Recompute graph communities and cohesion into `wiki_communities` |
| `repair-links` | Daily 03:30 | Repair `[[dangling links]]`: normalize spelling → LLM merge → create stubs for frequent targets → downgrade long-tail to plain text |
| `llmwiki-backup` | Daily 04:00 | Bundle files + `pg_dump` + Redis snapshot to a separate backup host, keep 7 copies (optional) |
| `merge-duplicates` | Sundays 04:00 | Two-pass LLM pairing to merge duplicate topic pages (non-destructive) |
| `knowledge-briefing` | Daily 09:00 | Summarize the previous day's new sources/pages, let the LLM write an intro, and push to DingTalk (skipped when unconfigured) |

Every job sets `concurrencyPolicy: Forbid`; link repair and page merge additionally check that the ingest queue is idle before rewriting the wiki directory.

## Local Development

Requires Node.js 22+ and a PostgreSQL (you can start only the database with Compose):

```bash
# Start only the database
docker compose up -d postgres

# Backend: run the API and worker separately
cd backend
npm install
DB_DSN='postgres://llmwiki:<password>@localhost:5432/llmwiki' \
LLM_BASE_URL='http://localhost:8000/v1' LLM_CHAT_MODEL='your-model' \
npm run dev:api

# In another terminal
cd backend
DB_DSN='postgres://llmwiki:<password>@localhost:5432/llmwiki' \
LLM_BASE_URL='http://localhost:8000/v1' LLM_CHAT_MODEL='your-model' \
npm run dev:worker

# Frontend (/api is proxied to localhost:8080)
cd frontend
npm install
npm run dev
```

Type checking:

```bash
cd backend  && npx tsc --noEmit
cd frontend && npx tsc --noEmit
```

## Security Notes

- The service has **no authentication by default**, which suits a local machine or a trusted LAN. Before exposing it to the internet, add OAuth / Basic Auth at a gateway or extend `api.auth`.
- Database passwords, inference keys, DingTalk secrets, and backup SSH keys are injected via Secret / `.env` and **must not be committed to Git**. `deploy/k8s/02-secret.yaml` in the repository contains placeholders only.
- URL import ships with SSRF protection (protocol allowlist, private-address rejection, per-hop validation, size and timeout caps), but do not expose the import endpoint to untrusted users.
- Deleting a job is destructive: it cascades to the source, generated pages, links, and files on disk. Back up accordingly.

## FAQ

**Q: Imports stay in `pending` / the UI says "waiting for the LLM to recover".**
A: The worker cannot reach the inference service. Check that `LLM_BASE_URL` includes `/v1`, that the address is reachable from inside the container, and that the model name is correct. Once the service recovers, the worker continues automatically; no retry is needed.

**Q: URL import returns 403 or empty content.**
A: Some sites are anti-crawling or require JavaScript rendering (certain Zhihu pages, paywalls). Use file upload for those (print to PDF in the browser, or save the page manually).

**Q: Why did the same topic end up on two pages?**
A: When an earlier candidate list lacked a hub page, the model may have decided to create a new one. Wait for the Sunday `merge-duplicates` run, or execute it manually:

```bash
node dist/worker/merge-duplicates.js --all --apply --llm
```

**Q: A `[[link]]` in a page does not open.**
A: The target page does not exist. The daily `repair-links` job fixes these; you can also run `node dist/worker/repair-links.js --all --apply` manually.

**Q: Where is single-machine data stored, and how do I back it up?**
A: Files are in the `llmwiki-data` volume and the database is in `postgres-data`. Minimal backup:

```bash
docker run --rm -v llmwiki_llmwiki-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/llmwiki-data.tgz -C /data .
docker compose exec -T postgres pg_dump -U llmwiki -Fc llmwiki > llmwiki.pgdump
```

**Q: The API keeps hitting ImagePullBackOff in Kubernetes.**
A: The image address was not updated, or a private registry lacks `imagePullSecrets`. Check the `images` section of `kustomization.yaml` and the Secret.

**Q: The frontend loads but every API call returns 404.**
A: Nginx proxies to `api-svc:8080`. In K8s the Service is named `api-svc`; in the Compose setup the service name is deliberately identical. If you rename it, update `frontend/nginx.conf` as well.

## License

This project is licensed under the [MIT License](LICENSE) with one additional restriction: **Anthropic PBC and its affiliates may not use this software**, including for training, evaluating, or improving any machine learning model.

> Note: because of this additional clause, the project is source-available rather than OSI-approved open source.

---

## Acknowledgements

- Pattern reference: [nashsu/llm_wiki](https://github.com/nashsu/llm_wiki) (whose idea originates from Andrej Karpathy's "LLM Wiki")
- Design document (Chinese): [docs/llmwiki-k8s-design.md](docs/llmwiki-k8s-design.md)
