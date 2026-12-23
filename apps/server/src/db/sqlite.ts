import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  Candle,
  CandleTimeframe,
  OrderResult,
  OrderSide,
  StrategyPhase,
  Ticker,
  TradingMode,
  TriggerSource,
} from '@spotdeck/shared';
import { DEFAULT_RUNTIME_CONFIG } from '@spotdeck/shared';
import Database from 'better-sqlite3';
import { getEnv } from '../config/env.js';
import { d, dStr } from '../utils/decimal.js';
import { logger } from '../utils/logger.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');
const DEFAULT_TICK_RETENTION_DAYS = 14;
const PRUNE_EVERY_N_INSERTS = 250;
const PRUNE_MIN_INTERVAL_MS = 5 * 60_000;

/** A holding, or a working entry when `baseAmount` is still unset. */
export interface PositionRecord {
  mode: TradingMode;
  pair: string;
  baseAsset: string;
  entryFillPrice?: string;
  baseAmount?: string;
  entryQuoteSpent?: string;
  trailingPeak?: string;
  stopPrice?: string;
  targetPrice?: string;
  phase: StrategyPhase;
  /** Exchange id; missing if the server died before the exchange replied. */
  workingOrderId?: string;
  workingClientOrderId?: string;
  openedAt: string;
}

export interface RiskRejectionRecord {
  mode: TradingMode;
  pair: string;
  side: OrderSide;
  triggerSource: TriggerSource;
  clientOrderId: string;
  reasons: string[];
  createdAt: string;
}

export interface SpotDeckDb {
  db: Database.Database;
  /** Inserts, or updates the row with the same `clientOrderId`. */
  saveOrder(order: OrderResult): void;
  listOrders(limit?: number): OrderResult[];
  listUnfinishedOrders(mode: TradingMode): OrderResult[];
  /** Realized P&L since `sinceIso`, keyed by quote currency. */
  realizedPnlByQuote(mode: TradingMode, sinceIso: string): Record<string, string>;
  saveRiskRejection(rejection: RiskRejectionRecord): void;
  insertTick(tick: Ticker): void;
  listTicks(pair: string, limit?: number): Ticker[];
  listTicksSince(pair: string, sinceIso: string): Ticker[];
  upsertCandles(pair: string, timeframe: CandleTimeframe, candles: readonly Candle[]): void;
  /** Returns closed candles oldest-first (up to `limit` most recent bars). */
  listCandles(pair: string, timeframe: CandleTimeframe, limit?: number): Candle[];
  newestCandleStart(pair: string, timeframe: CandleTimeframe): number | null;
  pruneOldData(
    retentionDays?: number,
    nowMs?: number,
  ): { ticksDeleted: number; rejectionsDeleted: number };
  getRuntimeSettings(): unknown;
  setRuntimeSettings(settings: object): void;
  savePosition(position: PositionRecord): void;
  deletePosition(mode: TradingMode, pair: string): void;
  listPositions(mode: TradingMode): PositionRecord[];
  getPaperState(): string | null;
  setPaperState(json: string): void;
  close(): void;
}

export type Row = Record<string, string | number | null>;

const ORDER_COLUMNS_ADDED: Record<string, string> = {
  order_type: "TEXT NOT NULL DEFAULT 'market'",
  limit_price: 'TEXT',
  fee_amount: 'TEXT',
  fee_currency: 'TEXT',
  is_maker: 'INTEGER',
  realized_pnl_quote: 'TEXT',
  reason: 'TEXT',
  reject_reason: 'TEXT',
  updated_at: 'TEXT',
};

const POSITION_COLUMNS_ADDED: Record<string, string> = {
  stop_price: 'TEXT',
  target_price: 'TEXT',
};

function migrateColumns(
  db: Database.Database,
  table: string,
  columns: Record<string, string>,
): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  for (const [name, type] of Object.entries(columns)) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
}

function text(value: string | number | null | undefined): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

export function toOrder(r: Row): OrderResult {
  return {
    exchangeOrderId: String(r.exchange_order_id),
    clientOrderId: String(r.client_order_id),
    provider: String(r.provider),
    pair: String(r.pair),
    side: r.side as OrderResult['side'],
    mode: r.mode as OrderResult['mode'],
    orderType: (r.order_type ?? 'market') as OrderResult['orderType'],
    status: r.status as OrderResult['status'],
    requestedAmount: String(r.requested_amount),
    amountType: r.amount_type as OrderResult['amountType'],
    limitPrice: text(r.limit_price),
    executedBaseAmount: text(r.executed_base_amount),
    averageFillPrice: text(r.average_fill_price),
    feeAmount: text(r.fee_amount),
    feeCurrency: text(r.fee_currency),
    isMaker: text(r.is_maker) === undefined ? undefined : r.is_maker === 1,
    realizedPnlQuote: text(r.realized_pnl_quote),
    reason: text(r.reason) as OrderResult['reason'],
    rejectReason: text(r.reject_reason),
    triggerSource: text(r.trigger_source) as OrderResult['triggerSource'],
    createdAt: String(r.created_at),
    updatedAt: text(r.updated_at),
  };
}

