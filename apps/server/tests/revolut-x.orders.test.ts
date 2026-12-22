import { generateKeyPairSync, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LimitOrderRequest } from '@spotdeck/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { RevolutXProvider } from '../src/providers/revolut-x/revolut-x.provider.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotdeck-'));
const keyPath = path.join(dir, 'test-key');
fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
afterAll(() => fs.rmSync(dir, { recursive: true }));

interface Call {
  method: string;
  path: string;
  query: string;
  body: string;
  headers: Record<string, string>;
}
type Reply = { status?: number; json?: unknown; headers?: Record<string, string> } | Error;

const PAIRS = {
  'SOL/USD': {
    base_step: '0.0001',
    quote_step: '0.01',
    min_order_size: '0.001',
    min_order_size_quote: '0.01',
  },
};

async function setup(handler: (call: Call) => Reply | undefined, dryRun = false) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: url.search.slice(1),
      body: String(init?.body ?? ''),
      headers: init?.headers as Record<string, string>,
    };
    calls.push(call);
    let reply = handler(call);
    if (!reply && call.path.endsWith('/configuration/pairs')) {
      reply = { json: PAIRS };
    }
    if (!reply && call.path.endsWith('/tickers')) {
      reply = { json: { data: [{ symbol: 'SOL/USD', bid: '56.947', ask: '56.96' }] } };
    }
    if (reply instanceof Error) {
      throw reply;
    }
    const status = reply?.status ?? 200;
    const text = reply?.json === undefined ? null : JSON.stringify(reply.json);
    return new Response(text, { status, headers: reply?.headers });
  }) as typeof fetch;
  const env = loadEnv({
    DRY_RUN: dryRun,
    REVX_BASE_URL: 'https://revx.test',
    REVX_API_KEY: 'k'.repeat(64),
    REVX_PRIVATE_KEY_PATH: keyPath,
  });
  const provider = new RevolutXProvider(env, fetchImpl, {
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
  });
  await provider.initialize();
  return { provider, calls, sleeps };
}

const request: LimitOrderRequest = {
  clientOrderId: '3b364427-1f4f-4f66-9935-86b6fb115d26',
  pair: { base: 'SOL', quote: 'USD' },
  side: 'buy',
  amountType: 'quote',
  amount: '100.009',
  limitPrice: '56.9479',
  postOnly: true,
  triggerSource: 'strategy',
};

const isPost = (c: Call) => c.method === 'POST';

