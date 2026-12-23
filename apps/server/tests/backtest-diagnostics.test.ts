import { describe, expect, it } from 'vitest';
import {
  type DiagnosticCode,
  diagnoseBacktestResult,
} from '../src/backtest/backtest-diagnostics.js';
import type { BacktestResult, SegmentMetrics } from '../src/backtest/backtest-metrics.js';

/** Healthy numbers that trigger no flag. */
function segment(patch: Partial<SegmentMetrics> = {}): SegmentMetrics {
  return {
    from: '2025-01-01T00:00:00.000Z',
    to: '2026-12-20T00:00:00.000Z',
    closedTrades: 40,
    wins: 24,
    losses: 16,
    winRatePct: '60',
    netPnlQuote: '30',
    netPnlPct: '10',
    grossProfitQuote: '50',
    totalFeesQuote: '5',
    profitFactor: '1.6',
    expectancyQuote: '0.75',
    maxDrawdownQuote: '12',
    maxDrawdownPct: '4',
    makerFillRatioPct: '80',
    makerEntryFillRatePct: '70',
    stopLossExitRatePct: '20',
    avgHoldMinutes: '4320',
    exitReasons: { atr_trailing_exit: 32, stop_loss: 8 },
    buyAndHoldPct: '10',
    buyAndHoldMaxDrawdownPct: '25',
    ...patch,
  };
}

function result(patch: {
  strategyId?: BacktestResult['strategyId'];
  inSample?: Partial<SegmentMetrics>;
  outOfSample?: Partial<SegmentMetrics>;
  overall?: Partial<SegmentMetrics>;
}): BacktestResult {
  return {
    strategyId: patch.strategyId ?? 'swing_pullback',
    presetId: 'deep_swing_4h',
    takerOnly: false,
    deployedCapitalQuote: '300',
    inSample: segment(patch.inSample),
    outOfSample: segment(patch.outOfSample),
    overall: segment(patch.overall),
    byPair: {},
    openPositionPnlQuote: null,
  };
}

const find = (r: BacktestResult, code: DiagnosticCode) =>
  diagnoseBacktestResult(r).find((f) => f.code === code);