export function toPosition(r: Row): PositionRecord {
  const rawPhase = String(r.phase);
  const phase: StrategyPhase =
    rawPhase === 'WORKING_BUY' ||
    rawPhase === 'WORKING_SELL' ||
    rawPhase === 'HOLDING' ||
    rawPhase === 'ARMED' ||
    rawPhase === 'WATCHING'
      ? rawPhase
      : 'HOLDING';
  return {
    mode: r.mode as TradingMode,
    pair: String(r.pair),
    baseAsset: String(r.base_asset),
    entryFillPrice: text(r.entry_fill_price),
    baseAmount: text(r.executed_base_amount),
    entryQuoteSpent: text(r.entry_quote_spent),
    trailingPeak: text(r.trailing_peak),
    stopPrice: text(r.stop_price),
    targetPrice: text(r.target_price),
    phase,
    workingOrderId: text(r.working_order_id),
    workingClientOrderId: text(r.working_client_order_id),
    openedAt: String(r.opened_at),
  };
}

function toTick(r: Row): Ticker {
  return {
    pair: String(r.pair),
    bid: String(r.bid),
    ask: String(r.ask),
    mid: String(r.mid),
    spreadPct: String(r.spread_pct),
    ts: String(r.ts),
  };
}

function toCandle(r: Row): Candle {
  return {
    start: Number(r.start),
    open: String(r.open),
    high: String(r.high),
    low: String(r.low),
    close: String(r.close),
  };
}

/**
 * Writes the defaults only when no settings row exists. A saved row is never touched here:
 * `loadRuntimeConfig` fills in missing fields and adjusts outdated values in memory.
 */
function seedRuntimeSettings(db: Database.Database): void {
  db.prepare('INSERT OR IGNORE INTO runtime_settings (id, json) VALUES (1, ?)').run(
    JSON.stringify(DEFAULT_RUNTIME_CONFIG),
  );
}

