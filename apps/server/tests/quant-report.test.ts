import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OrderResult } from '@spotdeck/shared';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type QuantReportOptions,
  renderMarkdown,
  reportFromFile,
  sampleRegime,
} from '../src/analytics/quant-report.js';
import { type SpotDeckDb, openDb } from '../src/db/sqlite.js';

const NOW = new Date('2026-01-10T12:00:00.000Z');
const at = (minute: number) => new Date(Date.UTC(2026, 0, 10, 10, minute)).toISOString();

let dir: string;
let file: string;
let db: SpotDeckDb;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-report-'));
  file = path.join(dir, 'ledger.sqlite');
  db = openDb(file);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function report(options: Partial<QuantReportOptions> = {}) {
  return reportFromFile(file, { mode: 'all', sinceHours: 24, now: NOW, ...options });
}

function order(id: string, minute: number, patch: Partial<OrderResult>): void {
  db.saveOrder({
    exchangeOrderId: `x-${id}`,
    clientOrderId: id,
    provider: 'paper',
    pair: 'SOL/USD',
    side: 'buy',
    mode: 'dry_run',
    orderType: 'limit',
    status: 'filled',
    requestedAmount: '1',
    amountType: 'base',
    executedBaseAmount: '1',
    averageFillPrice: '100',
    feeAmount: '0',
    feeCurrency: 'USD',
    isMaker: true,
    triggerSource: 'strategy',
    createdAt: at(minute),
    updatedAt: at(minute),
    ...patch,
  });
}

function tick(pair: string, minute: number, bid: string): void {
  db.insertTick({ pair, bid, ask: bid, mid: bid, spreadPct: '0', ts: at(minute) });
}

/** A maker win of 2 USD, a stopped-out loss of 1.0891 USD, a rejection and a holding. */
function seedSample(): void {
  order('win-buy', 0, { reason: 'dip_rebound_buy' });
  order('win-sell', 10, {
    side: 'sell',
    averageFillPrice: '102',
    realizedPnlQuote: '2',
    reason: 'trailing_take_profit',
  });
  tick('SOL/USD', 1, '99.5');
  tick('SOL/USD', 5, '102.5');
  tick('SOL/USD', 9, '102');
  tick('SOL/USD', 11, '150');

  order('loss-buy', 20, { pair: 'ETH/USD', reason: 'dip_rebound_buy' });
  order('loss-sell', 40, {
    pair: 'ETH/USD',
    side: 'sell',
    orderType: 'market',
    averageFillPrice: '99',
    feeAmount: '0.0891',
    isMaker: false,
    realizedPnlQuote: '-1.0891',
    reason: 'stop_loss',
  });
  tick('ETH/USD', 25, '100.8');
  tick('ETH/USD', 39, '99');

  order('rejected', 45, {
    status: 'rejected',
    executedBaseAmount: undefined,
    averageFillPrice: undefined,
    rejectReason: 'Post-only order would cross the book',
  });

  order('open-buy', 60, { pair: 'BTC/USD', executedBaseAmount: '0.5' });
  tick('BTC/USD', 90, '101');
  db.savePosition({
    mode: 'dry_run',
    pair: 'BTC/USD',
    baseAsset: 'BTC',
    entryFillPrice: '100',
    baseAmount: '0.5',
    entryQuoteSpent: '50',
    phase: 'HOLDING',
    openedAt: at(60),
  });
}

