import type {
  Balance,
  BotState,
  CandleTimeframe,
  EngineState,
  OrderResult,
  PairInfo,
  RuntimeConfig,
  RuntimeConfigBody,
  StrategyName,
  StrategyStatus,
  Ticker,
  TradingMode,
} from '@spotdeck/shared';
import { isTradablePair, pairToSlash } from '@spotdeck/shared';
import type { Env } from '../config/env.js';
import { hasLiveCredentials } from '../config/env.js';
import type { IExchangeProvider } from '../core/exchange.interface.js';
import type { IStrategy } from '../core/strategy.interface.js';
import type { SpotDeckDb } from '../db/sqlite.js';
import { PaperExchangeProvider } from '../providers/paper/paper.provider.js';
import { logger } from '../utils/logger.js';
import { CandleFeedService } from './candle-feed.service.js';
import type { EventBus } from './event-bus.js';
import { RiskManager } from './risk-manager.js';
import { configWarnings, loadRuntimeConfig, mergeConfig } from './runtime-config.js';
import { type BalanceSnapshot, WorkingOrderManager } from './working-order-manager.js';

function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

const DEFAULT_TIMEFRAMES: readonly CandleTimeframe[] = ['1d'];

export class BotEngine {
  private engineState: EngineState = 'stopped';
  private config: RuntimeConfig;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly startedAt = Date.now();
  private readonly mode: TradingMode;
  private readonly lastTickers = new Map<string, Ticker>();
  private lastBalances: Balance[] = [];
  private readonly risk: RiskManager;
  private readonly orders: WorkingOrderManager;
  private readonly candleFeed: CandleFeedService;
  private readonly strategies: Map<string, IStrategy>;
  private activeStrategy: IStrategy;
  /** Ticks, position closes and cancels run one at a time through this chain. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly provider: IExchangeProvider,
    strategies: Map<string, IStrategy>,
    private readonly bus: EventBus,
    private readonly db: SpotDeckDb,
    private readonly env: Env,
    candleFeed?: CandleFeedService,
  ) {
    this.mode = env.DRY_RUN ? 'dry_run' : 'live';
    this.config = loadRuntimeConfig(db.getRuntimeSettings(), env.DRY_RUN);
    this.risk = new RiskManager(this.config);
    this.strategies = strategies;
    this.activeStrategy = this.resolveStrategy(this.config.strategyId);
    this.candleFeed = candleFeed ?? new CandleFeedService(provider, db);
    this.orders = new WorkingOrderManager({
      provider,
      strategy: () => this.activeStrategy,
      risk: this.risk,
      bus,
      db,
      mode: this.mode,
      config: () => this.config,
      canTrade: () => this.isAutoTrading(),
      refreshBalances: () => this.refreshBalances(),
    });
  }

  async initialize(): Promise<void> {
    await this.provider.initialize();
    await this.refreshBalances();
    this.activeStrategy.setParams?.(this.config.strategyParams);
    await this.enqueue(() => this.orders.recover());
    const seedPairs = new Set([...this.config.watchPairs, ...this.orders.managedPairs()]);
    await this.hydrateStrategyCandles(this.activeStrategy, seedPairs);
    this.emitState();
    this.emitStrategyState();
    this.bus.log('info', 'BotEngine initialized', {
      provider: this.provider.id,
      dryRun: this.config.dryRun,
      strategyId: this.config.strategyId,
    });
    this.scheduleTick(this.config.pollIntervalMs);
  }

  getState(): BotState {
    return {
      app: 'spotdeck',
      engine: this.engineState,
      mode: this.mode,
      provider: this.provider.id === 'paper' ? 'revolut_x' : this.provider.id,
      config: { ...this.config },
      uptimeMs: Date.now() - this.startedAt,
    };
  }

  getStrategyStatus(): StrategyStatus {
    return {
      pairs: this.activeStrategy.getPairStates(),
      realizedTodayByQuote: this.orders.realizedToday(),
    };
  }

  getTicker(): Ticker | null {
    return this.lastTickers.get(this.config.activePair) ?? null;
  }

  async fetchTicker(pair: string): Promise<Ticker> {
    if (this.provider instanceof PaperExchangeProvider) {
      return this.enqueue(() => this.fetchTickerUnlocked(pair));
    }
    return this.fetchTickerUnlocked(pair);
  }

  getBalances(): Balance[] {
    return this.lastBalances;
  }

  async getPairs(): Promise<PairInfo[]> {
    return (await this.provider.getSupportedPairs()).filter((p) => isTradablePair(p.pair));
  }

  async start(confirmLiveTrading = false): Promise<void> {
    this.assertLiveConfirmed(confirmLiveTrading);
    return this.enqueue(async () => {
      if (this.engineState === 'running') {
        return;
      }
      this.assertLiveConfirmed(confirmLiveTrading);
      this.engineState = 'running';
      this.emitState();
      this.bus.log('info', 'Engine started');
      this.scheduleTick(0);
    });
  }

  async pause(): Promise<void> {
    await this.halt('paused', 'Engine paused');
  }

  async stop(): Promise<void> {
    await this.halt('stopped', 'Engine stopped (emergency)');
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.stop();
  }

  async updateConfig(
    patch: RuntimeConfigBody,
  ): Promise<{ config: RuntimeConfig; warnings: string[] }> {
    if (patch.dryRun !== undefined && patch.dryRun !== this.env.DRY_RUN) {
      throw httpError(409, 'Paper/live mode is set by DRY_RUN in .env and needs a server restart');
    }
    return this.enqueue(async () => {
      const nextConfig = mergeConfig(this.config, patch);
      const strategyChanged = nextConfig.strategyId !== this.config.strategyId;
      const watchChanged =
        [...nextConfig.watchPairs].sort().join(',') !==
        [...this.config.watchPairs].sort().join(',');

      if (strategyChanged) {
        const nextStrategy = this.resolveStrategy(nextConfig.strategyId);
        // Settle/cancel any working orders on the outgoing strategy before transferring positions.
        await this.orders.cancelStrategyOrders();
        const openPositions = this.orders.openPositionsForTransfer();
        this.activeStrategy.reset?.();

        this.config = nextConfig;
        this.activeStrategy = nextStrategy;
        this.risk.updateConfig(this.config);
        this.activeStrategy.setParams?.(this.config.strategyParams);

        const seedPairs = new Set([...this.config.watchPairs, ...this.orders.managedPairs()]);
        await this.hydrateStrategyCandles(this.activeStrategy, seedPairs);
        for (const position of openPositions) {
          this.activeStrategy.restorePosition?.(position);
        }
        this.orders.syncPositions();
        this.db.setRuntimeSettings(this.config);
      } else {
        this.config = nextConfig;
        this.risk.updateConfig(this.config);
        this.activeStrategy.setParams?.(this.config.strategyParams);
        if (watchChanged) {
          const seedPairs = new Set([...this.config.watchPairs, ...this.orders.managedPairs()]);
          await this.hydrateStrategyCandles(this.activeStrategy, seedPairs);
        }
        this.db.setRuntimeSettings(this.config);
      }

      this.emitState();
      this.emitStrategyState();
      this.bus.log('info', 'Runtime config updated', { strategyId: this.config.strategyId });
      const warnings = configWarnings(this.config);
      for (const warning of warnings) {
        this.bus.log('warn', warning);
      }
      return { config: this.config, warnings };
    });
  }

  /** Sells a whole bot-held position at market. Works in every engine state. */
  async closePosition(pair: string, confirmLiveTrading = false): Promise<OrderResult> {
    this.assertLiveConfirmed(confirmLiveTrading);
    return this.enqueue(async () => {
      try {
        return await this.orders.closePosition(pair, () => this.fetchTickerUnlocked(pair));
      } finally {
        this.emitStrategyState();
      }
    });
  }

