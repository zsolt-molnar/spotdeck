import { d } from '../utils/decimal.js';
import type { DiagnosticFlag } from './backtest-diagnostics.js';
import type { BacktestResult, SegmentMetrics } from './backtest-metrics.js';

export interface BacktestReport {
  window: { from: string; to: string; days: number; inSampleShare: string };
  assumptions: Record<string, string | boolean>;
  data: Array<{ pair: string; candleCount: number; gapCount: number; missingMinutes: number }>;
  /** Best out-of-sample result first. */
  results: Array<BacktestResult & { flags: DiagnosticFlag[] }>;
}

function short(value: string | null): string {
  return value === null ? '-' : d(value).toFixed(2);
}

function row(cells: Array<string | number>): string {
  return `| ${cells.join(' | ')} |`;
}

function segmentRow(preset: string, segment: string, m: SegmentMetrics): string {
  return row([
    preset,
    segment,
    m.closedTrades,
    short(m.winRatePct),
    short(m.profitFactor),
    m.expectancyQuote === null ? '-' : d(m.expectancyQuote).toFixed(4),
    short(m.netPnlPct),
    short(m.maxDrawdownPct),
    short(m.makerFillRatioPct),
    short(m.stopLossExitRatePct),
    short(m.buyAndHoldPct),
  ]);
}

const HEADERS = [
  'Preset',
  'Sample',
  'Trades',
  'Win %',
  'Profit factor',
  'Expectancy',
  'Net %',
  'Max DD %',
  'Maker %',
  'Stop %',
  'Hold %',
];

export function renderBacktest({ window, assumptions, results }: BacktestReport): string {
  const lines = [
    '# Backtest',
    '',
    `${window.from} to ${window.to} (${window.days} days). Spread ${assumptions.spreadPct}%${assumptions.takerOnly ? ', taker only' : ''}. Ranked by out-of-sample (OOS) results.`,
    '',
    row(HEADERS),
    row(HEADERS.map(() => '---')),
    ...results.flatMap((r) => [
      segmentRow(r.presetId, 'OOS', r.outOfSample),
      segmentRow(r.presetId, 'IS', r.inSample),
    ]),
    '',
    '## Flags',
    '',
    ...results.flatMap((r) =>
      r.flags.length === 0
        ? [`- ${r.presetId}: none`]
        : r.flags.map(
            (f) =>
              `- ${r.presetId}: **${f.code}** (${f.severity}) ${f.metric}, limit ${f.threshold}`,
          ),
    ),
  ];
  return `${lines.join('\n')}\n`;
}
