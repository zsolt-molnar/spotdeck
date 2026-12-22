import fs from 'node:fs';
import type { OrderResult, TradingMode } from '@spotdeck/shared';
import Database from 'better-sqlite3';
import { type Row, toOrder, toPosition } from '../db/sqlite.js';
import { Decimal, d, dStr } from '../utils/decimal.js';
import {
  type Ledger,
  type Trade,
  buildLedger,
  executedBase,
  ledgerKey,
  lotRemaining,
  settledAt,
  sum,
} from './trade-ledger.js';

const POST_ONLY_REASON = /post[\s_-]?only|cross the book/i;
const UNFINISHED: ReadonlyArray<OrderResult['status']> = ['open', 'pending', 'partially_filled'];

export type ReportMode = 'paper' | 'live' | 'all';

export interface QuantReportOptions {
  mode: ReportMode;
  sinceHours: number;
  pair?: string;
  now?: Date;
}

export type SampleRegime = 'structural_only' | 'conservative_tuning' | 'statistical_optimization';

/** Percentages are strings in percent units; `null` means there is nothing to measure. */
export interface FillQuality {
  mode: TradingMode;
  totalOrders: number;
  filledOrders: number;
  fillRatePct: string | null;
  limitAttempts: number;
  postOnlyRejections: number;
  postOnlyRejectionRatePct: string | null;
  otherRejections: number;
  /** Share of executed orders with a known role that were makers. */
  makerRatioPct: string | null;
  executedWithUnknownRole: number;
  cancelledLimitOrders: number;
  cancelRatePct: string | null;
  strategyMakerEntries: number;
  /** Maker entries cancelled with no fill: timeouts, plus any engine pause or stop. */
  unfilledEntryCancels: number;
  entryTimeoutRatePct: string | null;
}

export interface Performance {
  closedTrades: number;
  reconstructedTrades: number;
  wins: number;
  losses: number;
  winRatePct: string | null;
  grossPnlQuote: string;
  feesPaidQuote: string;
  makerFeesSavedQuote: string;
  netPnlQuote: string;
  profitFactor: string | null;
  avgWinPct: string | null;
  avgLossPct: string | null;
  payoffRatio: string | null;
  maxDrawdownQuote: string;
}

export interface ExcursionStats {
  avgHoldMinutes: string | null;
  tradesWithTicks: number;
  avgMfePct: string | null;
  avgMaePct: string | null;
  winnersAvgMfePct: string | null;
  winnersAvgCapturedPct: string | null;
  /** Captured move over MFE. A maker exit fills above the bid, so this can exceed 100. */
  winnersCaptureOfMfePct: string | null;
  winnersAvgMaePct: string | null;
  winnersWorstMaePct: string | null;
  losersAvgMfePct: string | null;
  losersBestMfePct: string | null;
}

export interface ResultGroup {
  mode: TradingMode;
  quote: string;
  performance: Performance;
  byPair: Record<string, Performance>;
  exitReasons: Record<string, { count: number; netPnlQuote: string }>;
  lossMakingTakeProfits: { count: number; clientOrderIds: string[] };
  excursions: ExcursionStats;
}

export interface TradeRow {
  mode: TradingMode;
  pair: string;
  source: Trade['source'];
  exitReason: string;
  entryClientOrderIds: string[];
  exitClientOrderIds: string[];
  openedAt: string;
  closedAt: string;
  holdMinutes: string;
  entryPrice: string;
  exitPrice: string;
  grossPnlQuote: string;
  feesQuote: string;
  netPnlQuote: string;
  netPnlPct: string;
  capturedPct: string;
  mfePct: string | null;
  maePct: string | null;
  tickCount: number;
}

export interface InventoryRow {
  mode: TradingMode;
  pair: string;
  phase: string;
  ageMinutes: string;
  baseAmount: string | null;
  ledgerBaseAmount: string | null;
  entryPrice: string | null;
  lastBid: string | null;
  lastBidAt: string | null;
  unrealizedPnlPct: string | null;
  /** P&L from partial exits of a position that is still open; not part of `performance`. */
  realizedSoFarQuote: string | null;
  flags: string[];
}

