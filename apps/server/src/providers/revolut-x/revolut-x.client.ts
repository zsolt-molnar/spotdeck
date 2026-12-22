import type { KeyObject } from 'node:crypto';
import { type PairInfo, pairToDash, pairToSlash } from '@spotdeck/shared';
import { ExchangeError } from '../../core/exchange.error.js';
import { d, dStr, midPrice, spreadPct } from '../../utils/decimal.js';
import { logger } from '../../utils/logger.js';
import { buildAuthHeaders } from './revolut-x.auth.js';
import type {
  RevolutXBalanceRaw,
  RevolutXOrderBody,
  RevolutXOrderBookLevel,
  RevolutXOrderBookRaw,
  RevolutXOrderPage,
  RevolutXOrderRaw,
  RevolutXPairRaw,
  RevolutXPlacementRaw,
  RevolutXTickerRaw,
} from './revolut-x.types.js';

export interface RevolutXClientOptions {
  baseUrl: string;
  apiKey: string;
  privateKey: KeyObject;
  fetchImpl?: typeof fetch;
  maxRateLimitRetries?: number;
  rateLimitBaseDelayMs?: number;
  rateLimitMaxDelayMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

function isBuySide(side: string | undefined): boolean {
  if (!side) {
    return false;
  }
  const s = side.toUpperCase();
  return s === 'BUY' || s === 'BID' || s === 'BUYI' || s.startsWith('BUY');
}

function levelPrice(level: RevolutXOrderBookLevel): string | undefined {
  const raw = level.price ?? level.p;
  return raw !== undefined ? String(raw) : undefined;
}

function levelSide(level: RevolutXOrderBookLevel): string | undefined {
  return level.side ?? level.s;
}

export function parseRetryAfterMs(
  header: string | null,
  attempt: number,
  baseMs: number,
  maxMs: number,
  now = Date.now(),
): number {
  let delayMs = baseMs * 2 ** attempt;
  if (header) {
    const trimmed = header.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      delayMs = Number(trimmed) * 1000;
    } else {
      const parsedDate = Date.parse(trimmed);
      if (Number.isFinite(parsedDate)) {
        delayMs = Math.max(0, parsedDate - now);
      }
    }
  }
  return Math.min(Math.max(0, Math.round(delayMs)), maxMs);
}

/** Partitions order-book levels cleanly, moving misplaced BUY/BUYI entries out of asks into bids. */
export function parseOrderBook(
  raw: RevolutXOrderBookRaw,
  symbol: string,
): { bid: string; ask: string; mid: string; spreadPct: string } {
  const book = raw.data ?? raw;
  const asks: RevolutXOrderBookLevel[] = [];
  const bids: RevolutXOrderBookLevel[] = [];

  for (const level of book.asks ?? []) {
    if (isBuySide(levelSide(level))) {
      bids.push(level);
    } else {
      asks.push(level);
    }
  }
  for (const level of book.bids ?? []) {
    const side = levelSide(level);
    if (side && !isBuySide(side)) {
      asks.push(level);
    } else {
      bids.push(level);
    }
  }

  const toPositivePrices = (levels: RevolutXOrderBookLevel[]) =>
    levels
      .map((l) => levelPrice(l))
      .filter((p): p is string => Boolean(p))
      .flatMap((p) => {
        try {
          const dec = d(p);
          return dec.isFinite() && dec.gt(0) ? [dec] : [];
        } catch {
          return [];
        }
      });

  const bestAsk = toPositivePrices(asks).sort((a, b) => a.comparedTo(b))[0];
  const bestBid = toPositivePrices(bids).sort((a, b) => b.comparedTo(a))[0];

  if (!bestAsk || !bestBid) {
    throw new ExchangeError(`Empty order book for ${symbol}`, { code: 'EMPTY_BOOK' });
  }
  if (bestAsk.lt(bestBid)) {
    throw new ExchangeError(`Inverted order book for ${symbol}`, { code: 'INVERTED_BOOK' });
  }

  const bid = dStr(bestBid);
  const ask = dStr(bestAsk);
  return {
    bid,
    ask,
    mid: dStr(midPrice(bid, ask)),
    spreadPct: dStr(spreadPct(bid, ask)),
  };
}

