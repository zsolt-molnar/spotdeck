import { createHash, timingSafeEqual } from 'node:crypto';
import type { Env } from '../config/env.js';

export function normalizeHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return typeof value === 'string' ? value : undefined;
}

/** Constant-time token check via SHA-256 digests so mismatched lengths never throw RangeError. */
export function tokensMatch(provided: string | undefined, expected: string): boolean {
  if (provided === undefined || provided.length === 0) {
    return false;
  }
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Allows requests with no Origin header (curl, same-origin non-CORS, Fastify inject),
 * localhost / 127.0.0.1 on any port (Vite dev proxy + Fastify prod), and entries in ALLOWED_ORIGINS.
 */
export function isAllowedOrigin(origin: string | undefined, env: Env): boolean {
  if (!origin) {
    return true;
  }
  const extra = env.ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes(origin)) {
    return true;
  }
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false;
    }
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  } catch {
    return false;
  }
}

export function assertUiAuth(
  headers: Record<string, string | string[] | undefined>,
  query: Record<string, unknown>,
  env: Env,
): void {
  const origin = normalizeHeader(headers.origin);
  if (!isAllowedOrigin(origin, env)) {
    throw Object.assign(new Error('Forbidden origin'), { statusCode: 403 });
  }
  if (!env.UI_AUTH_TOKEN) {
    return;
  }
  const token =
    normalizeHeader(headers['x-ui-token']) ??
    (typeof query.token === 'string' ? query.token : undefined);
  if (!tokensMatch(token, env.UI_AUTH_TOKEN)) {
    throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
  }
}
