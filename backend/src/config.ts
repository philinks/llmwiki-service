import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as parseYaml } from 'js-yaml';

/**
 * 配置加载：与 deploy/k8s/01-configmap.yaml 的键一一对应。
 * CONFIG_DIR（默认 /etc/llmwiki）下：
 *   - llm-config.yaml  → LLM 连接信息
 *   - storage          → raw_root / wiki_root / schema_root
 *   - ingest           → concurrency / retry_max / incremental_cache / poll_interval_ms / llm_probe_interval_ms
 *   - search           → mode / vector
 *   - api              → port / auth
 * 后四个键在 ConfigMap 中是无扩展名的文件，因此同时尝试 `<name>` 与 `<name>.yaml`。
 * 环境变量优先级最高：LLM_BASE_URL / LLM_API_KEY / LLM_CHAT_MODEL / LLM_INGEST_MODEL / DB_DSN / STORAGE_ROOT。
 */

export interface LlmConfig {
  provider: string;
  baseUrl: string;
  chatModel: string;
  ingestModel: string;
  stream: boolean;
  timeoutSec: number;
  maxTokens: number;
  apiKey: string;
}

export interface StorageConfig {
  rawRoot: string;
  wikiRoot: string;
  schemaRoot: string;
}

export interface IngestConfig {
  concurrency: number;
  retryMax: number;
  incrementalCache: boolean;
  pollIntervalMs: number;
  /**
   * LLM 不可达时，worker 探测推理服务的间隔（毫秒）。
   * 不可达期间 worker 会停止认领任务、按此间隔重探，避免把整批 pending 打成 failed。
   */
  llmProbeIntervalMs: number;
}

export interface SearchConfig {
  mode: string;
  vector: boolean;
}

export interface ApiConfig {
  port: number;
  auth: string;
}

export interface NotifyConfig {
  /** 钉钉自定义机器人 webhook（含 access_token）。 */
  dingtalkWebhook: string;
  /** 加签密钥（SEC 开头）；留空表示该机器人只用 IP 白名单。 */
  dingtalkSecret: string;
}

export interface AppConfig {
  configDir: string;
  dbDsn: string;
  llm: LlmConfig;
  storage: StorageConfig;
  ingest: IngestConfig;
  search: SearchConfig;
  api: ApiConfig;
  notify: NotifyConfig;
}

function readSection<T extends object>(configDir: string, name: string): Partial<T> {
  const candidates = [join(configDir, name), join(configDir, `${name}.yaml`), join(configDir, `${name}.yml`)];
  const found = candidates.find((p) => existsSync(p));
  if (!found) return {};
  const parsed = parseYaml(readFileSync(found, 'utf8'));
  return (parsed ?? {}) as Partial<T>;
}

function readLlm(configDir: string): Partial<{
  provider: string;
  base_url: string;
  chat_model: string;
  ingest_model: string;
  stream: boolean;
  timeout_sec: number;
  max_tokens: number;
}> {
  const file = join(configDir, 'llm-config.yaml');
  if (!existsSync(file)) return {};
  return (parseYaml(readFileSync(file, 'utf8')) ?? {}) as Record<string, never>;
}

/**
 * 读取环境变量时把「未设置」与「设成空串」一视同仁。
 * docker-compose 里 `LLM_INGEST_MODEL: ${LLM_INGEST_MODEL:-}` 这类写法会注入空串，
 * 若按 ?? 判断就会得到一个空模型名，因此这里统一回落到文件配置/默认值。
 */
function envStr(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') return undefined;
  return value;
}

export function loadConfig(): AppConfig {
  const env = process.env;
  const configDir = env.CONFIG_DIR ?? '/etc/llmwiki';
  const dataRoot = env.STORAGE_ROOT ?? '/data';

  const llmFile = readLlm(configDir);
  const storage = readSection<{ raw_root: string; wiki_root: string; schema_root: string }>(configDir, 'storage');
  const ingest = readSection<{
    concurrency: number;
    retry_max: number;
    incremental_cache: boolean;
    poll_interval_ms: number;
    llm_probe_interval_ms: number;
  }>(configDir, 'ingest');
  const search = readSection<{ mode: string; vector: boolean }>(configDir, 'search');
  const api = readSection<{ port: number; auth: string }>(configDir, 'api');

  return {
    configDir,
    dbDsn: envStr('DB_DSN') ?? 'postgres://llmwiki:llmwiki@localhost:5432/llmwiki',
    llm: {
      provider: llmFile.provider ?? 'openai-compat',
      baseUrl: envStr('LLM_BASE_URL') ?? llmFile.base_url ?? 'http://localhost:8000/v1',
      chatModel: envStr('LLM_CHAT_MODEL') ?? llmFile.chat_model ?? 'default',
      ingestModel:
        envStr('LLM_INGEST_MODEL') ??
        envStr('LLM_CHAT_MODEL') ??
        llmFile.ingest_model ??
        llmFile.chat_model ??
        'default',
      stream: llmFile.stream ?? true,
      timeoutSec: Number(env.LLM_TIMEOUT_SEC ?? llmFile.timeout_sec ?? 300),
      maxTokens: Number(env.LLM_MAX_TOKENS ?? llmFile.max_tokens ?? 4096),
      apiKey: env.LLM_API_KEY ?? '',
    },
    storage: {
      rawRoot: storage.raw_root ?? join(dataRoot, 'raw', 'sources'),
      wikiRoot: storage.wiki_root ?? join(dataRoot, 'wiki'),
      schemaRoot: storage.schema_root ?? join(dataRoot, 'schema'),
    },
    ingest: {
      concurrency: Number(ingest.concurrency ?? 1),
      retryMax: Number(ingest.retry_max ?? 3),
      incrementalCache: ingest.incremental_cache ?? true,
      pollIntervalMs: Number(ingest.poll_interval_ms ?? 2000),
      llmProbeIntervalMs: Number(ingest.llm_probe_interval_ms ?? 30000),
    },
    search: {
      mode: search.mode ?? 'keyword+graph',
      vector: search.vector ?? false,
    },
    api: {
      port: Number(api.port ?? env.PORT ?? 8080),
      auth: api.auth ?? 'none',
    },
    // 钉钉机器人凭据只走 Secret 注入的 env，不落 ConfigMap
    notify: {
      dingtalkWebhook: env.DINGTALK_WEBHOOK ?? '',
      dingtalkSecret: env.DINGTALK_SECRET ?? '',
    },
  };
}

let cached: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cached) cached = loadConfig();
  return cached;
}