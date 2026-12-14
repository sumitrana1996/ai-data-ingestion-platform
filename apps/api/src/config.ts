import { z } from 'zod';

/** An env var that is set to an empty string counts as unset. */
const optionalText = z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url(),
  /** 32 bytes, base64. Encrypts connector credentials at rest. */
  CREDENTIALS_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64 encoded'),
  CLERK_SECRET_KEY: z.string().optional(),
  EMBEDDINGS_PROVIDER: z.enum(['openai', 'fake']).default('fake'),
  OPENAI_API_KEY: z.string().optional(),
  EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().min(8).max(2000).default(1536),
  /** Bucket for uploaded files. In AWS leave the endpoint and keys unset to use the task's IAM role. */
  S3_BUCKET: z.string().default('ingest-artifacts'),
  S3_REGION: z.string().default('us-east-1'),
  S3_ENDPOINT: z.string().url().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  /**
   * Chat model for the memory `reflect` tool. "none" (default) leaves reflect off. "openai" calls any OpenAI-compatible
   * chat endpoint: the hosted API, or a local llama.cpp, LM Studio or Ollama server through REFLECT_BASE_URL.
   */
  REFLECT_PROVIDER: z.enum(['none', 'openai', 'fake']).default('none'),
  REFLECT_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  REFLECT_MODEL: z.string().default('gpt-4o-mini'),
  /** Falls back to OPENAI_API_KEY. A local server usually needs none. */
  REFLECT_API_KEY: optionalText,
  /** Runs the daily memory jobs (backup, brief, log pruning) inside the API process. */
  MEMORY_JOBS: z.enum(['on', 'off']).default('on'),
  /** How many daily memory backups to keep per project. */
  MEMORY_BACKUP_KEEP: z.coerce.number().int().min(1).max(365).default(14),
  /** Days of memory access log to keep. */
  MEMORY_LOG_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** Store the search text of recall and reflect calls in the access log. */
  MEMORY_LOG_QUERIES: z.enum(['on', 'off']).default('on'),
  /** Shared rate limit counters across API instances. Leave empty to count in each process's memory. */
  REDIS_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  /** Default limits for every organization. 0 means unlimited. Override one organization in organization_quotas. */
  QUOTA_MAX_PROJECTS: z.coerce.number().int().min(0).default(0),
  QUOTA_MAX_SOURCES: z.coerce.number().int().min(0).default(0),
  QUOTA_MAX_DOCUMENTS: z.coerce.number().int().min(0).default(0),
  QUOTA_MAX_SEARCHES_PER_MONTH: z.coerce.number().int().min(0).default(0),
  /** Bearer token Prometheus presents to GET /metrics. Leave empty to disable the endpoint. */
  METRICS_TOKEN: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(16).optional()),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  MAX_FILE_MB: z.coerce.number().int().min(1).max(2048).default(100),
  /**
   * Public address of the dashboard, for example https://app.example.com. OAuth providers send the user back to
   * `<this>/oauth/callback`, so register exactly that address with each provider. Leave empty to turn "Connect" off.
   */
  OAUTH_REDIRECT_BASE_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()).transform((v) => v?.replace(/\/+$/, '')),
  /** Per-provider OAuth app credentials. A provider shows a Connect button only when both of its values are set. */
  GOOGLE_OAUTH_CLIENT_ID: optionalText,
  GOOGLE_OAUTH_CLIENT_SECRET: optionalText,
  NOTION_OAUTH_CLIENT_ID: optionalText,
  NOTION_OAUTH_CLIENT_SECRET: optionalText,
  SLACK_OAUTH_CLIENT_ID: optionalText,
  SLACK_OAUTH_CLIENT_SECRET: optionalText,
  GITHUB_OAUTH_CLIENT_ID: optionalText,
  GITHUB_OAUTH_CLIENT_SECRET: optionalText,
  CLERK_AUTHORIZED_PARTIES: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [])),
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  if (parsed.data.NODE_ENV === 'production' && !parsed.data.CLERK_SECRET_KEY) {
    throw new Error('Invalid configuration: CLERK_SECRET_KEY is required in production');
  }
  if (parsed.data.EMBEDDINGS_PROVIDER === 'openai' && !parsed.data.OPENAI_API_KEY) {
    throw new Error('Invalid configuration: OPENAI_API_KEY is required when EMBEDDINGS_PROVIDER=openai');
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.EMBEDDINGS_PROVIDER === 'fake') {
    throw new Error('Invalid configuration: EMBEDDINGS_PROVIDER=fake is not allowed in production');
  }
  if (parsed.data.REFLECT_PROVIDER === 'openai' && !parsed.data.REFLECT_API_KEY && !parsed.data.OPENAI_API_KEY && new URL(parsed.data.REFLECT_BASE_URL).hostname === 'api.openai.com') {
    throw new Error('Invalid configuration: REFLECT_API_KEY or OPENAI_API_KEY is required for the hosted OpenAI chat API');
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.REFLECT_PROVIDER === 'fake') {
    throw new Error('Invalid configuration: REFLECT_PROVIDER=fake is not allowed in production');
  }
  return parsed.data;
}

export const APP_CONFIG = Symbol('APP_CONFIG');
