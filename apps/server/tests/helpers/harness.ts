import {
  type Candle,
  type CandleTimeframe,
  DEFAULT_DAILY_TREND_BREAKOUT_PARAMS,
  type PairInfo,
  type RuntimeConfig,
  type SymbolPair,
  type Ticker,
  pairToSlash,
} from '@spotdeck/shared';
import type { IExchangeProvider } from '../../src/core/exchange.interface.js';
import { type SpotDeckDb, openDb } from '../../src/db/sqlite.js';
import { EventBus } from '../../src/engine/event-bus.js';
import { RiskManager } from '../../src/engine/risk-manager.js';
import { DEFAULT_CONFIG } from '../../src/engine/runtime-config.js';
import { WorkingOrderManager } from '../../src/engine/working-order-manager.js';
import { PaperExchangeProvider } from '../../src/providers/paper/paper.provider.js';
import { DailyTrendBreakoutStrategy } from '../../src/strategies/daily-trend-breakout.strategy.js';
import { d, dStr, midPrice, spreadPct } from '../../src/utils/decimal.js';

const DAY_MS = 86_400_000;

export function ticker(
  pair: string,
  bid: string,
  ask: string,
  ts = new Date().toISOString(),
): Ticker {
  return {
    pair,
    bid,
    ask,
    mid: dStr(midPrice(bid, ask)),
    spreadPct: dStr(spreadPct(bid, ask)),
    ts,
  };
}

export function config(patch: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return { ...DEFAULT_CONFIG, ...patch };
}

export function pairInfo(pair: string): PairInfo {
  const [base = '', quote = ''] = pair.split('/');
  return {
    pair,
    base,
    quote,
    baseStep: '0.0000001',
    quoteStep: '0.01',
    minBaseSize: '0.00001',
    minQuoteSize: '0.01',
    priceTick: '0.01',
  };
}

const unsupported = async (): Promise<never> => {
  throw new Error('The price feed does not trade');
};

/** Price source with prices set by the test. */
export class FakeFeed implements IExchangeProvider {
  readonly id = 'fake';
  readonly prices = new Map<string, Ticker>();
  readonly candles = new Map<string, Candle[]>();

  set(pair: string, bid: string, ask: string, ts = new Date().toISOString()): Ticker {
    const t = ticker(pair, bid, ask, ts);
    this.prices.set(pair, t);
    return t;
  }

  async initialize(): Promise<void> {}

  async getSupportedPairs(): Promise<PairInfo[]> {
    return ['BTC/USD', 'BTC/USDC', 'ETH/USD', 'SOL/USD'].map(pairInfo);
  }

  async getTicker(pair: SymbolPair | string): Promise<Ticker> {
    const t = this.prices.get(pairToSlash(pair));
    if (!t) {
      throw new Error(`No price for ${pairToSlash(pair)}`);
    }
    return t;
  }

  async getPublicCandles(pair: SymbolPair): Promise<Candle[]> {
    return this.candles.get(pairToSlash(pair)) ?? [];
  }

  getBalances = unsupported;
  placeMarketOrder = unsupported;
  placeLimitOrder = unsupported;
  cancelOrder = unsupported;
  getActiveOrders = unsupported;
  getOrder = unsupported;
  findOrderByClientOrderId = unsupported;
}

export interface Rig {
  feed: FakeFeed;
  paper: PaperExchangeProvider;
  strategy: DailyTrendBreakoutStrategy;
  risk: RiskManager;
  manager: WorkingOrderManager;
  db: SpotDeckDb;
  bus: EventBus;
  clock: { now: number };
  bars: Map<string, Candle[]>;
  tick(pair: string, bid: string, ask: string, afterMs?: number): Promise<void>;
  closeCandle(
    pair: string,
    timeframe: CandleTimeframe,
    candles: readonly Candle[],
    bid: string,
    ask: string,
    afterMs?: number,
  ): Promise<void>;
  phase(pair: string): string | undefined;
  balance(currency: string): string;
}

