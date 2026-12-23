import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { openDb } from '../src/db/sqlite.js';
import { BotEngine } from '../src/engine/bot-engine.js';
import { EventBus } from '../src/engine/event-bus.js';
import { PaperExchangeProvider } from '../src/providers/paper/paper.provider.js';
import { createStrategyRegistry } from '../src/strategies/index.js';
import { FakeFeed } from './helpers/harness.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

async function setupEngine(initialPosition?: {
  pair: string;
  entryFillPrice: string;
  baseAmount: string;
  entryQuoteSpent: string;
  trailingPeak?: string;
  stopPrice?: string;
  targetPrice?: string;
  openedAt?: string;
}) {
  const env = loadEnv({ DRY_RUN: true, REVX_API_KEY: '', UI_AUTH_TOKEN: '', ALLOWED_ORIGINS: '' });
  const db = openDb(':memory:');
  const feed = new FakeFeed();
  for (const pair of ['BTC/USD', 'ETH/USD', 'SOL/USD']) {
    feed.set(pair, '1000', '1000.10');
  }
  if (initialPosition) {
    db.savePosition({
      mode: 'dry_run',
      pair: initialPosition.pair,
      baseAsset: initialPosition.pair.split('/')[0] ?? 'ETH',
      entryFillPrice: initialPosition.entryFillPrice,
      baseAmount: initialPosition.baseAmount,
      entryQuoteSpent: initialPosition.entryQuoteSpent,
      trailingPeak: initialPosition.trailingPeak,
      stopPrice: initialPosition.stopPrice,
      targetPrice: initialPosition.targetPrice,
      phase: 'HOLDING',
      openedAt: initialPosition.openedAt ?? new Date().toISOString(),
    });
  }
  const bus = new EventBus();
  const paper = new PaperExchangeProvider(feed, { store: db });
  const strategies = createStrategyRegistry();
  const engine = new BotEngine(paper, strategies, bus, db, env);
  await engine.initialize();
  cleanups.push(async () => {
    await engine.shutdown();
    db.close();
  });
  return { engine, feed, db, paper, strategies };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition');
}