export interface QuantReport {
  generatedAt: string;
  ledgerFound: boolean;
  filters: { mode: ReportMode; sinceHours: number; since: string; pair: string | null };
  /** Only strategy trades count, because manual trades say nothing about strategy settings. */
  sample: Array<{ mode: TradingMode; closedStrategyTrades: number; regime: SampleRegime }>;
  fillQuality: FillQuality[];
  results: ResultGroup[];
  trades: TradeRow[];
  openInventory: InventoryRow[];
  riskRejections: Array<{
    mode: string;
    pair: string;
    side: string;
    reason: string;
    count: number;
    lastAt: string;
  }>;
  dataQuality: {
    legacyFillsExcluded: string[];
    unmatchedExits: string[];
    untrackedEntries: string[];
  };
}

interface MeasuredTrade extends Trade {
  holdMinutes: Decimal;
  netPct: Decimal;
  capturedPct: Decimal;
  mfe: Decimal | null;
  mae: Decimal | null;
  tickCount: number;
}

/** Reads the ledger without creating, migrating or writing anything. */
export function reportFromFile(dbPath: string, options: QuantReportOptions): QuantReport {
  if (!fs.existsSync(dbPath)) {
    return buildQuantReport(null, options);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    // One snapshot, so a running server cannot change the ledger between queries.
    return db.transaction(() => buildQuantReport(db, options))();
  } finally {
    db.close();
  }
}

export function buildQuantReport(
  db: Database.Database | null,
  options: QuantReportOptions,
): QuantReport {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - options.sinceHours * 3_600_000).toISOString();
  const selected = (row: { mode: string; pair: string }): boolean =>
    (options.mode === 'all' || row.mode === (options.mode === 'paper' ? 'dry_run' : 'live')) &&
    (options.pair === undefined || row.pair === options.pair);

  const orders = readTable(db, 'orders_log', 'ORDER BY id').map(toOrder).filter(selected);
  const positions = readTable(db, 'strategy_positions').map(toPosition).filter(selected);
  const held = new Set(positions.filter((p) => p.baseAmount).map((p) => ledgerKey(p.mode, p.pair)));
  const ledger = buildLedger(orders, held);
  const trades = ledger.trades.filter((t) => isSince(t.closedAt, since)).map((t) => measure(db, t));
  const recent = orders.filter((o) => isSince(settledAt(o), since));
  const ids = (list: OrderResult[]) =>
    list.filter((o) => isSince(settledAt(o), since)).map((o) => o.clientOrderId);

  return {
    generatedAt: now.toISOString(),
    ledgerFound: db !== null,
    filters: {
      mode: options.mode,
      sinceHours: options.sinceHours,
      since,
      pair: options.pair ?? null,
    },
    sample: (['dry_run', 'live'] as const)
      .filter((mode) => options.mode === 'all' || selected({ mode, pair: options.pair ?? '' }))
      .map((mode) => {
        const count = trades.filter((t) => t.mode === mode && t.source === 'booked').length;
        return { mode, closedStrategyTrades: count, regime: sampleRegime(count) };
      }),
    fillQuality: [...groupBy(recent, (o) => o.mode).values()].map(fillQuality),
    results: [...groupBy(trades, (t) => `${t.mode}|${quoteOf(t.pair)}`).values()].map(resultGroup),
    trades: trades.map(tradeRow),
    openInventory: positions.map((p) => inventoryRow(db, p, orders, ledger, now)),
    riskRejections: riskRejections(db, selected, since),
    dataQuality: {
      legacyFillsExcluded: ids(ledger.legacyFills),
      unmatchedExits: ids(ledger.unmatchedExits),
      untrackedEntries: ids(ledger.untrackedEntries),
    },
  };
}

export function sampleRegime(closedTrades: number): SampleRegime {
  if (closedTrades < 15) {
    return 'structural_only';
  }
  return closedTrades <= 50 ? 'conservative_tuning' : 'statistical_optimization';
}

