import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');

// Always load repo-root .env (npm workspace cwd is often apps/server).
loadDotenv({ path: path.join(REPO_ROOT, '.env') });
loadDotenv(); // allow local overrides

const boolFromEnv = z.union([z.boolean(), z.string()]).transform((v) => {
  if (typeof v === 'boolean') {
    return v;
  }
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
});

const envSchema = z.object({
  DRY_RUN: boolFromEnv.default(true),
  REVX_BASE_URL: z.string().url().default('https://revx.revolut.com'),
  REVX_API_KEY: z.string().default(''),
  REVX_PRIVATE_KEY_PATH: z.string().default('secrets/revx_key.pem'),
  REVX_PRIVATE_KEY_PASSPHRASE: z.string().optional(),
  SPOTDECK_DB_PATH: z.string().default('data/spotdeck.sqlite'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(3001),
  UI_AUTH_TOKEN: z.string().optional(),
  ALLOWED_ORIGINS: z.string().default(''),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;

export function loadEnv(overrides?: Partial<Record<keyof Env, string | boolean | number>>): Env {
  const parsed = envSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${parsed.error.message}`);
  }
  cached = parsed.data;
  return cached;
}

export function getEnv(): Env {
  return cached ?? loadEnv();
}

export function hasLiveCredentials(env: Env = getEnv()): boolean {
  if (!env.REVX_API_KEY || !env.REVX_PRIVATE_KEY_PATH) {
    return false;
  }
  const resolved = path.isAbsolute(env.REVX_PRIVATE_KEY_PATH)
    ? env.REVX_PRIVATE_KEY_PATH
    : path.resolve(REPO_ROOT, env.REVX_PRIVATE_KEY_PATH);
  return fs.existsSync(resolved);
}

export function getRepoRoot(): string {
  return REPO_ROOT;
}
