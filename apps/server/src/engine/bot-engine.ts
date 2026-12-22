import { randomUUID } from 'node:crypto';
import type {
  Balance,
  BotState,
  EngineState,
  LimitOrderBody,
  LimitOrderRequest,
  MarketOrderBody,
  MarketOrderRequest,
  OrderResult,
  PairInfo,
  RuntimeConfig,
  RuntimeConfigBody,
  StrategyStatus,
  Ticker,
  TradingMode,
} from '@spotdeck/shared';
import { isTradablePair, pairToSlash, parsePair } from '@spotdeck/shared';
import type { Env } from '../config/env.js';
import { hasLiveCredentials } from '../config/env.js';
import type { IExchangeProvider } from '../core/exchange.interface.js';
import type { IStrategy } from '../core/strategy.interface.js';
import type { SpotDeckDb } from '../db/sqlite.js';
import { PaperExchangeProvider } from '../providers/paper/paper.provider.js';
import { logger } from '../utils/logger.js';
import type { EventBus } from './event-bus.js';
import { RiskManager } from './risk-manager.js';
import { configWarnings, loadRuntimeConfig, mergeConfig } from './runtime-config.js';
import { type BalanceSnapshot, WorkingOrderManager } from './working-order-manager.js';

function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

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
  /** The strategy that trades automatically whenever `strategyId` is not `manual_only`. */
  private readonly autoStrategy: IStrategy;
  /** Ticks, manual orders and cancels run one at a time through this chain. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly provider: IExchangeProvider,
    strategies: Map<string, IStrategy>,
    private readonly bus: EventBus,
    private readonly db: SpotDeckDb,
    private readonly env: Env,
  ) {
    this.mode = env.DRY_RUN ? 'dry_run' : 'live';
    this.config = loadRuntimeConfig(db.getRuntimeSettings(), env.DRY_RUN);
    this.risk = new RiskManager(this.config);
    const auto = [...strategies.values()].find((s) => s.id !== 'manual_only');
    if (!auto) {
      throw new Error('No automatic strategy registered');
    }
    this.autoStrategy = auto;
    this.orders = new WorkingOrderManager({
      provider,
      strategy: auto,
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
    this.autoStrategy.setParams?.(this.config.strategyParams);
    const since = new Date(
      Date.now() - this.config.strategyParams.lookbackMinutes * 60_000,
    ).toISOString();
    for (const pair of this.config.watchPairs) {
      this.autoStrategy.seedHistory?.(this.db.listTicksSince(pair, since));
    }
    await this.enqueue(() => this.orders.recover());
    this.emitState();
    this.emitStrategyState();
    this.bus.log('info', 'BotEngine initialized', {
      provider: this.provider.id,
      dryRun: this.config.dryRun,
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
      pairs: this.autoStrategy.getPairStates(),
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
      this.config = mergeConfig(this.config, patch);
      this.risk.updateConfig(this.config);
      this.autoStrategy.setParams?.(this.config.strategyParams);
      this.db.setRuntimeSettings(this.config);
      if (this.config.strategyId === 'manual_only') {
        await this.orders.cancelStrategyOrders();
        this.warnUnprotected();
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

  async placeManualOrder(input: MarketOrderBody & { pair: string }): Promise<OrderResult> {
    return this.placeManual(input, this.manualRequest(input));
  }

  async placeManualLimitOrder(input: LimitOrderBody & { pair: string }): Promise<OrderResult> {
    return this.placeManual(input, {
      ...this.manualRequest(input),
      limitPrice: input.limitPrice,
      postOnly: input.postOnly ?? true,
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
      await this.refreshBalances();
      this.emitStrategyState();
      return this.lastBalances;
    });
  }

  /** Internal unlocked helper so queued tasks never re-enter `this.enqueue` and deadlock. */
  private fetchTickerUnlocked(pair: string): Promise<Ticker> {
    return this.provider.getTicker(pairToSlash(pair));
  }

  private manualRequest(input: MarketOrderBody & { pair: string }): MarketOrderRequest {
    return {
      clientOrderId: randomUUID(),
      pair: parsePair(input.pair),
      side: input.side,
      amountType: input.amountType,
      amount: input.amount,
      triggerSource: 'manual_ui',
    };
  }

  private async placeManual(
    input: { confirmLiveTrading?: boolean },
    order: MarketOrderRequest | LimitOrderRequest,
  ): Promise<OrderResult> {
    this.assertLiveConfirmed(input.confirmLiveTrading);
    return this.enqueue(async () => {
      const ticker = await this.fetchTickerUnlocked(pairToSlash(order.pair));
      return this.orders.placeManual(order, ticker);
    });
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
    return this.engineState === 'running' && this.config.strategyId !== 'manual_only';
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

  /** Keeps running while stopped too, so resting manual orders are still tracked. */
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
        await this.orders.reconcileManualOrders();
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
    const universe = new Set([...managed, ...watchPairs, activePair, ...this.orders.manualPairs()]);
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
    await this.orders.reconcileManualOrders();

    // Pairs with open positions come first, so stops are not delayed by new entries.
    for (const pair of new Set([...managed, ...watchPairs])) {
      const ticker = fresh.get(pair);
      if (!ticker || !this.isAutoTrading()) {
        continue;
      }
      try {
        await this.orders.processPair(ticker, watchPairs.includes(pair), Date.now());
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error({ err, pair }, 'Pair processing failed');
        this.bus.log('error', `${pair}: ${message}`);
      }
    }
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