function readTable(db: Database.Database | null, table: string, suffix = ''): Row[] {
  const found = db
    ?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return db && found ? (db.prepare(`SELECT * FROM ${table} ${suffix}`).all() as Row[]) : [];
}

function isSince(at: string, since: string): boolean {
  return Date.parse(at) >= Date.parse(since);
}

function quoteOf(pair: string): string {
  return pair.split('/')[1] ?? '';
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) {
      group.push(item);
    } else {
      groups.set(key(item), [item]);
    }
  }
  return groups;
}

function money(value: Decimal): string {
  return dStr(value.toDecimalPlaces(8));
}

function rounded(value: Decimal | null): string | null {
  return value && dStr(value.toDecimalPlaces(4));
}

function ratePct(part: number, whole: number): string | null {
  return whole === 0 ? null : rounded(d(part).div(whole).mul(100));
}

function average(values: Decimal[]): Decimal | null {
  return values.length === 0 ? null : sum(values).div(values.length);
}

function minutesBetween(from: string, to: string | Date): Decimal {
  return d(new Date(to).getTime() - Date.parse(from)).div(60_000);
}

function changePct(from: Decimal, to: Decimal): Decimal {
  return to.div(from).minus(1).mul(100);
}

function measure(db: Database.Database | null, trade: Trade): MeasuredTrade {
  const bids = readTicks(db, trade.pair, trade.openedAt, trade.closedAt);
  const moves = bids.map((bid) => changePct(trade.entryPrice, bid));
  return {
    ...trade,
    holdMinutes: minutesBetween(trade.openedAt, trade.closedAt),
    netPct: trade.net.div(trade.cost).mul(100),
    capturedPct: changePct(trade.entryPrice, trade.exitPrice),
    mfe: moves.length > 0 ? moves.reduce((a, b) => Decimal.max(a, b), d(0)) : null,
    mae: moves.length > 0 ? moves.reduce((a, b) => Decimal.min(a, b), d(0)) : null,
    tickCount: moves.length,
  };
}

function readTicks(
  db: Database.Database | null,
  pair: string,
  from: string,
  to: string,
): Decimal[] {
  if (!db || readTable(db, 'price_ticks', 'LIMIT 1').length === 0) {
    return [];
  }
  const rows = db
    .prepare('SELECT bid FROM price_ticks WHERE pair = ? AND ts >= ? AND ts <= ?')
    .all(pair, from, to) as Array<{ bid: string }>;
  return rows.map((r) => d(r.bid)).filter((bid) => bid.isFinite() && bid.gt(0));
}

function fillQuality(orders: OrderResult[]): FillQuality {
  const filled = orders.filter((o) => o.status === 'filled');
  const limits = orders.filter((o) => o.orderType === 'limit');
  const rejected = orders.filter((o) => o.status === 'rejected');
  const postOnly = rejected.filter(
    (o) => o.orderType === 'limit' && POST_ONLY_REASON.test(o.rejectReason ?? ''),
  );
  const executed = orders.filter((o) => executedBase(o).gt(0));
  const knownRole = executed.filter((o) => o.isMaker !== undefined);
  const cancelled = limits.filter((o) => o.status === 'cancelled');
  const entries = limits.filter((o) => o.side === 'buy' && o.triggerSource === 'strategy');
  const unfilled = entries.filter((o) => o.status === 'cancelled' && executedBase(o).lte(0));
  return {
    mode: (orders[0] as OrderResult).mode,
    totalOrders: orders.length,
    filledOrders: filled.length,
    fillRatePct: ratePct(filled.length, orders.length),
    limitAttempts: limits.length,
    postOnlyRejections: postOnly.length,
    postOnlyRejectionRatePct: ratePct(postOnly.length, limits.length),
    otherRejections: rejected.length - postOnly.length,
    makerRatioPct: ratePct(knownRole.filter((o) => o.isMaker).length, knownRole.length),
    executedWithUnknownRole: executed.length - knownRole.length,
    cancelledLimitOrders: cancelled.length,
    cancelRatePct: ratePct(cancelled.length, limits.length),
    strategyMakerEntries: entries.length,
    unfilledEntryCancels: unfilled.length,
    entryTimeoutRatePct: ratePct(unfilled.length, entries.length),
  };
}