  async cancelOrder(exchangeOrderId: string): Promise<OrderResult | null> {
    return this.enqueue(() => this.orders.cancelById(exchangeOrderId));
  }

  async resetPaperBalances(): Promise<Balance[]> {
    const { provider } = this;
    if (!(provider instanceof PaperExchangeProvider)) {
      throw httpError(409, 'Paper wallet reset is only available in paper mode');
    }
    return this.enqueue(async () => {
      if (this.engineState === 'running') {
        throw httpError(409, 'Stop the engine before resetting the paper wallet');
      }
      provider.resetBalances();
      this.orders.reset();
      await this.hydrateStrategyCandles(this.activeStrategy, this.config.watchPairs);
      await this.refreshBalances();
      this.emitStrategyState();
      return this.lastBalances;
    });
  }

  private resolveStrategy(strategyId: StrategyName): IStrategy {
    const found = this.strategies.get(strategyId);
    if (!found) {
      throw httpError(400, `Unknown strategy: ${strategyId}`);
    }
    return found;
  }

  private strategyTimeframes(strategy: IStrategy): readonly CandleTimeframe[] {
    return strategy.requiredTimeframes ?? DEFAULT_TIMEFRAMES;
  }

  private async hydrateStrategyCandles(
    strategy: IStrategy,
    pairs: Iterable<string>,
  ): Promise<void> {
    if (!strategy.onCandleClose && !strategy.seedCandles) {
      return;
    }
    const seeded = await this.candleFeed.hydrate(pairs, this.strategyTimeframes(strategy));
    for (const { pair, timeframe, candles } of seeded) {
      if (candles.length > 0) {
        strategy.seedCandles?.(pair, timeframe, candles);
      }
    }
  }

  /** Internal unlocked helper so queued tasks never re-enter `this.enqueue` and deadlock. */
  private fetchTickerUnlocked(pair: string): Promise<Ticker> {
    return this.provider.getTicker(pairToSlash(pair));
  }