/** Real strategy, risk, manager, paper exchange and SQLite, on fake prices. */
export async function createRig(
  cfg: RuntimeConfig = config({
    strategyId: 'daily_trend_breakout',
    strategyParams: {
      ...DEFAULT_DAILY_TREND_BREAKOUT_PARAMS,
      breakoutDays: 3,
      atrPeriod: 3,
      atrExitMultiple: '1.0',
      hardStopPct: '10',
      makerEntryTimeoutSec: 40,
      makerExitTimeoutSec: 25,
    },
  }),
  db = openDb(':memory:'),
): Promise<Rig> {
  const feed = new FakeFeed();
  const paper = new PaperExchangeProvider(feed, { store: db });
  await paper.initialize();
  const strategy = new DailyTrendBreakoutStrategy();
  if (cfg.strategyId === 'daily_trend_breakout') {
    strategy.setParams(cfg.strategyParams);
  }
  const risk = new RiskManager(cfg);
  const bus = new EventBus();
  const manager = new WorkingOrderManager({
    provider: paper,
    strategy: () => strategy,
    risk,
    bus,
    db,
    mode: 'dry_run',
    config: () => cfg,
    canTrade: () => true,
    refreshBalances: async () => ({ balances: paper.getBalancesSync(), fresh: true }),
  });
  const clock = { now: Date.now() };
  const bars = new Map<string, Candle[]>();
  return {
    feed,
    paper,
    strategy,
    risk,
    manager,
    db,
    bus,
    clock,
    bars,
    async tick(pair, bid, ask, afterMs = 5000) {
      clock.now += afterMs;
      await manager.processPair(
        feed.set(pair, bid, ask, new Date(clock.now).toISOString()),
        true,
        clock.now,
      );
    },
    async closeCandle(pair, timeframe, candles, bid, ask, afterMs = 5000) {
      clock.now += afterMs;
      const t = feed.set(pair, bid, ask, new Date(clock.now).toISOString());
      await manager.processCandleClose(pair, timeframe, candles, t, true, clock.now);
    },
    phase: (pair) => strategy.getPairStates()[pair]?.phase,
    balance: (currency) =>
      paper.getBalancesSync().find((b) => b.currency === currency)?.available ?? '0',
  };
}

/** Triggers a Donchian breakout buy signal (resting maker BUY at `breakoutClose`). */
export async function triggerBreakoutBuy(rig: Rig, pair: string, base = 1000): Promise<Candle[]> {
  const start0 = rig.clock.now - 5 * DAY_MS;
  const series: Candle[] = [
    {
      start: start0,
      open: String(base),
      high: String(base + 10),
      low: String(base - 10),
      close: String(base),
    },
    {
      start: start0 + DAY_MS,
      open: String(base),
      high: String(base + 10),
      low: String(base - 10),
      close: String(base),
    },
    {
      start: start0 + 2 * DAY_MS,
      open: String(base),
      high: String(base + 10),
      low: String(base - 10),
      close: String(base),
    },
    // Breakout close strictly above prior 3-day high (base + 10)
    {
      start: start0 + 3 * DAY_MS,
      open: String(base),
      high: String(base + 25),
      low: String(base),
      close: String(base + 20),
    },
  ];
  rig.bars.set(pair, series);
  const price = d(base + 20).toFixed(2);
  await rig.closeCandle(pair, '1d', series, price, d(price).plus('0.05').toFixed(2));
  return series;
}

/** Walks a pair through a Donchian breakout buy and fills the resulting maker entry. */
export async function enter(rig: Rig, pair: string, base = 1000): Promise<void> {
  await triggerBreakoutBuy(rig, pair, base);
  const fillPrice = d(base + 19).toFixed(2);
  await rig.tick(pair, fillPrice, d(fillPrice).plus('0.05').toFixed(2));
}

/** Pushes a rally bar followed by an ATR trailing exit bar to emit a maker SELL. */
export async function triggerTrailingExit(
  rig: Rig,
  pair: string,
  rallyClose = 1120,
  exitClose = 1050,
): Promise<void> {
  const series = [...(rig.bars.get(pair) ?? [])];
  const lastStart = series.at(-1)?.start ?? rig.clock.now - 2 * DAY_MS;
  series.push({
    start: lastStart + DAY_MS,
    open: String(rallyClose - 20),
    high: String(rallyClose + 5),
    low: String(rallyClose - 20),
    close: String(rallyClose),
  });
  await rig.closeCandle(
    pair,
    '1d',
    series,
    d(rallyClose).toFixed(2),
    d(rallyClose).plus('0.05').toFixed(2),
  );

  series.push({
    start: lastStart + 2 * DAY_MS,
    open: String(rallyClose),
    high: String(rallyClose),
    low: String(exitClose - 5),
    close: String(exitClose),
  });
  rig.bars.set(pair, series);
  await rig.closeCandle(
    pair,
    '1d',
    series,
    d(exitClose).toFixed(2),
    d(exitClose).plus('0.05').toFixed(2),
  );
}