describe('Revolut X orders', () => {
  it('sends a post-only limit rounded to the pair rules', async () => {
    const { provider, calls } = await setup((c) =>
      isPost(c) ? { json: { data: { venue_order_id: 'v1', state: 'new' } } } : undefined,
    );
    await provider.getTicker('SOL/USD');
    const result = await provider.placeLimitOrder(request);
    expect(result).toMatchObject({ exchangeOrderId: 'v1', status: 'open', limitPrice: '56.947' });
    expect(JSON.parse(calls.find(isPost)?.body ?? '')).toEqual({
      client_order_id: request.clientOrderId,
      symbol: 'SOL-USD',
      side: 'buy',
      order_configuration: {
        limit: { quote_size: '100', price: '56.947', execution_instructions: ['post_only'] },
      },
    });
  });

  it.each<[string, Reply]>([
    ['a rejected state', { json: { data: { venue_order_id: 'v1', state: 'rejected' } } }],
    ['a 4xx message', { status: 400, json: { message: 'Post-only order would match' } }],
  ])('normalizes a crossing post-only order from %s', async (_name, reply) => {
    const { provider } = await setup((c) => (isPost(c) ? reply : undefined));
    expect((await provider.placeLimitOrder(request)).status).toBe('rejected');
  });

  it('still throws other refusals', async () => {
    const { provider } = await setup((c) =>
      isPost(c) ? { status: 400, json: { message: 'No such pair' } } : undefined,
    );
    await expect(provider.placeLimitOrder(request)).rejects.toMatchObject({
      status: 400,
      outcomeUnknown: false,
    });
  });

  it('signs DELETE with an empty body and treats 404/409 as already closed', async () => {
    let status = 204;
    const { provider, calls } = await setup((c) =>
      c.method === 'DELETE' ? { status } : undefined,
    );
    expect(await provider.cancelOrder('order-1')).toBe(true);
    const call = calls.find((c) => c.method === 'DELETE');
    expect(call).toMatchObject({ path: '/api/1.0/orders/order-1', body: '' });
    const message = `${call?.headers['X-Revx-Timestamp']}DELETE/api/1.0/orders/order-1`;
    const signature = Buffer.from(call?.headers['X-Revx-Signature'] ?? '', 'base64');
    expect(verify(null, Buffer.from(message), publicKey, signature)).toBe(true);

    for (status of [404, 409]) {
      expect(await provider.cancelOrder('order-1')).toBe(false);
    }
  });

  it('reads market fills from the order and nets a base fee', async () => {
    const { provider } = await setup((c) => {
      if (isPost(c)) {
        return { json: { data: { venue_order_id: 'v2', state: 'filled' } } };
      }
      return c.path.endsWith('/orders/v2')
        ? {
            json: {
              data: {
                id: 'v2',
                client_order_id: request.clientOrderId,
                symbol: 'SOL/USD',
                side: 'buy',
                type: 'market',
                quantity: '2',
                filled_quantity: '2',
                average_fill_price: '56.96',
                status: 'filled',
                total_fee: '0.0018',
                fee_currency: 'SOL',
              },
            },
          }
        : undefined;
    });
    expect(await provider.placeMarketOrder(request)).toMatchObject({
      status: 'filled',
      executedBaseAmount: '1.9982',
      averageFillPrice: '56.96',
      requestedAmount: '100.009',
      amountType: 'quote',
    });
  });

  it('recovers a lost reply from history, following pagination', async () => {
    const order = {
      id: 'v3',
      client_order_id: request.clientOrderId,
      symbol: 'SOL/USD',
      side: 'buy',
      type: 'limit',
      status: 'new',
    };
    const { provider } = await setup((c) => {
      if (isPost(c)) {
        return new Error('socket hang up');
      }
      if (c.path.endsWith('/orders/active')) {
        return { json: { data: [] } };
      }
      if (c.path.endsWith('/orders/historical')) {
        return c.query.includes('cursor=next')
          ? { json: { data: [order] } }
          : { json: { data: [], metadata: { next_cursor: 'next' } } };
      }
      return undefined;
    });
    expect(await provider.placeLimitOrder(request)).toMatchObject({ exchangeOrderId: 'v3' });
  });

  it('reports an unknown outcome when a lost order cannot be found', async () => {
    const { provider } = await setup((c) =>
      isPost(c)
        ? { status: 502 }
        : c.path.includes('/orders/')
          ? { json: { data: [] } }
          : undefined,
    );
    await expect(provider.placeLimitOrder(request)).rejects.toMatchObject({ outcomeUnknown: true });
  });

  it('refuses to trade in DRY_RUN', async () => {
    const { provider, calls } = await setup(() => undefined, true);
    await expect(provider.placeLimitOrder(request)).rejects.toMatchObject({ code: 'DRY_RUN' });
    await expect(provider.cancelOrder('x')).rejects.toMatchObject({ code: 'DRY_RUN' });
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
  });

  it('partitions misplaced BUYI entries out of asks into bids without inverting the book', async () => {
    const { provider } = await setup((c) => {
      if (c.path.endsWith('/tickers')) {
        // Missing bid/ask forces fallback to public order book rather than fabricating 0% spread.
        return { json: { data: [{ symbol: 'SOL/USD', bid: '', ask: '', last_price: '56.95' }] } };
      }
      if (c.path.endsWith('/public/order-book/SOL-USD')) {
        return {
          json: {
            data: {
              asks: [
                { p: '56.90', s: 'BUYI' },
                { p: '57.10', s: 'SELL' },
              ],
              bids: [{ p: '56.85', s: 'BUYI' }],
            },
          },
        };
      }
      return undefined;
    });

    const tick = await provider.getTicker('SOL/USD');
    expect(tick.bid).toBe('56.9');
    expect(tick.ask).toBe('57.1');
    expect(Number(tick.spreadPct)).toBeGreaterThan(0);
  });

  it('retries 429 with Retry-After, fresh timestamp, fresh Ed25519 signature, and same client_order_id', async () => {
    let posts = 0;
    let fakeNow = 1_700_000_000_000;
    const origNow = Date.now;
    Date.now = () => {
      fakeNow += 123;
      return fakeNow;
    };
    try {
      const { provider, calls, sleeps } = await setup((c) => {
        if (isPost(c)) {
          posts += 1;
          if (posts === 1) {
            return {
              status: 429,
              headers: { 'Retry-After': '1' },
              json: { message: 'rate limit' },
            };
          }
          return { json: { data: { venue_order_id: 'v429', state: 'new' } } };
        }
        return undefined;
      });
      const res = await provider.placeLimitOrder(request);
      expect(res.exchangeOrderId).toBe('v429');
      expect(sleeps).toEqual([1000]);

      const postCalls = calls.filter(isPost);
      expect(postCalls).toHaveLength(2);
      const [first, second] = postCalls;
      expect(first?.body).toBe(second?.body);
      expect(JSON.parse(first?.body ?? '').client_order_id).toBe(request.clientOrderId);
      expect(first?.headers['X-Revx-Timestamp']).not.toBe(second?.headers['X-Revx-Timestamp']);
      expect(first?.headers['X-Revx-Signature']).not.toBe(second?.headers['X-Revx-Signature']);
      for (const call of postCalls) {
        const msg = `${call.headers['X-Revx-Timestamp']}POST${call.path}${call.body}`;
        const sig = Buffer.from(call.headers['X-Revx-Signature'] ?? '', 'base64');
        expect(verify(null, Buffer.from(msg, 'utf8'), publicKey, sig)).toBe(true);
      }
    } finally {
      Date.now = origNow;
    }
  });

  it('treats HTTP 408 as unknown outcome and hydrates recovered order fees via GET /orders/{id}', async () => {
    const { provider } = await setup((c) => {
      if (isPost(c)) {
        return { status: 408, json: { message: 'Request Timeout' } };
      }
      if (c.path.endsWith('/orders/active')) {
        return { json: { data: [] } };
      }
      if (c.path.endsWith('/orders/historical')) {
        // Historical list omits total_fee and fee_currency.
        return {
          json: {
            data: [
              {
                id: 'v408',
                client_order_id: request.clientOrderId,
                symbol: 'SOL/USD',
                side: 'buy',
                type: 'limit',
                filled_quantity: '2',
                average_fill_price: '56.96',
                status: 'cancelled',
              },
            ],
          },
        };
      }
      if (c.path.endsWith('/orders/v408')) {
        return {
          json: {
            data: {
              id: 'v408',
              client_order_id: request.clientOrderId,
              symbol: 'SOL/USD',
              side: 'buy',
              type: 'limit',
              filled_quantity: '2',
              average_fill_price: '56.96',
              status: 'cancelled',
              total_fee: '0.0018',
              fee_currency: 'SOL',
            },
          },
        };
      }
      return undefined;
    });

    const recovered = await provider.placeLimitOrder(request);
    expect(recovered).toMatchObject({
      exchangeOrderId: 'v408',
      status: 'cancelled',
      executedBaseAmount: '1.9982',
      feeAmount: '0.0018',
      feeCurrency: 'SOL',
      requestedAmount: request.amount,
      amountType: 'quote',
    });
  });
});
