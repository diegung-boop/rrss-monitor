/**
 * Environment variable loading with strict validation.
 * All env access goes through here — never read process.env directly elsewhere.
 */
import { config } from 'dotenv';
import { z } from 'zod';

// Load .env.local for development
config({ path: '.env.local' });

const EnvSchema = z.object({
  // Supabase
  SUPABASE_URL: z.string().url(),
  SUPABASE_ANON_KEY: z.string().min(1),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  DATABASE_URL: z.string().min(1),

  // Apify
  APIFY_API_TOKEN: z.string().min(1).optional(),
  APIFY_WEBHOOK_SECRET: z.string().min(1).optional(),

  // Public base URL of this deployment, used to build the Apify webhook callback URL.
  APP_BASE_URL: z.string().url().optional(),

  // Internal collection worker. Vercel sends CRON_SECRET as a Bearer token;
  // Supabase Cron can call the same endpoint with the same header.
  CRON_SECRET: z.string().min(16).optional(),
  COLLECTION_WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(20).optional(),
  COLLECTION_WORKER_MAX_RUN_MS: z.coerce.number().int().min(1_000).max(300_000).optional(),
});

export type Env = z.infer<typeof EnvSchema>;

let _env: Env | null = null;

/**
 * Get validated environment variables.
 * Throws on first call if required vars are missing.
 */
export function getEnv(): Env {
  if (_env) return _env;

  const result = EnvSchema.safeParse(process.env);
  if (!result.success) {
    const missing = result.error.issues
      .map(i => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Missing or invalid environment variables:\n${missing}`);
  }

  _env = result.data;
  return _env;
}

/**
 * Get a single env var, throwing if not set.
 * Use for vars needed outside the full Env schema (e.g., in scripts).
 */
export function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Required environment variable ${key} is not set`);
  }
  return value;
}