  private assertLiveConfirmed(confirmed = false): void {
    if (this.mode === 'dry_run') {
      return;
    }
    if (!confirmed) {
      throw httpError(403, 'confirmLiveTrading: true is required in live mode');
    }
    if (!hasLiveCredentials(this.env)) {
      throw httpError(409, 'Live trading needs an API key and a private key on the server');
    }
  }

  private isAutoTrading(): boolean {
    return this.engineState === 'running';
  }

  /** The state changes at once, so a tick in progress places nothing more. */
  private async halt(state: 'paused' | 'stopped', message: string): Promise<void> {
    this.engineState = state;
    this.emitState();
    this.bus.log('warn', message);
    await this.enqueue(() => this.orders.cancelStrategyOrders());
    this.warnUnprotected();
    this.emitStrategyState();
  }

  private warnUnprotected(): void {
    const count = this.orders.positionCount();
    if (count > 0) {
      this.bus.log(
        'warn',
        `${count} open position(s) have no stop-loss until auto-trading resumes`,
      );
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Keeps running while stopped too, so unconfirmed cancels and closes are still settled. */
  private scheduleTick(delayMs: number): void {
    this.clearTimer();
    if (this.closed) {
      return;
    }
    this.timer = setTimeout(() => {
      void this.enqueue(() => this.tick());
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    try {
      if (this.engineState === 'running') {
        await this.tradingTick();
      } else if (this.orders.hasUnfinishedOrders()) {
        await this.orders.cancelStrategyOrders();
        await this.orders.cancelLegacyOrders();
        this.emitStrategyState();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ err }, 'Tick failed');
      this.bus.log('error', `Tick failed: ${message}`);
    } finally {
      this.scheduleTick(this.config.pollIntervalMs);
    }
  }

  private async tradingTick(): Promise<void> {
    const { watchPairs, activePair } = this.config;
    const managed = this.orders.managedPairs();
    const universe = new Set([...managed, ...watchPairs, activePair]);
    const fresh = new Map<string, Ticker>();
    for (const pair of universe) {
      try {
        const ticker = await this.fetchTickerUnlocked(pair);
        fresh.set(pair, ticker);
        this.lastTickers.set(pair, ticker);
        this.db.insertTick(ticker);
        this.bus.emit({ type: 'TICKER_UPDATE', payload: ticker, ts: new Date().toISOString() });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn({ err, pair }, 'Ticker fetch failed');
        this.bus.log('warn', `${pair}: no fresh price, skipped this tick (${message})`);
      }
    }
    await this.refreshBalances();

    const now = Date.now();
    const activePairs = [...new Set([...managed, ...watchPairs])];

    // Emit newly closed candles (strictly once per closed bar) before live tick checks.
    if (this.activeStrategy.onCandleClose && this.isAutoTrading()) {
      const events = await this.candleFeed.pollClosedCandles(
        activePairs,
        this.strategyTimeframes(this.activeStrategy),
        now,
      );
      for (const ev of events) {
        const ticker = fresh.get(ev.pair);
        if (!ticker || !this.isAutoTrading()) {
          continue;
        }
        try {
          await this.orders.processCandleClose(
            ev.pair,
            ev.timeframe,
            ev.candles,
            ticker,
            watchPairs.includes(ev.pair),
            now,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error({ err, pair: ev.pair, timeframe: ev.timeframe }, 'Candle close failed');
          this.bus.log('error', `${ev.pair} (${ev.timeframe}): ${message}`);
        }
      }
    }

    // Pairs with open positions come first, so protective stops are not delayed by new entries.
    for (const pair of activePairs) {
      const ticker = fresh.get(pair);
      if (!ticker || !this.isAutoTrading()) {
        continue;
      }
      try {
        await this.orders.processPair(ticker, watchPairs.includes(pair), now);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error({ err, pair }, 'Pair processing failed');
        this.bus.log('error', `${pair}: ${message}`);
      }
    }
    // Last, so a slow cancel cannot delay a stop.
    await this.orders.cancelLegacyOrders();
    this.emitStrategyState();
  }

  private async refreshBalances(): Promise<BalanceSnapshot> {
    let fresh = true;
    try {
      this.lastBalances = await this.provider.getBalances();
    } catch (err) {
      fresh = false;
      logger.warn({ err }, 'Balance refresh failed; keeping last known values');
    }
    this.bus.emit({
      type: 'BALANCE_UPDATE',
      payload: this.lastBalances,
      ts: new Date().toISOString(),
    });
    return { balances: this.lastBalances, fresh };
  }

  private emitState(): void {
    this.bus.emit({
      type: 'STATE_CHANGE',
      payload: this.getState(),
      ts: new Date().toISOString(),
    });
  }

  private emitStrategyState(): void {
    this.bus.emit({
      type: 'STRATEGY_STATE',
      payload: this.getStrategyStatus(),
      ts: new Date().toISOString(),
    });
  }
}
