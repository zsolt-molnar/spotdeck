import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assertKeyModeForLive,
  buildAuthHeaders,
  buildSigningMessage,
  loadPrivateKeyPem,
  signEd25519,
} from '../src/providers/revolut-x/revolut-x.auth.js';

describe('revolut-x auth', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');

  it('concatenates timestamp+METHOD+path+query+body without separators', () => {
    const msg = buildSigningMessage({
      timestamp: '1783616701644',
      method: 'GET',
      path: '/api/1.0/orders/active',
      query: 'limit=10',
      body: '',
    });
    expect(msg).toBe('1783616701644GET/api/1.0/orders/activelimit=10');
  });

  it('includes minified JSON body for POST', () => {
    const body = JSON.stringify({
      client_order_id: 'abc',
      symbol: 'BTC-USD',
      side: 'buy',
      order_configuration: { market: { quote_size: '50.00' } },
    });
    const msg = buildSigningMessage({
      timestamp: '1765360896219',
      method: 'post',
      path: '/api/1.0/orders',
      body,
    });
    expect(msg.startsWith('1765360896219POST/api/1.0/orders{')).toBe(true);
    expect(msg.endsWith(body)).toBe(true);
  });

  it('produces base64 Ed25519 signature and auth headers', () => {
    const timestamp = '1700000000000';
    const body = '{"a":1}';
    const headers = buildAuthHeaders({
      apiKey: 'k'.repeat(64),
      timestamp,
      method: 'POST',
      path: '/api/1.0/orders',
      body,
      privateKey,
    });
    expect(headers['X-Revx-API-Key']).toHaveLength(64);
    expect(headers['X-Revx-Timestamp']).toBe(timestamp);
    expect(headers['X-Revx-Signature']).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(Buffer.from(headers['X-Revx-Signature'], 'base64')).toHaveLength(64);

    const message = buildSigningMessage({
      timestamp,
      method: 'POST',
      path: '/api/1.0/orders',
      body,
    });
    expect(signEd25519(message, privateKey)).toBe(headers['X-Revx-Signature']);
    const sigBuf = Buffer.from(headers['X-Revx-Signature'] ?? '', 'base64');
    expect(verify(null, Buffer.from(message, 'utf8'), publicKey, sigBuf)).toBe(true);
  });

  it('enforces strict PEM permissions in live mode and fails closed on unknown mode', () => {
    expect(() => assertKeyModeForLive(0o600, false)).not.toThrow();
    expect(() => assertKeyModeForLive(0o400, false)).not.toThrow();
    expect(() => assertKeyModeForLive(0o644, false)).toThrow(/KEY_PERMS|0o644/);
    expect(() => assertKeyModeForLive(null, false)).toThrow(/unable to verify/);
    expect(() => assertKeyModeForLive(0o644, true)).not.toThrow();
  });

  it('redacts the filesystem path when a private key file is missing', () => {
    const secretPath = '/tmp/very-secret-nonexistent-spotdeck-key.pem';
    expect(() => loadPrivateKeyPem(secretPath)).toThrow(/Private key file not found/);
    try {
      loadPrivateKeyPem(secretPath);
    } catch (err) {
      expect(String(err)).not.toContain(secretPath);
    }
  });
});