function performance(trades: MeasuredTrade[]): Performance {
  const wins = trades.filter((t) => t.net.gt(0));
  const losses = trades.filter((t) => t.net.lt(0));
  const grossLosses = sum(losses.map((t) => t.net)).abs();
  const avgWin = average(wins.map((t) => t.netPct));
  const avgLoss = average(losses.map((t) => t.netPct));

  let equity = d(0);
  let peak = d(0);
  let drawdown = d(0);
  for (const trade of trades) {
    equity = equity.plus(trade.net);
    peak = Decimal.max(peak, equity);
    drawdown = Decimal.max(drawdown, peak.minus(equity));
  }
  return {
    closedTrades: trades.length,
    reconstructedTrades: trades.filter((t) => t.source === 'reconstructed').length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: ratePct(wins.length, trades.length),
    grossPnlQuote: money(sum(trades.map((t) => t.gross))),
    feesPaidQuote: money(sum(trades.map((t) => t.fees))),
    makerFeesSavedQuote: money(sum(trades.map((t) => t.makerFeesSaved))),
    netPnlQuote: money(equity),
    profitFactor: grossLosses.isZero()
      ? null
      : rounded(sum(wins.map((t) => t.net)).div(grossLosses)),
    avgWinPct: rounded(avgWin),
    avgLossPct: rounded(avgLoss),
    payoffRatio: avgWin && avgLoss ? rounded(avgWin.div(avgLoss.abs())) : null,
    maxDrawdownQuote: money(drawdown),
  };
}

function excursions(trades: MeasuredTrade[]): ExcursionStats {
  const measured = trades.filter((t) => t.mfe && t.mae);
  const wins = measured.filter((t) => t.net.gt(0));
  const losses = measured.filter((t) => t.net.lt(0));
  const mfe = (list: MeasuredTrade[]) => list.map((t) => t.mfe ?? d(0));
  const mae = (list: MeasuredTrade[]) => list.map((t) => t.mae ?? d(0));
  const winMfe = average(mfe(wins));
  const winCaptured = average(wins.map((t) => t.capturedPct));
  return {
    avgHoldMinutes: rounded(average(trades.map((t) => t.holdMinutes))),
    tradesWithTicks: measured.length,
    avgMfePct: rounded(average(mfe(measured))),
    avgMaePct: rounded(average(mae(measured))),
    winnersAvgMfePct: rounded(winMfe),
    winnersAvgCapturedPct: rounded(winCaptured),
    winnersCaptureOfMfePct:
      winCaptured && winMfe?.gt(0) ? rounded(winCaptured.div(winMfe).mul(100)) : null,
    winnersAvgMaePct: rounded(average(mae(wins))),
    winnersWorstMaePct: wins.length > 0 ? rounded(Decimal.min(...mae(wins))) : null,
    losersAvgMfePct: rounded(average(mfe(losses))),
    losersBestMfePct: losses.length > 0 ? rounded(Decimal.max(...mfe(losses))) : null,
  };
}

function resultGroup(trades: MeasuredTrade[]): ResultGroup {
  const first = trades[0] as MeasuredTrade;
  const badExits = trades
    .flatMap((t) => t.exits)
    .filter(
      ({ order }) =>
        order.reason === 'trailing_take_profit' && d(order.realizedPnlQuote ?? '0').lt(0),
    );
  return {
    mode: first.mode,
    quote: quoteOf(first.pair),
    performance: performance(trades),
    byPair: Object.fromEntries(
      [...groupBy(trades, (t) => t.pair)].map(([pair, list]) => [pair, performance(list)]),
    ),
    exitReasons: Object.fromEntries(
      [...groupBy(trades, (t) => t.reason)].map(([reason, list]) => [
        reason,
        { count: list.length, netPnlQuote: money(sum(list.map((t) => t.net))) },
      ]),
    ),
    lossMakingTakeProfits: {
      count: badExits.length,
      clientOrderIds: badExits.map(({ order }) => order.clientOrderId),
    },
    excursions: excursions(trades),
  };
}