describe('diagnoseBacktestResult', () => {
  it('returns no flags for a healthy result', () => {
    expect(diagnoseBacktestResult(result({}))).toEqual([]);
  });

  it('gives every flag a severity, metric, threshold and hint', () => {
    expect(find(result({ overall: { maxDrawdownPct: '28.4' } }), 'KNIFE_CATCHING')).toEqual({
      code: 'KNIFE_CATCHING',
      severity: 'HIGH',
      metric: 'overall.maxDrawdownPct=28.4',
      threshold: '> 25',
      hint: expect.stringContaining('pullbackAtrMultiple'),
    });
  });

  describe('OVERFIT_OOS', () => {
    it.each([
      ['OOS loses money', { netPnlPct: '-1' }, true],
      ['OOS breaks even', { netPnlPct: '0' }, true],
      ['OOS profit factor is below 0.9', { profitFactor: '0.89' }, true],
      ['OOS profit factor is exactly 0.9', { profitFactor: '0.9' }, false],
      ['OOS has no trades', { closedTrades: 0, netPnlPct: '0', profitFactor: null }, false],
    ])('%s', (_name, outOfSample, expected) => {
      const flag = find(result({ outOfSample }), 'OVERFIT_OOS');
      expect(flag?.severity).toBe(expected ? 'HIGH' : undefined);
    });

    it('needs an in-sample profit', () => {
      const losing = { netPnlPct: '-2' };
      const flag = find(result({ inSample: losing, outOfSample: losing }), 'OVERFIT_OOS');
      expect(flag).toBeUndefined();
    });
  });

  describe('NEGATIVE_EXPECTANCY', () => {
    it.each([
      ['overall expectancy is zero', { overall: { expectancyQuote: '0' } }, 'HIGH'],
      ['OOS expectancy is negative', { outOfSample: { expectancyQuote: '-0.1' } }, 'HIGH'],
      ['overall profit factor is low', { overall: { profitFactor: '1.149' } }, 'MEDIUM'],
      ['OOS profit factor is low', { outOfSample: { profitFactor: '1.1' } }, 'MEDIUM'],
      ['profit factor is exactly 1.15', { overall: { profitFactor: '1.15' } }, undefined],
      ['no trade lost money', { overall: { profitFactor: null } }, undefined],
    ])('%s', (_name, patch, severity) => {
      expect(find(result(patch), 'NEGATIVE_EXPECTANCY')?.severity).toBe(severity);
    });
  });

  describe('FEE_DRAG', () => {
    it.each([
      ['fees above 30% of gross profit', { totalFeesQuote: '15.01' }, true],
      ['fees at exactly 30%', { totalFeesQuote: '15' }, false],
      ['fees without gross profit', { grossProfitQuote: '0' }, true],
      ['maker share below 60%', { makerFillRatioPct: '59.9' }, true],
      ['maker share of exactly 60%', { makerFillRatioPct: '60' }, false],
      ['taker-only run', { makerFillRatioPct: null }, false],
    ])('%s', (_name, overall, expected) => {
      expect(find(result({ overall }), 'FEE_DRAG') !== undefined).toBe(expected);
    });
  });

  describe('KNIFE_CATCHING', () => {
    it.each([
      ['stop exits above 40%', { stopLossExitRatePct: '40.1' }, true],
      ['stop exits of exactly 40%', { stopLossExitRatePct: '40' }, false],
      ['drawdown above 25%', { maxDrawdownPct: '25.01' }, true],
      ['drawdown of exactly 25%', { maxDrawdownPct: '25' }, false],
    ])('%s', (_name, overall, expected) => {
      expect(find(result({ overall }), 'KNIFE_CATCHING') !== undefined).toBe(expected);
    });

    it('lists both limits when both are crossed', () => {
      const overall = { stopLossExitRatePct: '55', maxDrawdownPct: '30' };
      expect(find(result({ overall }), 'KNIFE_CATCHING')).toMatchObject({
        metric: 'overall.stopLossExitRatePct=55; overall.maxDrawdownPct=30',
        threshold: '> 40; > 25',
      });
    });
  });

  describe('LOW_SAMPLE', () => {
    it.each([
      [14, true],
      [15, false],
    ])('%i closed trades', (closedTrades, expected) => {
      const flag = find(result({ overall: { closedTrades } }), 'LOW_SAMPLE');
      expect(flag !== undefined).toBe(expected);
    });

    it('is the only flag without trades', () => {
      const none = {
        closedTrades: 0,
        netPnlPct: '0',
        grossProfitQuote: '0',
        totalFeesQuote: '0',
        profitFactor: null,
        expectancyQuote: null,
        makerFillRatioPct: null,
        stopLossExitRatePct: null,
      };
      const flags = diagnoseBacktestResult(
        result({
          strategyId: 'daily_trend_breakout',
          inSample: none,
          outOfSample: none,
          overall: none,
        }),
      );
      expect(flags.map((f) => f.code)).toEqual(['LOW_SAMPLE']);
    });
  });

  describe('UNDERPERFORMS_HOLD', () => {
    const lagging = { netPnlPct: '9', buyAndHoldPct: '20', maxDrawdownPct: '8' };
    it.each([
      ['less than half of hold, similar drawdown', { buyAndHoldMaxDrawdownPct: '10' }, true],
      ['much smaller drawdown than hold', { buyAndHoldMaxDrawdownPct: '10.1' }, false],
      ['exactly half of hold', { netPnlPct: '10', buyAndHoldMaxDrawdownPct: '10' }, false],
      ['hold lost money', { buyAndHoldPct: '-5', buyAndHoldMaxDrawdownPct: '10' }, false],
    ])('%s', (_name, patch, expected) => {
      const r = result({ strategyId: 'daily_trend_breakout', overall: { ...lagging, ...patch } });
      expect(find(r, 'UNDERPERFORMS_HOLD') !== undefined).toBe(expected);
    });

    it('applies to daily_trend_breakout and daily_ma_trend, not swing_pullback', () => {
      const overall = { ...lagging, buyAndHoldMaxDrawdownPct: '10' };
      expect(
        find(result({ strategyId: 'daily_ma_trend', overall }), 'UNDERPERFORMS_HOLD'),
      ).toBeDefined();
      expect(
        find(result({ strategyId: 'swing_pullback', overall }), 'UNDERPERFORMS_HOLD'),
      ).toBeUndefined();
    });
  });

  it('is deterministic and does not change its input', () => {
    const r = result({ overall: { maxDrawdownPct: '30', profitFactor: '0.5', closedTrades: 3 } });
    const before = structuredClone(r);
    expect(diagnoseBacktestResult(r)).toEqual(diagnoseBacktestResult(r));
    expect(r).toEqual(before);
  });
});