export class RevolutXClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly privateKey: KeyObject;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRateLimitRetries: number;
  private readonly rateLimitBaseDelayMs: number;
  private readonly rateLimitMaxDelayMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private tickersCache: { at: number; rows: RevolutXTickerRaw[] } | null = null;
  private static readonly TICKERS_TTL_MS = 1000;
  /** A hung request would otherwise stall the engine and its stop-loss checks. */
  private static readonly REQUEST_TIMEOUT_MS = 10_000;

  constructor(opts: RevolutXClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.privateKey = opts.privateKey;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxRateLimitRetries = opts.maxRateLimitRetries ?? 3;
    this.rateLimitBaseDelayMs = opts.rateLimitBaseDelayMs ?? 500;
    this.rateLimitMaxDelayMs = opts.rateLimitMaxDelayMs ?? 5_000;
    this.sleepImpl = opts.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async requestAuth<T>(
    method: string,
    apiPath: string,
    options?: { query?: Record<string, string>; body?: unknown },
  ): Promise<T> {
    const queryEntries = Object.entries(options?.query ?? {});
    const queryString = queryEntries
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    // Signing uses raw query without '?'; URL still needs '?'.
    // Single-pass JSON serialization ensures the signed string and wire body stay identical across retries.
    const bodyStr = options?.body === undefined ? '' : JSON.stringify(options.body);
    const url = `${this.baseUrl}${apiPath}${queryString ? `?${queryString}` : ''}`;

    for (let attempt = 0; ; attempt++) {
      // Fresh timestamp + fresh Ed25519 signature on every attempt (never replay stale auth headers).
      const timestamp = Date.now().toString();
      const headers = buildAuthHeaders({
        apiKey: this.apiKey,
        timestamp,
        method,
        path: apiPath,
        query: queryString,
        body: bodyStr,
        privateKey: this.privateKey,
      });
      const res = await this.fetchImpl(url, {
        method,
        headers,
        body: bodyStr || undefined,
        signal: AbortSignal.timeout(RevolutXClient.REQUEST_TIMEOUT_MS),
      });
      if (res.status === 429 && attempt < this.maxRateLimitRetries) {
        const delayMs = parseRetryAfterMs(
          res.headers.get('retry-after'),
          attempt,
          this.rateLimitBaseDelayMs,
          this.rateLimitMaxDelayMs,
        );
        logger.warn({ status: 429, path: apiPath, attempt, delayMs }, 'Revolut X 429; backing off');
        await this.sleepImpl(delayMs);
        continue;
      }
      if (!res.ok) {
        const text = await res.text();
        logger.error({ status: res.status, path: apiPath }, 'Revolut X auth request failed');
        throw new ExchangeError(`Revolut X ${res.status}: ${text}`, {
          code: 'REVX_HTTP',
          status: res.status,
          retryable: res.status === 429 || res.status === 408 || res.status >= 500,
        });
      }
      const text = await res.text();
      return (text ? JSON.parse(text) : undefined) as T;
    }
  }

  async requestPublic<T>(apiPath: string): Promise<T> {
    const url = `${this.baseUrl}${apiPath}`;
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(RevolutXClient.REQUEST_TIMEOUT_MS),
      });
      if (res.status === 429 && attempt < this.maxRateLimitRetries) {
        const delayMs = parseRetryAfterMs(
          res.headers.get('retry-after'),
          attempt,
          this.rateLimitBaseDelayMs,
          this.rateLimitMaxDelayMs,
        );
        logger.warn(
          { status: 429, path: apiPath, attempt, delayMs },
          'Revolut X public 429; backing off',
        );
        await this.sleepImpl(delayMs);
        continue;
      }
      if (!res.ok) {
        const text = await res.text();
        throw new ExchangeError(`Revolut X public ${res.status}: ${text}`, {
          code: 'REVX_PUBLIC',
          status: res.status,
          retryable: res.status === 429 || res.status === 408 || res.status >= 500,
        });
      }
      return (await res.json()) as T;
    }
  }

  async getPairs(): Promise<PairInfo[]> {
    const raw = await this.requestAuth<Record<string, unknown> | { data?: unknown }>(
      'GET',
      '/api/1.0/configuration/pairs',
    );
    const map =
      raw && typeof raw === 'object' && 'data' in raw && raw.data && typeof raw.data === 'object'
        ? (raw.data as Record<string, unknown>)
        : (raw as Record<string, unknown>);

    return Object.entries(map).map(([slashKey, meta]) => {
      const [base, quote] = pairToSlash(slashKey).split('/');
      const m = (meta ?? {}) as RevolutXPairRaw;
      return {
        pair: pairToSlash(slashKey),
        base: base ?? '',
        quote: quote ?? '',
        minBaseSize: m.min_order_size,
        maxBaseSize: m.max_order_size,
        minQuoteSize: m.min_order_size_quote,
        baseStep: m.base_step,
        quoteStep: m.quote_step,
      };
    });
  }

  async getBalances(): Promise<RevolutXBalanceRaw[]> {
    const raw = await this.requestAuth<RevolutXBalanceRaw[] | { data?: RevolutXBalanceRaw[] }>(
      'GET',
      '/api/1.0/balances',
    );
    if (Array.isArray(raw)) {
      return raw;
    }
    return raw.data ?? [];
  }

  async getTickers(): Promise<RevolutXTickerRaw[]> {
    const now = Date.now();
    if (this.tickersCache && now - this.tickersCache.at < RevolutXClient.TICKERS_TTL_MS) {
      return this.tickersCache.rows;
    }
    const raw = await this.requestAuth<
      RevolutXTickerRaw[] | { data?: RevolutXTickerRaw[]; tickers?: RevolutXTickerRaw[] }
    >('GET', '/api/1.0/tickers');
    const rows = Array.isArray(raw) ? raw : (raw.data ?? raw.tickers ?? []);
    this.tickersCache = { at: now, rows };
    return rows;
  }

  async getTickerFromAuth(pair: string): Promise<{
    bid: string;
    ask: string;
    mid: string;
    spreadPct: string;
  }> {
    const slash = pairToSlash(pair);
    const dash = pairToDash(pair);
    const rows = await this.getTickers();

    // Exact symbol match only (avoid BTC/EURR matching BTC/EUR via substring mistakes).
    // Prefer rows that already have bid/ask.
    const candidates = rows.filter((t) => {
      const sym = String(t.symbol);
      return sym === slash || sym === dash;
    });
    const row =
      candidates.find((t) => String(t.bid ?? '').trim() && String(t.ask ?? '').trim()) ??
      candidates[0];

    if (!row) {
      throw new ExchangeError(`Ticker not found for ${slash}`, { code: 'TICKER_MISSING' });
    }
    const bidRaw = String(row.bid ?? '').trim();
    const askRaw = String(row.ask ?? '').trim();
    const midRaw = String(row.mid ?? '').trim();

    // Never fabricate a 0% spread from last_price/mid when real bid/ask quotes are absent.
    if (!bidRaw || !askRaw) {
      throw new ExchangeError(`Empty quotes for ${slash}`, { code: 'EMPTY_QUOTES' });
    }
    const bidDec = d(bidRaw);
    const askDec = d(askRaw);
    if (!bidDec.isFinite() || !askDec.isFinite() || bidDec.lte(0) || askDec.lte(0)) {
      throw new ExchangeError(`Invalid quotes for ${slash}`, { code: 'INVALID_QUOTES' });
    }
    if (askDec.lt(bidDec)) {
      throw new ExchangeError(`Inverted quotes for ${slash}`, { code: 'INVERTED_QUOTES' });
    }

    const midDec =
      midRaw && d(midRaw).isFinite() && d(midRaw).gt(0) ? d(midRaw) : midPrice(bidDec, askDec);
    return {
      bid: dStr(bidDec),
      ask: dStr(askDec),
      mid: dStr(midDec),
      spreadPct: dStr(spreadPct(bidDec, askDec)),
    };
  }

  async getOrderBook(pair: string): Promise<{
    bid: string;
    ask: string;
    mid: string;
    spreadPct: string;
  }> {
    const symbol = pairToDash(pair);
    let raw: RevolutXOrderBookRaw;
    try {
      raw = await this.requestPublic<RevolutXOrderBookRaw>(`/api/2.0/public/order-book/${symbol}`);
    } catch {
      raw = await this.requestPublic<RevolutXOrderBookRaw>(`/api/1.0/public/order-book/${symbol}`);
    }
    return parseOrderBook(raw, symbol);
  }

  async placeOrder(body: RevolutXOrderBody): Promise<RevolutXPlacementRaw> {
    const raw = await this.requestAuth<{ data: RevolutXPlacementRaw }>('POST', '/api/1.0/orders', {
      body,
    });
    return raw.data;
  }

  /** Returns false when the order is already filled, cancelled or unknown (404/409). */
  async cancelOrder(orderId: string): Promise<boolean> {
    try {
      await this.requestAuth<void>('DELETE', `/api/1.0/orders/${encodeURIComponent(orderId)}`);
      return true;
    } catch (err) {
      if (err instanceof ExchangeError && (err.status === 404 || err.status === 409)) {
        return false;
      }
      throw err;
    }
  }

  async getOrder(orderId: string): Promise<RevolutXOrderRaw | null> {
    try {
      const raw = await this.requestAuth<{ data: RevolutXOrderRaw }>(
        'GET',
        `/api/1.0/orders/${encodeURIComponent(orderId)}`,
      );
      return raw.data;
    } catch (err) {
      if (err instanceof ExchangeError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async getActiveOrders(pair?: string): Promise<RevolutXOrderRaw[]> {
    const orders: RevolutXOrderRaw[] = [];
    for await (const page of this.orderPages('/api/1.0/orders/active', pair)) {
      orders.push(...page);
    }
    return orders;
  }

  /** The API cannot filter by client id, so scan active orders, then the last week of history. */
  async findOrderByClientOrderId(
    clientOrderId: string,
    pair?: string,
  ): Promise<RevolutXOrderRaw | null> {
    for (const path of ['/api/1.0/orders/active', '/api/1.0/orders/historical']) {
      for await (const page of this.orderPages(path, pair)) {
        const match = page.find((o) => o.client_order_id === clientOrderId);
        if (match) {
          return match;
        }
      }
    }
    return null;
  }

  private async *orderPages(path: string, pair?: string): AsyncGenerator<RevolutXOrderRaw[]> {
    let cursor: string | undefined;
    do {
      const query: Record<string, string> = {};
      if (pair) {
        query.symbols = pairToDash(pair);
      }
      if (cursor) {
        query.cursor = cursor;
      }
      const page = await this.requestAuth<RevolutXOrderPage>('GET', path, { query });
      yield page.data ?? [];
      cursor = page.metadata?.next_cursor;
    } while (cursor);
  }
}