describe('BotEngine strategy hot-swap', () => {
  it('preserves an open position and executes target exit cleanly after hot-swapping daily_trend_breakout -> swing_pullback', async () => {
    const { engine, feed, db } = await setupEngine({
      pair: 'ETH/USD',
      entryFillPrice: '1000',
      baseAmount: '0.1',
      entryQuoteSpent: '100',
      trailingPeak: '1025',
      stopPrice: '960',
      targetPrice: '1050',
    });

    // Position is restored under daily_trend_breakout in HOLDING.
    expect(engine.getStrategyStatus().pairs['ETH/USD']).toMatchObject({
      phase: 'HOLDING',
      positionBaseSize: '0.1',
      highestClose: '1025',
    });

    // Hot-swap to swing_pullback with market_only so exit fills immediately when target hits.
    await engine.updateConfig({
      strategyId: 'swing_pullback',
      pollIntervalMs: 1000,
      strategyParams: {
        executionMode: 'market_only',
      },
    });

    // Open position and locked stop/target transferred intact to swing_pullback.
    expect(engine.getState().config.strategyId).toBe('swing_pullback');
    expect(engine.getStrategyStatus().pairs['ETH/USD']).toMatchObject({
      phase: 'HOLDING',
      positionBaseSize: '0.1',
      stopPrice: '960',
      targetExitPrice: '1050',
    });
    expect(db.listPositions('dry_run')).toHaveLength(1);

    // Price rallies past targetPrice (1050) -> swing_pullback exits via target_take_profit.
    feed.set('ETH/USD', '1055.00', '1055.10');
    await engine.start();
    await waitFor(() => db.listPositions('dry_run').length === 0);

    const [sell] = db.listOrders();
    expect(sell).toMatchObject({
      pair: 'ETH/USD',
      side: 'sell',
      amountType: 'base',
      executedBaseAmount: '0.1',
      status: 'filled',
      reason: 'target_take_profit',
    });
    expect(Number(sell?.realizedPnlQuote)).toBeGreaterThan(0);
  });

  it('enforces the swing_pullback maxHoldHours time_stop on an aged position after hot-swap', async () => {
    const oldOpenedAt = new Date(Date.now() - 80 * 3_600_000).toISOString();
    const { engine, feed, db } = await setupEngine({
      pair: 'ETH/USD',
      entryFillPrice: '1000',
      baseAmount: '0.1',
      entryQuoteSpent: '100',
      openedAt: oldOpenedAt,
    });

    await engine.updateConfig({
      strategyId: 'swing_pullback',
      pollIntervalMs: 1000,
      strategyParams: {
        maxHoldHours: 72,
      },
    });
    expect(engine.getStrategyStatus().pairs['ETH/USD']).toMatchObject({
      phase: 'HOLDING',
      positionBaseSize: '0.1',
    });

    feed.set('ETH/USD', '1001.00', '1001.10');
    await engine.start();
    await waitFor(() => db.listPositions('dry_run').length === 0);

    const [sell] = db.listOrders();
    expect(sell).toMatchObject({
      pair: 'ETH/USD',
      side: 'sell',
      orderType: 'market',
      executedBaseAmount: '0.1',
      status: 'filled',
      reason: 'time_stop',
    });
  });

  it('rejects invalid strategy params without mutating active strategy or losing open positions', async () => {
    const { engine } = await setupEngine({
      pair: 'ETH/USD',
      entryFillPrice: '1000',
      baseAmount: '0.1',
      entryQuoteSpent: '100',
    });

    await expect(
      engine.updateConfig({
        strategyId: 'daily_ma_trend',
        strategyParams: { mode: 'ema_cross', fastPeriod: 60, slowPeriod: 50 },
      }),
    ).rejects.toThrow();

    expect(engine.getState().config.strategyId).toBe('daily_trend_breakout');
    expect(engine.getStrategyStatus().pairs['ETH/USD']?.positionBaseSize).toBe('0.1');
  });
});

describe('BotEngine closePosition', () => {
  const held = {
    pair: 'ETH/USD',
    entryFillPrice: '1000',
    baseAmount: '0.1',
    entryQuoteSpent: '100',
  };

  it.each(['running', 'paused', 'stopped'] as const)(
    'sells the whole position while %s',
    async (state) => {
      const { engine, db } = await setupEngine(held);
      if (state !== 'stopped') {
        await engine.start();
      }
      if (state === 'paused') {
        await engine.pause();
      }
      const order = await engine.closePosition('ETH/USD');
      expect(order).toMatchObject({
        side: 'sell',
        status: 'filled',
        executedBaseAmount: '0.1',
        reason: 'user_close',
        triggerSource: 'strategy',
      });
      expect(engine.getState().engine).toBe(state);
      expect(engine.getState().config.watchPairs).toContain('ETH/USD');
      expect(db.listPositions('dry_run')).toEqual([]);
      expect(engine.getStrategyStatus().pairs['ETH/USD']?.positionBaseSize).toBeUndefined();
    },
  );

  it('refuses a pair the bot does not hold, even when the wallet has the coin', async () => {
    const { engine, db } = await setupEngine();
    await expect(engine.closePosition('ETH/USD')).rejects.toMatchObject({ statusCode: 404 });
    expect(db.listOrders()).toEqual([]);
  });

  it('keeps the position when a risk check blocks the sell', async () => {
    const { engine, feed, db } = await setupEngine(held);
    feed.set('ETH/USD', '1000', '1000.10', new Date(Date.now() - 120_000).toISOString());
    await expect(engine.closePosition('ETH/USD')).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining('Stale ticker'),
    });
    expect(db.listOrders()).toEqual([]);
    expect(engine.getStrategyStatus().pairs['ETH/USD']?.positionBaseSize).toBe('0.1');
  });
});
