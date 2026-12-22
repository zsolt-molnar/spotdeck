import { type KeyObject, createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExchangeError } from '../../core/exchange.error.js';
import { logger } from '../../utils/logger.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../');

export function buildSigningMessage(params: {
  timestamp: string;
  method: string;
  path: string;
  query?: string;
  body?: string;
}): string {
  const method = params.method.toUpperCase();
  const query = params.query ?? '';
  const body = params.body ?? '';
  return `${params.timestamp}${method}${params.path}${query}${body}`;
}

export function loadPrivateKeyPem(
  keyPath: string,
  passphrase?: string,
): { pem: string; key: KeyObject; mode: number | null } {
  const resolved = path.isAbsolute(keyPath) ? keyPath : path.resolve(REPO_ROOT, keyPath);
  if (!fs.existsSync(resolved)) {
    throw new ExchangeError('Private key file not found', { code: 'KEY_MISSING' });
  }
  let mode: number | null = null;
  try {
    const st = fs.statSync(resolved);
    mode = st.mode & 0o777;
    if ((mode & 0o177) !== 0) {
      logger.warn(
        { mode: `0o${mode.toString(8)}` },
        'Private key permissions are looser than 0o600/0o400',
      );
    }
  } catch {
    mode = null;
  }
  const pem = fs.readFileSync(resolved, 'utf8');
  const key = createPrivateKey(passphrase ? { key: pem, format: 'pem', passphrase } : pem);
  return { pem, key, mode };
}

export function assertKeyModeForLive(mode: number | null, dryRun: boolean): void {
  if (dryRun || process.platform === 'win32') {
    return;
  }
  if (mode === null) {
    throw new ExchangeError('Refusing live trading: unable to verify private key permissions', {
      code: 'KEY_PERMS',
    });
  }
  if ((mode & 0o177) !== 0) {
    throw new ExchangeError(
      `Refusing live trading: private key mode is 0o${mode.toString(8)}, require 0o600 or 0o400`,
      { code: 'KEY_PERMS' },
    );
  }
}

export function signEd25519(message: string, privateKey: KeyObject): string {
  const signature = sign(null, Buffer.from(message, 'utf8'), privateKey);
  return signature.toString('base64');
}

export function buildAuthHeaders(params: {
  apiKey: string;
  timestamp: string;
  method: string;
  path: string;
  query?: string;
  body?: string;
  privateKey: KeyObject;
}): Record<string, string> {
  const message = buildSigningMessage({
    timestamp: params.timestamp,
    method: params.method,
    path: params.path,
    query: params.query,
    body: params.body,
  });
  const signature = signEd25519(message, params.privateKey);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Revx-API-Key': params.apiKey,
    'X-Revx-Timestamp': params.timestamp,
    'X-Revx-Signature': signature,
  };
  if (params.body) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}