function tradeRow(t: MeasuredTrade): TradeRow {
  return {
    mode: t.mode,
    pair: t.pair,
    source: t.source,
    exitReason: t.reason,
    entryClientOrderIds: t.entries.map((l) => l.order.clientOrderId),
    exitClientOrderIds: t.exits.map((l) => l.order.clientOrderId),
    openedAt: t.openedAt,
    closedAt: t.closedAt,
    holdMinutes: dStr(t.holdMinutes.toDecimalPlaces(4)),
    entryPrice: money(t.entryPrice),
    exitPrice: money(t.exitPrice),
    grossPnlQuote: money(t.gross),
    feesQuote: money(t.fees),
    netPnlQuote: money(t.net),
    netPnlPct: dStr(t.netPct.toDecimalPlaces(4)),
    capturedPct: dStr(t.capturedPct.toDecimalPlaces(4)),
    mfePct: rounded(t.mfe),
    maePct: rounded(t.mae),
    tickCount: t.tickCount,
  };
}

function inventoryRow(
  db: Database.Database | null,
  position: ReturnType<typeof toPosition>,
  orders: OrderResult[],
  ledger: Ledger,
  now: Date,
): InventoryRow {
  const { mode, pair, baseAmount, entryFillPrice, workingClientOrderId } = position;
  const lot = ledger.openLots.get(ledgerKey(mode, pair));
  const flags: string[] = [];
  if (baseAmount && !lot) {
    flags.push('orphaned_no_ledger_entry');
  }
  if (baseAmount && lot && !lotRemaining(lot).eq(baseAmount)) {
    flags.push('base_size_mismatch');
  }
  if (!baseAmount && !workingClientOrderId) {
    flags.push('orphaned_no_holding_or_order');
  }
  if (workingClientOrderId) {
    const working = orders.find((o) => o.clientOrderId === workingClientOrderId);
    if (!working) {
      flags.push('working_order_not_in_ledger');
    } else if (!UNFINISHED.includes(working.status)) {
      flags.push('working_order_already_closed');
    }
  }
  const tick = latestTick(db, pair);
  return {
    mode,
    pair,
    phase: position.phase,
    ageMinutes: dStr(minutesBetween(position.openedAt, now).toDecimalPlaces(4)),
    baseAmount: baseAmount ?? null,
    ledgerBaseAmount: lot ? dStr(lotRemaining(lot)) : null,
    entryPrice: entryFillPrice ?? null,
    lastBid: tick?.bid ?? null,
    lastBidAt: tick?.ts ?? null,
    unrealizedPnlPct:
      baseAmount && entryFillPrice && tick
        ? rounded(changePct(d(entryFillPrice), d(tick.bid)))
        : null,
    realizedSoFarQuote:
      lot && lot.exits.length > 0
        ? money(sum(lot.exits.map((e) => d(e.order.realizedPnlQuote ?? '0'))))
        : null,
    flags,
  };
}

function latestTick(
  db: Database.Database | null,
  pair: string,
): { bid: string; ts: string } | undefined {
  if (!db || readTable(db, 'price_ticks', 'LIMIT 1').length === 0) {
    return undefined;
  }
  return db
    .prepare('SELECT bid, ts FROM price_ticks WHERE pair = ? ORDER BY ts DESC LIMIT 1')
    .get(pair) as { bid: string; ts: string } | undefined;
}

function riskRejections(
  db: Database.Database | null,
  selected: (row: { mode: string; pair: string }) => boolean,
  since: string,
): QuantReport['riskRejections'] {
  const rows = readTable(db, 'risk_rejections', 'ORDER BY id')
    .map((r) => ({
      mode: String(r.mode),
      pair: String(r.pair),
      side: String(r.side),
      // Amounts differ every time, so they are masked to group equal causes.
      reason: String(r.reasons).replace(/\d+(\.\d+)?/g, '#'),
      at: String(r.created_at),
    }))
    .filter((r) => selected(r) && isSince(r.at, since));
  return [...groupBy(rows, (r) => [r.mode, r.pair, r.side, r.reason].join('|')).values()]
    .map((list) => {
      const { at, ...group } = list.at(-1) as (typeof rows)[number];
      return { ...group, count: list.length, lastAt: at };
    })
    .sort((a, b) => b.count - a.count);
}

