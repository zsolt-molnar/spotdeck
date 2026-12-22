import type { OrderResult, TradingMode } from '@spotdeck/shared';
import { Decimal, d } from '../utils/decimal.js';
import { feeInQuote } from '../utils/order-math.js';

/** Taker fee a maker fill is compared against. */
const TAKER_BASELINE_RATE = '0.0009';
const CLOSED_STATUSES: ReadonlyArray<OrderResult['status']> = ['filled', 'cancelled', 'rejected'];

/** Part of an order that belongs to one round trip. */
interface Leg {
  order: OrderResult;
  base: Decimal;
}

export interface Trade {
  mode: TradingMode;
  pair: string;
  /** `booked` uses the engine's P&L; `reconstructed` matches manual orders first-in, first-out. */
  source: 'booked' | 'reconstructed';
  reason: string;
  entries: Leg[];
  exits: Leg[];
  openedAt: string;
  closedAt: string;
  entryPrice: Decimal;
  exitPrice: Decimal;
  cost: Decimal;
  gross: Decimal;
  fees: Decimal;
  makerFeesSaved: Decimal;
  net: Decimal;
}

/** A strategy entry and the sells booked against it so far. */
export interface Lot {
  entry: OrderResult;
  exits: Leg[];
}

export interface Ledger {
  trades: Trade[];
  /** Entries the strategy still holds, keyed by `ledgerKey`. */
  openLots: Map<string, Lot>;
  /** Entries with no exit and no saved position. */
  untrackedEntries: OrderResult[];
  /** Fills from before fees and P&L were recorded. */
  legacyFills: OrderResult[];
  /** Sells that match no entry, or that have no booked P&L. */
  unmatchedExits: OrderResult[];
}

export function ledgerKey(mode: string, pair: string): string {
  return `${mode}|${pair}`;
}

export function executedBase(order: OrderResult): Decimal {
  return d(order.executedBaseAmount ?? '0');
}

/** When the order last changed; for a filled order, the fill time. */
export function settledAt(order: OrderResult): string {
  return order.updatedAt ?? order.createdAt;
}

export function lotRemaining(lot: Lot): Decimal {
  return executedBase(lot.entry).minus(sum(lot.exits.map((e) => e.base)));
}

export function sum(values: Decimal[]): Decimal {
  return values.reduce((total, v) => total.plus(v), new Decimal(0));
}

/**
 * Pairs entries with exits. Strategy exits close the strategy's own position and manual exits
 * close manual buys, so the two never share a round trip.
 *
 * `orders` must include entries older than the reporting window and be in insertion order.
 */
export function buildLedger(orders: OrderResult[], heldKeys: ReadonlySet<string>): Ledger {
  const ledger: Ledger = {
    trades: [],
    openLots: new Map(),
    untrackedEntries: [],
    legacyFills: [],
    unmatchedExits: [],
  };
  const manualBuys = new Map<string, Leg[]>();
  const fills = orders
    .filter((o) => CLOSED_STATUSES.includes(o.status) && executedBase(o).gt(0))
    .sort((a, b) => Date.parse(settledAt(a)) - Date.parse(settledAt(b)));

  for (const order of fills) {
    const key = ledgerKey(order.mode, order.pair);
    if (order.updatedAt === undefined || order.averageFillPrice === undefined) {
      ledger.legacyFills.push(order);
    } else if (order.triggerSource === 'strategy') {
      applyStrategyFill(ledger, key, order);
    } else {
      applyManualFill(ledger, manualBuys, key, order);
    }
  }

  for (const [key, lot] of ledger.openLots) {
    if (!heldKeys.has(key)) {
      retire(ledger, key, lot);
    }
  }
  ledger.trades.sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt));
  return ledger;
}

function applyStrategyFill(ledger: Ledger, key: string, order: OrderResult): void {
  const lot = ledger.openLots.get(key);
  if (order.side === 'buy') {
    // The strategy holds one position per pair, so a new entry means the old one ended.
    if (lot) {
      retire(ledger, key, lot);
    }
    ledger.openLots.set(key, { entry: order, exits: [] });
    return;
  }
  if (!lot || order.realizedPnlQuote === undefined) {
    ledger.unmatchedExits.push(order);
    return;
  }
  lot.exits.push({ order, base: executedBase(order) });
  if (lotRemaining(lot).lte(0)) {
    retire(ledger, key, lot);
  }
}

/** Ends a lot. Dust too small to sell may remain, so the sold part alone is the trade. */
function retire(ledger: Ledger, key: string, lot: Lot): void {
  ledger.openLots.delete(key);
  if (lot.exits.length === 0) {
    ledger.untrackedEntries.push(lot.entry);
    return;
  }
  const sold = sum(lot.exits.map((e) => e.base));
  const booked = sum(lot.exits.map((e) => d(e.order.realizedPnlQuote ?? '0')));
  ledger.trades.push(toTrade([{ order: lot.entry, base: sold }], lot.exits, booked));
}

function applyManualFill(
  ledger: Ledger,
  manualBuys: Map<string, Leg[]>,
  key: string,
  order: OrderResult,
): void {
  const queue = manualBuys.get(key) ?? [];
  manualBuys.set(key, queue);
  if (order.side === 'buy') {
    queue.push({ order, base: executedBase(order) });
    return;
  }
  let left = executedBase(order);
  const entries: Leg[] = [];
  while (left.gt(0) && queue[0]) {
    const head = queue[0];
    const take = Decimal.min(left, head.base);
    entries.push({ order: head.order, base: take });
    head.base = head.base.minus(take);
    left = left.minus(take);
    if (head.base.lte(0)) {
      queue.shift();
    }
  }
  if (entries.length > 0) {
    ledger.trades.push(toTrade(entries, [{ order, base: executedBase(order).minus(left) }]));
  }
  if (left.gt(0)) {
    ledger.unmatchedExits.push(order);
  }
}

function legNotional({ order, base }: Leg): Decimal {
  return base.mul(order.averageFillPrice ?? '0');
}

function legFee({ order, base }: Leg): Decimal {
  return feeInQuote(order).mul(base).div(executedBase(order));
}

function toTrade(entries: Leg[], exits: Leg[], booked?: Decimal): Trade {
  const first = (entries[0] as Leg).order;
  const last = (exits.at(-1) as Leg).order;
  const legs = [...entries, ...exits];
  const bought = sum(entries.map(legNotional));
  const received = sum(exits.map(legNotional));
  const fees = sum(legs.map(legFee));
  const net = booked ?? received.minus(bought).minus(fees);
  return {
    mode: first.mode,
    pair: first.pair,
    source: booked ? 'booked' : 'reconstructed',
    reason: last.reason ?? (last.triggerSource === 'strategy' ? 'unknown' : 'manual_ui'),
    entries,
    exits,
    openedAt: settledAt(first),
    closedAt: settledAt(last),
    entryPrice: bought.div(sum(entries.map((e) => e.base))),
    exitPrice: received.div(sum(exits.map((e) => e.base))),
    cost: bought.plus(sum(entries.map(legFee))),
    gross: net.plus(fees),
    fees,
    makerFeesSaved: sum(
      legs
        .filter((l) => l.order.isMaker === true)
        .map((l) => legNotional(l).mul(TAKER_BASELINE_RATE).minus(legFee(l))),
    ),
    net,
  };
}
