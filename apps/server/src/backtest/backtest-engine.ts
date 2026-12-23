import {
  type Candle,
  type CandleTimeframe,
  type OrderResult,
  type PairInfo,
  type RuntimeConfig,
  type StrategyPreset,
  type StrategySignal,
  type SymbolPair,
  type Ticker,
  pairToSlash,
  parsePair,
} from '@spotdeck/shared';
import { buildLedger, ledgerKey, settledAt } from '../analytics/trade-ledger.js';
import type { IExchangeProvider } from '../core/exchange.interface.js';
import { openDb } from '../db/sqlite.js';
import { EventBus } from '../engine/event-bus.js';
import { RiskManager } from '../engine/risk-manager.js';
import { DEFAULT_CONFIG, mergeConfig } from '../engine/runtime-config.js';
import { WorkingOrderManager } from '../engine/working-order-manager.js';
import { PaperExchangeProvider } from '../providers/paper/paper.provider.js';
import { createStrategyRegistry } from '../strategies/index.js';
import {
  Decimal,
  ceilToStep,
  d,
  dStr,
  floorToStep,
  midPrice,
  spreadPct,
} from '../utils/decimal.js';
import type { CurvePoint, PairReplay, ReplayTrade } from './backtest-metrics.js';
import { DAY_MS, MINUTE_MS } from './candle-cache.js';

const PRICE_TICK = '0.01';
const MAX_EXIT_CHASES = 3;

export interface ReplayOptions {
  pair: string;
  config: RuntimeConfig;
  /** Full bid-ask spread as a percentage of the mid price. */
  spreadPct: string;
  /** Primary bar interval in minutes (`1440` for `1d`, `240` for `4h`). Defaults to `1440`. */
  intervalMin?: 240 | 1440;
  /** Optional `1d` candles for multi-timeframe strategies (e.g. `swing_pullback`). */
  dailyCandles?: readonly Candle[];
  /** Bars closing before `evalFromMs` warm up indicators without placing orders. */
  evalFromMs?: number;
}

/** The runtime config the deck would produce when this preset is applied to the defaults. */
export function presetConfig(
  preset: StrategyPreset,
  pair: string,
  takerOnly = false,
): RuntimeConfig {
  return mergeConfig(DEFAULT_CONFIG, {
    strategyId: preset.strategyId,
    activePair: pair,
    watchPairs: [pair],
    maxSpreadPct: preset.maxSpreadPct,
    cooldownSeconds: preset.cooldownSeconds,
    strategyParams: {
      ...preset.strategyParams,
      ...(takerOnly ? { executionMode: 'market_only' as const } : {}),
    },
  });
}

const unsupported = async (): Promise<never> => {
  throw new Error('The replay feed does not trade');
};

/** Serves the current replay price to the paper exchange. */
class ReplayFeed implements IExchangeProvider {
  readonly id = 'replay';
  private ticker: Ticker | null = null;
  private readonly info: PairInfo;

  constructor(pair: string) {
    this.info = {
      pair,
      ...parsePair(pair),
      baseStep: '0.00000001',
      quoteStep: '0.01',
      minBaseSize: '0.00000001',
      minQuoteSize: '0.01',
      priceTick: PRICE_TICK,
    };
  }

  set(mid: Decimal, halfSpread: Decimal, now: number): void {
    const bid = dStr(floorToStep(mid.mul(d(1).minus(halfSpread)), PRICE_TICK));
    const ask = dStr(
      mid
        .mul(d(1).plus(halfSpread))
        .div(PRICE_TICK)
        .toDecimalPlaces(0, Decimal.ROUND_UP)
        .mul(PRICE_TICK),
    );
    this.ticker = {
      pair: this.info.pair,
      bid,
      ask,
      mid: dStr(midPrice(bid, ask)),
      spreadPct: dStr(spreadPct(bid, ask)),
      ts: new Date(now).toISOString(),
    };
  }

  async initialize(): Promise<void> {}

  async getSupportedPairs(): Promise<PairInfo[]> {
    return [this.info];
  }

  async getTicker(pair: SymbolPair | string): Promise<Ticker> {
    if (!this.ticker || pairToSlash(pair) !== this.info.pair) {
      throw new Error(`No replay price for ${pairToSlash(pair)}`);
    }
    return this.ticker;
  }

  getPublicCandles = unsupported;
  getBalances = unsupported;
  placeMarketOrder = unsupported;
  placeLimitOrder = unsupported;
  cancelOrder = unsupported;
  getActiveOrders = unsupported;
  getOrder = unsupported;
  findOrderByClientOrderId = unsupported;
}

/**
 * Replays closed `4h` or `1d` candles directly into `strategy.onCandleClose`, simulating
 * maker/taker execution on the **next bar's open** (strictly zero lookahead).
 * Intra-bar protective stops (`onTick`) are evaluated conservatively (`low` before `high`).
 */