function table(headers: string[], rows: Array<Array<string | number | null>>): string {
  const line = (cells: Array<string | number | null>) =>
    `| ${cells.map((c) => c ?? 'n/a').join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

export function renderMarkdown(report: QuantReport): string {
  const { filters, dataQuality } = report;
  const parts = [
    `# Quant report (${filters.mode}, last ${filters.sinceHours}h${filters.pair ? `, ${filters.pair}` : ''})`,
  ];
  if (!report.ledgerFound) {
    parts.push('No ledger database found yet.');
  }
  parts.push(
    report.sample
      .map((s) => `- ${s.mode}: ${s.closedStrategyTrades} closed strategy trades (${s.regime})`)
      .join('\n'),
  );
  if (report.results.length > 0) {
    parts.push(
      table(
        [
          'Mode',
          'Market',
          'Trades',
          'Win %',
          'Profit factor',
          'Gross',
          'Fees',
          'Fees saved',
          'Net',
          'Max DD',
        ],
        report.results.flatMap((g) => {
          const row = (label: string, p: Performance) => [
            g.mode,
            label,
            p.closedTrades,
            p.winRatePct,
            p.profitFactor,
            p.grossPnlQuote,
            p.feesPaidQuote,
            p.makerFeesSavedQuote,
            p.netPnlQuote,
            p.maxDrawdownQuote,
          ];
          return [
            row(`All ${g.quote}`, g.performance),
            ...Object.entries(g.byPair).map(([pair, p]) => row(pair, p)),
          ];
        }),
      ),
      table(
        ['Mode', 'Quote', 'Hold min', 'Avg MFE %', 'Avg MAE %', 'Win capture %', 'Exit reasons'],
        report.results.map((g) => [
          g.mode,
          g.quote,
          g.excursions.avgHoldMinutes,
          g.excursions.avgMfePct,
          g.excursions.avgMaePct,
          g.excursions.winnersCaptureOfMfePct,
          Object.entries(g.exitReasons)
            .map(([reason, r]) => `${reason}: ${r.count} (${r.netPnlQuote})`)
            .join(', '),
        ]),
      ),
    );
  }
  if (report.fillQuality.length > 0) {
    parts.push(
      table(
        [
          'Mode',
          'Orders',
          'Fill %',
          'Post-only reject %',
          'Maker %',
          'Cancel %',
          'Entry timeout %',
        ],
        report.fillQuality.map((q) => [
          q.mode,
          q.totalOrders,
          q.fillRatePct,
          q.postOnlyRejectionRatePct,
          q.makerRatioPct,
          q.cancelRatePct,
          q.entryTimeoutRatePct,
        ]),
      ),
    );
  }
  if (report.openInventory.length > 0) {
    parts.push(
      table(
        ['Mode', 'Open pair', 'Phase', 'Age min', 'Unrealized %', 'Flags'],
        report.openInventory.map((p) => [
          p.mode,
          p.pair,
          p.phase,
          p.ageMinutes,
          p.unrealizedPnlPct,
          p.flags.join(', ') || 'none',
        ]),
      ),
    );
  }
  const warnings = [
    ['legacy fills excluded from P&L', dataQuality.legacyFillsExcluded.length],
    ['sells with no matching entry or booked P&L', dataQuality.unmatchedExits.length],
    ['entries with no exit and no saved position', dataQuality.untrackedEntries.length],
    [
      'take-profit exits that lost money',
      report.results.reduce((n, g) => n + g.lossMakingTakeProfits.count, 0),
    ],
  ].filter(([, count]) => count !== 0);
  if (warnings.length > 0) {
    parts.push(warnings.map(([label, count]) => `- Warning: ${count} ${label}`).join('\n'));
  }
  return `${parts.join('\n\n')}\n`;
}