export function openDb(dbPath = getEnv().SPOTDECK_DB_PATH): SpotDeckDb {
  const inMemory = dbPath === ':memory:';
  const resolved = inMemory || path.isAbsolute(dbPath) ? dbPath : path.resolve(REPO_ROOT, dbPath);
  if (!inMemory) {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const db = new Database(resolved);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exchange_order_id TEXT NOT NULL,
      client_order_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      pair TEXT NOT NULL,
      side TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_amount TEXT NOT NULL,
      amount_type TEXT NOT NULL,
      executed_base_amount TEXT,
      average_fill_price TEXT,
      trigger_source TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runtime_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS paper_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS strategy_positions (
      mode TEXT NOT NULL,
      pair TEXT NOT NULL,
      base_asset TEXT NOT NULL,
      entry_fill_price TEXT,
      executed_base_amount TEXT,
      entry_quote_spent TEXT,
      trailing_peak TEXT,
      stop_price TEXT,
      target_price TEXT,
      phase TEXT NOT NULL,
      working_order_id TEXT,
      working_client_order_id TEXT,
      opened_at TEXT NOT NULL,
      PRIMARY KEY (mode, pair)
    );
    CREATE TABLE IF NOT EXISTS price_ticks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pair TEXT NOT NULL,
      bid TEXT NOT NULL,
      ask TEXT NOT NULL,
      mid TEXT NOT NULL,
      spread_pct TEXT NOT NULL,
      ts TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS historical_candles (
      pair TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      start INTEGER NOT NULL,
      open TEXT NOT NULL,
      high TEXT NOT NULL,
      low TEXT NOT NULL,
      close TEXT NOT NULL,
      PRIMARY KEY (pair, timeframe, start)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS risk_rejections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL,
      pair TEXT NOT NULL,
      side TEXT NOT NULL,
      trigger_source TEXT NOT NULL,
      client_order_id TEXT NOT NULL,
      reasons TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_created ON orders_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_orders_client ON orders_log(client_order_id);
    CREATE INDEX IF NOT EXISTS idx_ticks_pair_ts ON price_ticks(pair, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_rejections_created ON risk_rejections(created_at DESC);
  `);
  migrateColumns(db, 'orders_log', ORDER_COLUMNS_ADDED);
  migrateColumns(db, 'strategy_positions', POSITION_COLUMNS_ADDED);
  seedRuntimeSettings(db);
  logger.info({ path: resolved }, 'SQLite ready');

  const updateOrder = db.prepare(`
    UPDATE orders_log SET
      exchange_order_id = @exchangeOrderId, status = @status, order_type = @orderType,
      requested_amount = @requestedAmount, amount_type = @amountType,
      limit_price = @limitPrice, executed_base_amount = @executedBaseAmount,
      average_fill_price = @averageFillPrice, fee_amount = @feeAmount,
      fee_currency = @feeCurrency, is_maker = @isMaker,
      realized_pnl_quote = COALESCE(@realizedPnlQuote, realized_pnl_quote),
      reason = COALESCE(@reason, reason), reject_reason = @rejectReason, updated_at = @updatedAt
    WHERE client_order_id = @clientOrderId
  `);
  const insertOrder = db.prepare(`
    INSERT INTO orders_log (
      exchange_order_id, client_order_id, provider, pair, side, mode, order_type, status,
      requested_amount, amount_type, limit_price, executed_base_amount, average_fill_price,
      fee_amount, fee_currency, is_maker, realized_pnl_quote, reason, reject_reason,
      trigger_source, created_at, updated_at
    ) VALUES (
      @exchangeOrderId, @clientOrderId, @provider, @pair, @side, @mode, @orderType, @status,
      @requestedAmount, @amountType, @limitPrice, @executedBaseAmount, @averageFillPrice,
      @feeAmount, @feeCurrency, @isMaker, @realizedPnlQuote, @reason, @rejectReason,
      @triggerSource, @createdAt, @updatedAt
    )
  `);
  const insertTickStmt = db.prepare(`
    INSERT INTO price_ticks (pair, bid, ask, mid, spread_pct, ts)
    VALUES (@pair, @bid, @ask, @mid, @spreadPct, @ts)
  `);
  const upsertCandleStmt = db.prepare(`
    INSERT OR REPLACE INTO historical_candles (pair, timeframe, start, open, high, low, close)
    VALUES (@pair, @timeframe, @start, @open, @high, @low, @close)
  `);
  const listCandlesStmt = db.prepare(`
    SELECT start, open, high, low, close
    FROM historical_candles
    WHERE pair = ? AND timeframe = ?
    ORDER BY start DESC
    LIMIT ?
  `);
  const newestCandleStmt = db.prepare(`
    SELECT MAX(start) AS start FROM historical_candles WHERE pair = ? AND timeframe = ?
  `);
  const deleteOldTicks = db.prepare('DELETE FROM price_ticks WHERE ts < ?');
  const deleteOldRejections = db.prepare('DELETE FROM risk_rejections WHERE created_at < ?');
  let ticksSincePrune = 0;
  let lastPruneAt = Date.now();

  const pruneOldData = (retentionDays = DEFAULT_TICK_RETENTION_DAYS, nowMs = Date.now()) => {
    const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString();
    const ticksDeleted = deleteOldTicks.run(cutoff).changes;
    const rejectionsDeleted = deleteOldRejections.run(cutoff).changes;
    ticksSincePrune = 0;
    lastPruneAt = nowMs;
    return { ticksDeleted, rejectionsDeleted };
  };

  return {
    db,
    saveOrder(order) {
      const shared = {
        exchangeOrderId: order.exchangeOrderId,
        clientOrderId: order.clientOrderId,
        status: order.status,
        orderType: order.orderType,
        requestedAmount: order.requestedAmount,
        amountType: order.amountType,
        limitPrice: order.limitPrice ?? null,
        executedBaseAmount: order.executedBaseAmount ?? null,
        averageFillPrice: order.averageFillPrice ?? null,
        feeAmount: order.feeAmount ?? null,
        feeCurrency: order.feeCurrency ?? null,
        isMaker: order.isMaker === undefined ? null : Number(order.isMaker),
        realizedPnlQuote: order.realizedPnlQuote ?? null,
        reason: order.reason ?? null,
        rejectReason: order.rejectReason ?? null,
        updatedAt: order.updatedAt ?? order.createdAt,
      };
      if (updateOrder.run(shared).changes === 0) {
        insertOrder.run({
          ...shared,
          provider: order.provider,
          pair: order.pair,
          side: order.side,
          mode: order.mode,
          triggerSource: order.triggerSource ?? null,
          createdAt: order.createdAt,
        });
      }
    },
    listOrders(limit = 100) {
      return (
        db.prepare('SELECT * FROM orders_log ORDER BY id DESC LIMIT ?').all(limit) as Row[]
      ).map(toOrder);
    },
    listUnfinishedOrders(mode) {
      return (
        db
          .prepare(
            `SELECT * FROM orders_log
             WHERE mode = ? AND status IN ('open', 'pending', 'partially_filled') ORDER BY id`,
          )
          .all(mode) as Row[]
      ).map(toOrder);
    },
    realizedPnlByQuote(mode, sinceIso) {
      const rows = db
        .prepare(
          `SELECT pair, realized_pnl_quote AS pnl FROM orders_log
           WHERE mode = ? AND realized_pnl_quote IS NOT NULL
             AND COALESCE(updated_at, created_at) >= ?`,
        )
        .all(mode, sinceIso) as Array<{ pair: string; pnl: string }>;
      const totals: Record<string, string> = {};
      for (const { pair, pnl } of rows) {
        const quote = pair.split('/')[1] ?? '';
        totals[quote] = dStr(d(totals[quote] ?? '0').plus(pnl));
      }
      return totals;
    },
    saveRiskRejection(rejection) {
      db.prepare(`
        INSERT INTO risk_rejections (
          mode, pair, side, trigger_source, client_order_id, reasons, created_at
        ) VALUES (@mode, @pair, @side, @triggerSource, @clientOrderId, @reasons, @createdAt)
      `).run({ ...rejection, reasons: rejection.reasons.join('; ') });
    },
    insertTick(tick) {
      insertTickStmt.run(tick);
      ticksSincePrune += 1;
      const nowMs = Date.now();
      if (
        ticksSincePrune >= PRUNE_EVERY_N_INSERTS ||
        nowMs - lastPruneAt >= PRUNE_MIN_INTERVAL_MS
      ) {
        pruneOldData(DEFAULT_TICK_RETENTION_DAYS, nowMs);
      }
    },
    listTicks(pair, limit = 500) {
      return (
        db
          .prepare('SELECT * FROM price_ticks WHERE pair = ? ORDER BY ts DESC LIMIT ?')
          .all(pair, limit) as Row[]
      )
        .map(toTick)
        .reverse();
    },
    listTicksSince(pair, sinceIso) {
      return (
        db
          .prepare('SELECT * FROM price_ticks WHERE pair = ? AND ts >= ? ORDER BY ts')
          .all(pair, sinceIso) as Row[]
      ).map(toTick);
    },
    upsertCandles(pair, timeframe, candles) {
      if (candles.length === 0) {
        return;
      }
      db.transaction(() => {
        for (const candle of candles) {
          upsertCandleStmt.run({ pair, timeframe, ...candle });
        }
      })();
    },
    listCandles(pair, timeframe, limit = 500) {
      return (listCandlesStmt.all(pair, timeframe, limit) as Row[]).map(toCandle).reverse();
    },
    newestCandleStart(pair, timeframe) {
      const row = newestCandleStmt.get(pair, timeframe) as { start: number | null } | undefined;
      return row?.start ?? null;
    },
    pruneOldData,
    getRuntimeSettings() {
      const row = db.prepare('SELECT json FROM runtime_settings WHERE id = 1').get() as
        | { json: string }
        | undefined;
      return row ? (JSON.parse(row.json) as unknown) : null;
    },
    setRuntimeSettings(settings) {
      db.prepare(`
        INSERT INTO runtime_settings (id, json) VALUES (1, @json)
        ON CONFLICT(id) DO UPDATE SET json = excluded.json
      `).run({ json: JSON.stringify(settings) });
    },
    savePosition(p) {
      db.prepare(`
        INSERT OR REPLACE INTO strategy_positions (
          mode, pair, base_asset, entry_fill_price, executed_base_amount, entry_quote_spent,
          trailing_peak, stop_price, target_price, phase, working_order_id,
          working_client_order_id, opened_at
        ) VALUES (
          @mode, @pair, @baseAsset, @entryFillPrice, @baseAmount, @entryQuoteSpent,
          @trailingPeak, @stopPrice, @targetPrice, @phase, @workingOrderId,
          @workingClientOrderId, @openedAt
        )
      `).run({
        mode: p.mode,
        pair: p.pair,
        baseAsset: p.baseAsset,
        entryFillPrice: p.entryFillPrice ?? null,
        baseAmount: p.baseAmount ?? null,
        entryQuoteSpent: p.entryQuoteSpent ?? null,
        trailingPeak: p.trailingPeak ?? null,
        stopPrice: p.stopPrice ?? null,
        targetPrice: p.targetPrice ?? null,
        phase: p.phase,
        workingOrderId: p.workingOrderId ?? null,
        workingClientOrderId: p.workingClientOrderId ?? null,
        openedAt: p.openedAt,
      });
    },
    deletePosition(mode, pair) {
      db.prepare('DELETE FROM strategy_positions WHERE mode = ? AND pair = ?').run(mode, pair);
    },
    listPositions(mode) {
      const rows = db.prepare('SELECT * FROM strategy_positions WHERE mode = ?').all(mode) as Row[];
      return rows.map(toPosition);
    },
    getPaperState() {
      const row = db.prepare('SELECT json FROM paper_state WHERE id = 1').get() as
        | { json: string }
        | undefined;
      return row?.json ?? null;
    },
    setPaperState(json) {
      db.prepare(`
        INSERT INTO paper_state (id, json) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET json = excluded.json
      `).run(json);
    },
    close() {
      db.close();
    },
  };
}