export async function replayPair(
  candles: Iterable<Candle>,
  options: ReplayOptions,
): Promise<PairReplay> {
  const { pair, config } = options;
  const intervalMin = options.intervalMin ?? 1440;
  const timeframe: CandleTimeframe = intervalMin === 240 ? '4h' : '1d';
  const barMs = intervalMin * MINUTE_MS;
  const halfSpread = d(options.spreadPct).div(200);
  const takerKeeps = d(1).minus(d(config.strategyParams.estimatedTakerFeeBps).div(10_000));
  let now = 0;
  const clock = () => now;

  const strategy = createStrategyRegistry().get(config.strategyId);
  if (!strategy) {
    throw new Error(`Unknown strategy: ${config.strategyId}`);
  }
  strategy.setParams?.(config.strategyParams);

  const feed = new ReplayFeed(pair);
  const paper = new PaperExchangeProvider(feed, {
    clock,
    paperTakerFeeBps: config.strategyParams.estimatedTakerFeeBps,
  });
  const db = openDb(':memory:');
  const bus = new EventBus();
  /** Latest state of every order, in the order they were placed. */
  const orders = new Map<string, OrderResult>();
  let realized = d(0);
  bus.onEvent((event) => {
    if (event.type !== 'ORDER_EVENT') {
      return;
    }
    const known = orders.get(event.payload.clientOrderId);
    realized = realized
      .plus(event.payload.realizedPnlQuote ?? '0')
      .minus(known?.realizedPnlQuote ?? '0');
    orders.set(event.payload.clientOrderId, event.payload);
  });
  const manager = new WorkingOrderManager({
    provider: paper,
    strategy: () => strategy,
    risk: new RiskManager(config),
    bus,
    db,
    mode: 'dry_run',
    config: () => config,
    canTrade: () => true,
    refreshBalances: async () => ({ balances: paper.getBalancesSync(), fresh: true }),
    clock,
  });

  const curve: CurvePoint[] = [];
  let lastMid: Decimal | null = null;
  const unrealized = (): Decimal => {
    const position = manager.openPositionsForTransfer()[0];
    if (!position || !lastMid) {
      return d(0);
    }
    const bid = lastMid.mul(d(1).minus(halfSpread));
    return bid.mul(position.baseAmount).mul(takerKeeps).minus(position.entryQuoteSpent);
  };
  const sample = (at: number) => {
    if (lastMid && (options.evalFromMs === undefined || at >= options.evalFromMs)) {
      curve.push({ at, mid: dStr(lastMid), equity: dStr(realized.plus(unrealized())) });
    }
  };

  const dailySource = options.dailyCandles ? [...options.dailyCandles] : [];
  for (let i = 1; i < dailySource.length; i++) {
    if ((dailySource[i] as Candle).start <= (dailySource[i - 1] as Candle).start) {
      throw new Error(`Daily candles for ${pair} are not sorted`);
    }
  }
  let dailyCursor = 0;
  const closedDaily: Candle[] = [];
  const closedPrimary: Candle[] = [];

  /** Settles a resting maker order inside `candle`: fills if extreme touches limit, else times out. */
  const settleWorkingOrderInBar = async (candle: Candle, placedAt: number): Promise<void> => {
    if (!manager.hasWorkingOrder(pair)) {
      return;
    }
    const openOrders = await paper.getActiveOrders(parsePair(pair));
    const resting = openOrders[0];
    if (!resting) {
      return;
    }
    const probeMid = resting.side === 'buy' ? d(candle.low) : d(candle.high);
    now = placedAt;
    lastMid = probeMid;
    feed.set(probeMid, halfSpread, now);
    await manager.processPair(await paper.getTicker(pair), true, now);
    if (!manager.hasWorkingOrder(pair)) {
      return;
    }
    if (resting.side === 'buy') {
      // Unfilled maker buy times out and cancels; never chases at market.
      now = placedAt + (config.strategyParams.makerEntryTimeoutSec + 1) * 1_000;
      lastMid = d(candle.open);
      feed.set(lastMid, halfSpread, now);
      await manager.processPair(await paper.getTicker(pair), true, now);
      return;
    }
    // Unfilled maker sell re-pegs until MAX_EXIT_CHASES, then falls back to market at bar close.
    const exitStepMs = (config.strategyParams.makerExitTimeoutSec + 1) * 1_000;
    for (let chase = 0; chase <= MAX_EXIT_CHASES && manager.hasWorkingOrder(pair); chase++) {
      now = placedAt + (chase + 1) * exitStepMs;
      lastMid = d(candle.close);
      feed.set(lastMid, halfSpread, now);
      await manager.processPair(await paper.getTicker(pair), true, now);
    }
  };

  let candleCount = 0;
  let gapCount = 0;
  let missingMinutes = 0;
  let previousStart: number | null = null;
  let pendingSignal: StrategySignal | null = null;

  try {
    await paper.initialize();
    for (const candle of candles) {
      if (previousStart !== null && candle.start <= previousStart) {
        throw new Error(`Candles for ${pair} are not sorted`);
      }
      const closeTime = candle.start + barMs;
      const inEvalWindow = options.evalFromMs === undefined || closeTime > options.evalFromMs;
      if (inEvalWindow) {
        if (previousStart !== null && candle.start > previousStart + barMs) {
          gapCount += 1;
          missingMinutes += ((candle.start - previousStart) / barMs - 1) * intervalMin;
        }
        candleCount += 1;
      }
      if (
        previousStart === null ||
        (options.evalFromMs !== undefined &&
          curve.length === 0 &&
          candle.start >= options.evalFromMs)
      ) {
        lastMid = d(candle.open);
        sample(candle.start);
      }
      previousStart = candle.start;

      // 1. Execute any signal emitted on the prior bar's close at THIS bar's open (zero lookahead).
      if (pendingSignal) {
        const sig = pendingSignal;
        pendingSignal = null;
        now = candle.start;
        lastMid = d(candle.open);
        feed.set(lastMid, halfSpread, now);
        await manager.submitStrategySignal(sig, await paper.getTicker(pair), true, now);
        await settleWorkingOrderInBar(candle, candle.start);
      }

      // 2. Intra-bar protective stops and targets (conservative order: low before high).
      if (inEvalWindow && manager.positionCount() > 0) {
        const lowTime = candle.start + Math.floor(barMs / 3);
        now = lowTime;
        lastMid = d(candle.low);
        feed.set(lastMid, halfSpread, now);
        await manager.processPair(await paper.getTicker(pair), true, now);
        await settleWorkingOrderInBar(candle, lowTime);
      }
      if (inEvalWindow && manager.positionCount() > 0) {
        const highTime = candle.start + Math.floor((barMs * 2) / 3);
        now = highTime;
        const highMid = d(candle.high);
        const target = strategy.getPairStates()[pair]?.targetExitPrice;
        // When an intra-bar take-profit target is reached, evaluate at the target trigger price
        // (not the bar's extreme wick) so maker TP orders can fill when the bar trades higher
        // and taker fills do not optimistically overshoot the target.
        const triggerBid = target ? ceilToStep(target, PRICE_TICK) : null;
        const targetMid = triggerBid
          ? triggerBid.plus(d(PRICE_TICK).div(2)).div(d(1).minus(halfSpread))
          : null;
        lastMid = targetMid && highMid.gte(targetMid) ? targetMid : highMid;
        feed.set(lastMid, halfSpread, now);
        await manager.processPair(await paper.getTicker(pair), true, now);
        await settleWorkingOrderInBar(candle, highTime);
      }
      if (inEvalWindow && manager.positionCount() > 0) {
        const preClose = closeTime - 1_000;
        now = preClose;
        lastMid = d(candle.close);
        feed.set(lastMid, halfSpread, now);
        await manager.processPair(await paper.getTicker(pair), true, now);
        await settleWorkingOrderInBar(candle, preClose);
      }

      // 3. Feed newly closed daily candles (for multi-timeframe strategies) up to `closeTime`.
      while (
        dailyCursor < dailySource.length &&
        (dailySource[dailyCursor] as Candle).start + DAY_MS <= closeTime
      ) {
        const dBar = dailySource[dailyCursor] as Candle;
        dailyCursor += 1;
        closedDaily.push(dBar);
        if (!inEvalWindow) {
          strategy.seedCandles?.(pair, '1d', closedDaily);
        } else {
          now = dBar.start + DAY_MS;
          feed.set(d(dBar.close), halfSpread, now);
          strategy.onCandleClose?.(pair, '1d', closedDaily, {
            ticker: await paper.getTicker(pair),
            config,
            now,
          });
        }
      }

      // 4. Close the current primary bar and evaluate `onCandleClose` for next-bar-open execution.
      closedPrimary.push(candle);
      now = closeTime;
      lastMid = d(candle.close);
      feed.set(lastMid, halfSpread, now);
      if (!inEvalWindow) {
        strategy.seedCandles?.(pair, timeframe, closedPrimary);
      } else {
        const ticker = await paper.getTicker(pair);
        const sig =
          strategy.onCandleClose?.(pair, timeframe, closedPrimary, { ticker, config, now }) ?? null;
        if (sig && !manager.hasWorkingOrder(pair)) {
          pendingSignal = sig;
        }
        sample(closeTime);
      }
    }

    const placed = [...orders.values()];
    const held = manager.positionCount() > 0;
    const ledger = buildLedger(placed, new Set(held ? [ledgerKey('dry_run', pair)] : []));
    const makerEntries = placed.filter((o) => o.side === 'buy' && o.orderType === 'limit');
    return {
      pair,
      candleCount,
      gapCount,
      missingMinutes,
      curve,
      trades: ledger.trades.map((t): ReplayTrade => {
        const fills = [...t.entries, ...t.exits];
        return {
          pair,
          openedAt: Date.parse(t.openedAt),
          closedAt: Date.parse(t.closedAt),
          reason: t.reason,
          gross: dStr(t.gross),
          fees: dStr(t.fees),
          net: dStr(t.net),
          fills: fills.length,
          makerFills: fills.filter((l) => l.order.isMaker === true).length,
        };
      }),
      makerEntries: makerEntries.map((o) => ({
        at: Date.parse(settledAt(o)),
        filled: o.status === 'filled',
      })),
      openPositionPnlQuote: held ? dStr(unrealized()) : null,
    };
  } finally {
    db.close();
  }
}
