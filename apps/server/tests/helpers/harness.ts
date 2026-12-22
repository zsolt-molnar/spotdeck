import type { Candle, PairInfo, RuntimeConfig, SymbolPair, Ticker } from '@spotdeck/shared';
import { pairToSlash } from '@spotdeck/shared';
import type { IExchangeProvider } from '../../src/core/exchange.interface.js';
import { type SpotDeckDb, openDb } from '../../src/db/sqlite.js';
import { EventBus } from '../../src/engine/event-bus.js';
import { RiskManager } from '../../src/engine/risk-manager.js';
import { DEFAULT_CONFIG } from '../../src/engine/runtime-config.js';
import { WorkingOrderManager } from '../../src/engine/working-order-manager.js';
import { PaperExchangeProvider } from '../../src/providers/paper/paper.provider.js';
import { ThresholdDipStrategy } from '../../src/strategies/threshold-dip.strategy.js';
import { d, dStr, midPrice, spreadPct } from '../../src/utils/decimal.js';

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
  strategy: ThresholdDipStrategy;
  risk: RiskManager;
  manager: WorkingOrderManager;
  db: SpotDeckDb;
  bus: EventBus;
  clock: { now: number };
  tick(pair: string, bid: string, ask: string, afterMs?: number): Promise<void>;
  phase(pair: string): string | undefined;
  balance(currency: string): string;
}

/** Real strategy, risk, manager, paper exchange and SQLite, on fake prices. */
export async function createRig(
  cfg: RuntimeConfig = config(),
  db = openDb(':memory:'),
): Promise<Rig> {
  const feed = new FakeFeed();
  const paper = new PaperExchangeProvider(feed, { store: db });
  await paper.initialize();
  const strategy = new ThresholdDipStrategy();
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
  return {
    feed,
    paper,
    strategy,
    risk,
    manager,
    db,
    bus,
    clock,
    async tick(pair, bid, ask, afterMs = 5000) {
      clock.now += afterMs;
      await manager.processPair(
        feed.set(pair, bid, ask, new Date(clock.now).toISOString()),
        true,
        clock.now,
      );
    },
    phase: (pair) => strategy.getPairStates()[pair]?.phase,
    balance: (currency) =>
      paper.getBalancesSync().find((b) => b.currency === currency)?.available ?? '0',
  };
}

/** Walks a pair through a 2.5% dip and rebound, and fills the resulting entry. */
export async function enter(rig: Rig, pair: string, peak = 1000): Promise<void> {
  const at = async (price: number) =>
    rig.tick(pair, d(price).toFixed(2), d(price).plus('0.05').toFixed(2));
  for (let i = 0; i < 3; i++) {
    await at(peak);
  }
  await at(peak * 0.975);
  await at(peak * 0.979);
  await at(peak * 0.978);
}
