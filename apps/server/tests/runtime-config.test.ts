import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_DAILY_MA_TREND_PARAMS,
  DEFAULT_DAILY_TREND_BREAKOUT_PARAMS,
  DEFAULT_RUNTIME_CONFIG,
  DEFAULT_SWING_PULLBACK_PARAMS,
  dailyMaTrendParamsSchema,
  dailyTrendBreakoutParamsSchema,
  runtimeConfigBodySchema,
  strategyParamsSchema,
} from '@spotdeck/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/sqlite.js';
import { loadRuntimeConfig, mergeConfig } from '../src/engine/runtime-config.js';

const EXPECTED_DEFAULTS = {
  dryRun: true,
  strategyId: 'daily_trend_breakout',
  activePair: 'BTC/USD',
  watchPairs: ['BTC/USD', 'ETH/USD', 'SOL/USD'],
  maxOrderQuoteSize: '100',
  maxOpenPositions: 3,
  maxDailyLossQuote: '50',
  cooldownSeconds: 60,
  maxSpreadPct: '0.25',
  pollIntervalMs: 5000,
  strategyParams: {
    executionMode: 'maker_prefer',
    estimatedTakerFeeBps: '9',
    makerEntryTimeoutSec: 40,
    makerExitTimeoutSec: 25,
    breakoutDays: 20,
    atrPeriod: 14,
    atrExitMultiple: '3.0',
    hardStopPct: '0',
  },
};

describe('default config', () => {
  it('has the documented defaults and passes its own validation', () => {
    expect(DEFAULT_RUNTIME_CONFIG).toEqual(EXPECTED_DEFAULTS);
    expect(runtimeConfigBodySchema.safeParse(DEFAULT_RUNTIME_CONFIG).success).toBe(true);
  });

  it.each(['makerEntryTimeoutSec', 'makerExitTimeoutSec'])('requires %s >= 10', (key) => {
    expect(strategyParamsSchema.safeParse({ [key]: 9 }).success).toBe(false);
    expect(strategyParamsSchema.safeParse({ [key]: 10 }).success).toBe(true);
  });

  it('enforces fastPeriod < slowPeriod when daily_ma_trend mode is ema_cross', () => {
    expect(
      dailyMaTrendParamsSchema.safeParse({ mode: 'ema_cross', fastPeriod: 50, slowPeriod: 50 })
        .success,
    ).toBe(false);
    expect(
      dailyMaTrendParamsSchema.safeParse({ mode: 'price_vs_sma', fastPeriod: 50, slowPeriod: 50 })
        .success,
    ).toBe(true);
    expect(dailyTrendBreakoutParamsSchema.safeParse({ atrExitMultiple: '0' }).success).toBe(false);
  });

  it.each([
    ['0', false],
    ['0.01', true],
    ['5', true],
    ['5.01', false],
  ])('maxSpreadPct %s is valid: %s', (maxSpreadPct, valid) => {
    expect(runtimeConfigBodySchema.safeParse({ maxSpreadPct }).success).toBe(valid);
  });
});

describe('saved settings', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it('seeds a fresh database and keeps saved settings unchanged across restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotdeck-settings-'));
    dirs.push(dir);
    const file = path.join(dir, 'db.sqlite');
    const fresh = openDb(file);
    expect(fresh.getRuntimeSettings()).toEqual(EXPECTED_DEFAULTS);
    const custom = { watchPairs: ['LINK/USD'], maxSpreadPct: '0.5', cooldownSeconds: 30 };
    fresh.setRuntimeSettings(custom);
    fresh.close();

    const reopened = openDb(file);
    expect(reopened.getRuntimeSettings()).toEqual(custom);
    expect(loadRuntimeConfig(reopened.getRuntimeSettings(), true)).toMatchObject(custom);
    reopened.close();
  });

  it('adjusts values below newer limits without losing the other settings', () => {
    const loaded = loadRuntimeConfig(
      {
        watchPairs: ['ETH/USD'],
        maxSpreadPct: '8',
        maxOrderQuoteSize: '25',
        strategyParams: {
          makerEntryTimeoutSec: 5,
          makerExitTimeoutSec: 12,
          breakoutDays: 30,
        },
      },
      true,
    );
    expect(loaded).toMatchObject({
      watchPairs: ['ETH/USD'],
      maxSpreadPct: '5',
      maxOrderQuoteSize: '25',
      strategyParams: {
        makerEntryTimeoutSec: 10,
        makerExitTimeoutSec: 12,
        breakoutDays: 30,
      },
    });
  });

  it.each(['manual_only', 'threshold_dip', 'bull_momentum', 'bear_capitulation'])(
    'migrates retired saved strategyId %s to daily_trend_breakout while preserving user caps',
    (retiredId) => {
      const saved = {
        strategyId: retiredId,
        watchPairs: ['ETH/USD'],
        maxOrderQuoteSize: '25',
        strategyParams: { executionMode: 'market_only', dipPct: '3', stopLossPct: '4' },
      };
      expect(loadRuntimeConfig(saved, true)).toMatchObject({
        strategyId: 'daily_trend_breakout',
        watchPairs: ['ETH/USD'],
        maxOrderQuoteSize: '25',
        strategyParams: {
          ...DEFAULT_DAILY_TREND_BREAKOUT_PARAMS,
          executionMode: 'market_only',
        },
      });
    },
  );

  it('switches strategyParams schema cleanly across daily_trend_breakout, daily_ma_trend, and swing_pullback', () => {
    const ma = mergeConfig(DEFAULT_RUNTIME_CONFIG, {
      strategyId: 'daily_ma_trend',
      strategyParams: { fastPeriod: 10, slowPeriod: 30 },
    });
    expect(ma.strategyId).toBe('daily_ma_trend');
    expect(ma.strategyParams).toEqual({
      ...DEFAULT_DAILY_MA_TREND_PARAMS,
      fastPeriod: 10,
      slowPeriod: 30,
    });

    const swing = mergeConfig(ma, { strategyId: 'swing_pullback' });
    expect(swing.strategyId).toBe('swing_pullback');
    expect(swing.strategyParams).toEqual(DEFAULT_SWING_PULLBACK_PARAMS);

    const loadedSwing = loadRuntimeConfig(
      {
        strategyId: 'swing_pullback',
        cooldownSeconds: 90,
        strategyParams: { pullbackAtrMultiple: '2.4', maxHoldHours: 96 },
      },
      true,
    );
    expect(loadedSwing.strategyId).toBe('swing_pullback');
    expect(loadedSwing.cooldownSeconds).toBe(90);
    expect(loadedSwing.strategyParams).toMatchObject({
      pullbackAtrMultiple: '2.4',
      maxHoldHours: 96,
    });
  });
});