describe('quant report', () => {
  it('computes exact P&L, expectancy and fill quality', () => {
    seedSample();
    const result = report();

    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      mode: 'dry_run',
      quote: 'USD',
      performance: {
        closedTrades: 2,
        winRatePct: '50',
        grossPnlQuote: '1',
        feesPaidQuote: '0.0891',
        // 9 bps on maker fills of 100, 102 and 100.
        makerFeesSavedQuote: '0.2718',
        netPnlQuote: '0.9109',
        profitFactor: '1.8364',
        avgWinPct: '2',
        avgLossPct: '-1.0891',
        payoffRatio: '1.8364',
        maxDrawdownQuote: '1.0891',
      },
      exitReasons: {
        trailing_take_profit: { count: 1, netPnlQuote: '2' },
        stop_loss: { count: 1, netPnlQuote: '-1.0891' },
      },
      lossMakingTakeProfits: { count: 0 },
    });
    expect(result.results[0]?.byPair['SOL/USD']).toMatchObject({
      netPnlQuote: '2',
      profitFactor: null,
      payoffRatio: null,
    });
    expect(result.fillQuality[0]).toMatchObject({
      totalOrders: 6,
      fillRatePct: '83.3333',
      limitAttempts: 5,
      postOnlyRejections: 1,
      postOnlyRejectionRatePct: '20',
      makerRatioPct: '80',
    });
    expect(result.sample[0]).toMatchObject({ closedStrategyTrades: 2, regime: 'structural_only' });
  });

  it('measures MFE, MAE and hold time only while the trade was open', () => {
    seedSample();
    const { trades, results } = report();
    expect(trades).toMatchObject([
      { pair: 'SOL/USD', holdMinutes: '10', mfePct: '2.5', maePct: '-0.5', capturedPct: '2' },
      { pair: 'ETH/USD', holdMinutes: '20', mfePct: '0.8', maePct: '-1', capturedPct: '-1' },
    ]);
    expect(results[0]?.excursions).toMatchObject({
      avgHoldMinutes: '15',
      avgMfePct: '1.65',
      avgMaePct: '-0.75',
      winnersCaptureOfMfePct: '80',
      winnersWorstMaePct: '-0.5',
      losersBestMfePct: '0.8',
    });
  });

  it('values open positions and flags drift from the ledger', () => {
    seedSample();
    expect(report().openInventory).toMatchObject([
      { pair: 'BTC/USD', ageMinutes: '60', unrealizedPnlPct: '1', flags: [] },
    ]);

    const [held] = db.listPositions('dry_run');
    if (!held) {
      throw new Error('Expected a saved position');
    }
    db.savePosition({ ...held, baseAmount: '0.4', workingClientOrderId: 'nowhere' });
    db.savePosition({ ...held, pair: 'SOL/USD' });
    const flags = Object.fromEntries(report().openInventory.map((p) => [p.pair, p.flags]));
    expect(flags).toEqual({
      'BTC/USD': ['base_size_mismatch', 'working_order_not_in_ledger'],
      'SOL/USD': ['orphaned_no_ledger_entry'],
    });
  });

  it('joins partial exits into one trade and flags a take-profit that lost money', () => {
    order('buy', 0, { executedBaseAmount: '2' });
    order('part', 5, {
      side: 'sell',
      status: 'cancelled',
      averageFillPrice: '103',
      realizedPnlQuote: '3',
      reason: 'trailing_take_profit',
    });
    order('rest', 6, {
      side: 'sell',
      averageFillPrice: '99',
      realizedPnlQuote: '-1',
      reason: 'trailing_take_profit',
    });
    const result = report();
    expect(result.trades).toMatchObject([
      { exitClientOrderIds: ['part', 'rest'], exitPrice: '101', netPnlQuote: '2', netPnlPct: '1' },
    ]);
    expect(result.results[0]?.lossMakingTakeProfits).toEqual({
      count: 1,
      clientOrderIds: ['rest'],
    });
  });

  it('never mixes quote currencies or paper with live', () => {
    const roundTrip = (id: string, patch: Partial<OrderResult>) => {
      order(`${id}-buy`, 0, patch);
      order(`${id}-sell`, 5, { side: 'sell', realizedPnlQuote: '1', ...patch });
    };
    roundTrip('usd', {});
    roundTrip('usdc', { pair: 'SOL/USDC', feeCurrency: 'USDC' });
    roundTrip('live', { mode: 'live' });

    const groups = (options?: Partial<QuantReportOptions>) =>
      report(options).results.map((g) => `${g.mode} ${g.quote} ${g.performance.netPnlQuote}`);
    expect(groups().sort()).toEqual(['dry_run USD 1', 'dry_run USDC 1', 'live USD 1']);
    expect(groups({ mode: 'paper', pair: 'SOL/USDC' })).toEqual(['dry_run USDC 1']);
    expect(groups({ mode: 'live' })).toEqual(['live USD 1']);
  });

  it('finds the entry of a trade that opened before the window', () => {
    order('old-buy', 0, {});
    order('new-sell', 90, { side: 'sell', averageFillPrice: '101', realizedPnlQuote: '1' });
    const result = report({ sinceHours: 1 });
    expect(result.trades).toMatchObject([{ entryClientOrderIds: ['old-buy'], holdMinutes: '90' }]);
    expect(result.fillQuality[0]?.totalOrders).toBe(1);
    expect(report({ sinceHours: 0.25 }).trades).toEqual([]);
  });

  it('matches manual sells first-in, first-out and nets their fees', () => {
    const manual = { triggerSource: 'manual_ui', orderType: 'market', isMaker: false } as const;
    order('m1', 0, { ...manual, feeAmount: '0.1' });
    order('m2', 1, { ...manual, averageFillPrice: '110', feeAmount: '0.2' });
    order('m-sell', 5, {
      ...manual,
      side: 'sell',
      executedBaseAmount: '1.5',
      averageFillPrice: '120',
      feeAmount: '0.3',
    });
    const result = report();
    // 180 received, minus 100 + 55 paid, minus fees of 0.1 + 0.1 + 0.3.
    expect(result.trades).toMatchObject([
      { source: 'reconstructed', exitReason: 'manual_ui', netPnlQuote: '24.5' },
    ]);
    expect(result.sample[0]?.closedStrategyTrades).toBe(0);
  });

  it('excludes legacy fills from P&L and reads tables without the newer columns', () => {
    db.close();
    fs.rmSync(file);
    const old = new Database(file);
    old.exec(`
      CREATE TABLE orders_log (
        id INTEGER PRIMARY KEY, exchange_order_id TEXT, client_order_id TEXT, provider TEXT,
        pair TEXT, side TEXT, mode TEXT, status TEXT, requested_amount TEXT, amount_type TEXT,
        executed_base_amount TEXT, average_fill_price TEXT, trigger_source TEXT, created_at TEXT
      );
      INSERT INTO orders_log VALUES (1, 'x', 'legacy', 'paper', 'SOL/USD', 'buy', 'dry_run',
        'filled', '100', 'quote', '1', '100', 'strategy', '${at(0)}');
    `);
    old.close();
    const result = report();
    expect(result.fillQuality[0]).toMatchObject({ totalOrders: 1, makerRatioPct: null });
    expect(result.results).toEqual([]);
    expect(result.dataQuality.legacyFillsExcluded).toEqual(['legacy']);

    db = openDb(':memory:');
  });

  it('groups saved risk rejections by cause', () => {
    for (const [minute, need] of [
      [0, '100.00'],
      [5, '250.50'],
    ] as const) {
      db.saveRiskRejection({
        mode: 'dry_run',
        pair: 'SOL/USD',
        side: 'buy',
        triggerSource: 'strategy',
        clientOrderId: `r-${minute}`,
        reasons: [`Insufficient USD: need ${need}, have 1.00`],
        createdAt: at(minute),
      });
    }
    expect(report().riskRejections).toEqual([
      {
        mode: 'dry_run',
        pair: 'SOL/USD',
        side: 'buy',
        reason: 'Insufficient USD: need #, have #',
        count: 2,
        lastAt: at(5),
      },
    ]);
  });

  it('returns an empty report without creating a missing database', () => {
    const missing = path.join(dir, 'missing.sqlite');
    const result = reportFromFile(missing, { mode: 'all', sinceHours: 24, now: NOW });
    expect(result).toMatchObject({ ledgerFound: false, results: [], trades: [] });
    expect(renderMarkdown(result)).toContain('No ledger database found yet.');
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('leaves the ledger file unchanged', () => {
    seedSample();
    db.close();
    const before = fs.readFileSync(file);
    expect(renderMarkdown(report())).toContain('| dry_run | All USD | 2 | 50 | 1.8364 |');
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    db = openDb(':memory:');
  });

  it('switches sample regimes at 15 and above 50 trades', () => {
    expect([14, 15, 50, 51].map(sampleRegime)).toEqual([
      'structural_only',
      'conservative_tuning',
      'conservative_tuning',
      'statistical_optimization',
    ]);
  });
});
