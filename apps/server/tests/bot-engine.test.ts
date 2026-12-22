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
      phase: initialPosition.trailingPeak ? 'TRAILING_EXIT' : 'HOLDING',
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
  it('preserves an open position and executes exits cleanly after hot-swapping threshold_dip -> bull_momentum', async () => {
    const { engine, feed, db } = await setupEngine({
      pair: 'ETH/USD',
      entryFillPrice: '1000',
      baseAmount: '0.1',
      entryQuoteSpent: '100',
      trailingPeak: '1025',
    });

    // Position is restored under threshold_dip in TRAILING_EXIT.
    expect(engine.getStrategyStatus().pairs['ETH/USD']).toMatchObject({
      phase: 'TRAILING_EXIT',
      positionBaseSize: '0.1',
      trailingPeak: '1025',
    });

    // Hot-swap to bull_momentum with tighter trail and market_only so exit fills immediately.
    await engine.updateConfig({
      strategyId: 'bull_momentum',
      pollIntervalMs: 1000,
      strategyParams: {
        executionMode: 'market_only',
        takeProfitPct: '1.5',
        trailDropPct: '0.45',
        stopLossPct: '2.0',
      },
    });

    // Open position and trailingPeak transferred intact to bull_momentum; old strategy cleared.
    expect(engine.getState().config.strategyId).toBe('bull_momentum');
    expect(engine.getStrategyStatus().pairs['ETH/USD']).toMatchObject({
      phase: 'TRAILING_EXIT',
      positionBaseSize: '0.1',
      trailingPeak: '1025',
    });
    expect(db.listPositions('dry_run')).toHaveLength(1);

    // Pull back >= 0.45% from trailingPeak 1025 -> bull_momentum exits the transferred position.
    feed.set('ETH/USD', '1019.00', '1019.10');
    await engine.start();
    await waitFor(() => db.listPositions('dry_run').length === 0);

    const [sell] = db.listOrders();
    expect(sell).toMatchObject({
      pair: 'ETH/USD',
      side: 'sell',
      amountType: 'base',
      executedBaseAmount: '0.1',
      status: 'filled',
      reason: 'trailing_take_profit',
    });
    expect(Number(sell?.realizedPnlQuote)).toBeGreaterThan(0);
  });

  it('enforces the bear_capitulation time_stop on an old position after hot-swap', async () => {
    const oldOpenedAt = new Date(Date.now() - 120 * 60_000).toISOString();
    const { engine, feed, db } = await setupEngine({
      pair: 'ETH/USD',
      entryFillPrice: '1000',
      baseAmount: '0.1',
      entryQuoteSpent: '100',
      openedAt: oldOpenedAt,
    });

    // Switch to bear_capitulation with 60m mandatory time-stop -> position aged 120m exits via time_stop.
    await engine.updateConfig({
      strategyId: 'bear_capitulation',
      pollIntervalMs: 1000,
      strategyParams: {
        maxHoldMinutes: 60,
        takeProfitPct: '1.4',
        trailDropPct: '0.30',
        stopLossPct: '2.2',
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
        strategyId: 'bull_momentum',
        strategyParams: { fastEmaTicks: 40, slowEmaTicks: 20 },
      }),
    ).rejects.toThrow();

    expect(engine.getState().config.strategyId).toBe('threshold_dip');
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
