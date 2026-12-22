import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_CONFIG,
  runtimeConfigBodySchema,
  strategyParamsSchema,
} from '@spotdeck/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/sqlite.js';
import { loadRuntimeConfig } from '../src/engine/runtime-config.js';

const EXPECTED_DEFAULTS = {
  dryRun: true,
  strategyId: 'threshold_dip',
  activePair: 'BTC/USD',
  watchPairs: ['BTC/USD', 'ETH/USD', 'SOL/USD'],
  maxOrderQuoteSize: '100',
  maxOpenPositions: 3,
  maxDailyLossQuote: '50',
  cooldownSeconds: 60,
  maxSpreadPct: '0.25',
  pollIntervalMs: 5000,
  preventDuplicateBaseAsset: true,
  strategyParams: {
    executionMode: 'maker_prefer',
    lookbackMinutes: 60,
    dipPct: '2.0',
    reboundConfirmPct: '0.30',
    makerEntryTimeoutSec: 40,
    takeProfitPct: '1.1',
    trailDropPct: '0.25',
    stopLossPct: '2.5',
    maxHoldMinutes: 0,
    makerExitTimeoutSec: 25,
    estimatedTakerFeeBps: '9',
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
        strategyParams: { makerEntryTimeoutSec: 5, makerExitTimeoutSec: 12, stopLossPct: '4' },
      },
      true,
    );
    expect(loaded).toMatchObject({
      watchPairs: ['ETH/USD'],
      maxSpreadPct: '5',
      maxOrderQuoteSize: '25',
      strategyParams: { makerEntryTimeoutSec: 10, makerExitTimeoutSec: 12, stopLossPct: '4' },
    });
  });

  it('drops saved pairs that are not quoted in USD and keeps the rest', () => {
    const saved = {
      activePair: 'ETH/EUR',
      watchPairs: ['LINK/USD', 'BTC/EUR'],
      cooldownSeconds: 45,
    };
    expect(loadRuntimeConfig(saved, true)).toMatchObject({
      activePair: 'BTC/USD',
      watchPairs: ['LINK/USD'],
      cooldownSeconds: 45,
    });
    expect(loadRuntimeConfig({ watchPairs: ['BTC/EUR'] }, true).watchPairs).toEqual(
      EXPECTED_DEFAULTS.watchPairs,
    );
  });
});
