import { z } from 'zod';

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
  return parsed.data;
}

export const APP_CONFIG = Symbol('APP_CONFIG');
