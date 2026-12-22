import {
  type MarketRegime,
  type RuntimeConfig,
  STRATEGY_PRESETS,
  type StrategyPreset,
} from '@spotdeck/shared';
import { useMarketRegime } from '../hooks/useBotApi';
import { formatPct, formatSignedPct, pnlColor } from '../utils/format';
import { isPresetApplied } from '../utils/strategy-presets';

const REGIME_BADGES: Record<MarketRegime, { label: string; color: string }> = {
  bullish: { label: 'BULLISH', color: 'bg-emerald-500/15 text-emerald-300' },
  choppy: { label: 'CHOPPY', color: 'bg-amber-500/15 text-amber-300' },
  bearish_flush: { label: 'BEAR FLUSH', color: 'bg-rose-500/15 text-rose-300' },
  low_vol: { label: 'LOW VOL', color: 'bg-sky-500/15 text-sky-300' },
};

interface Props {
  pair: string;
  config?: RuntimeConfig;
  /** Fills the form draft. It must not update the server. */
  onLoad: (preset: StrategyPreset) => void;
}

export function MarketConditionCard({ pair, config, onLoad }: Props) {
  const { data, isError, error } = useMarketRegime(pair);
  const preset =
    data &&
    STRATEGY_PRESETS.find(
      (p) => p.id === data.recommendedPreset && p.strategyId === data.recommendedStrategy,
    );
  const applied = !!config && !!preset && isPresetApplied(config, preset);
  const badge = data && REGIME_BADGES[data.regime];

  return (
    <section className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-400">
          Market Condition <span className="font-mono normal-case text-zinc-500">{pair}</span>
        </h2>
        {badge && (
          <span className={`rounded-full px-2 py-0.5 font-mono text-[11px] ${badge.color}`}>
            {badge.label}
          </span>
        )}
      </div>

      {!data && !isError && <p className="text-xs text-zinc-500">Reading the last 24 hours…</p>}
      {isError && (
        <p className="mb-2 text-xs text-amber-300">
          {data ? 'Update failed, showing the last result. ' : 'Unavailable. '}
          {error.message}
        </p>
      )}

      {data && preset && (
        <>
          <dl className="mb-3 grid grid-cols-3 gap-2">
            <Metric
              label="Price vs 24h ago"
              value={formatSignedPct(data.metrics.change24hPct)}
              color={pnlColor(data.metrics.change24hPct)}
            />
            <Metric label="24h low to high" value={formatPct(data.metrics.range24hPct, 2)} />
            <Metric
              label="EMA20/50 Spread"
              value={formatSignedPct(data.metrics.ema20VsEma50Pct)}
              color={pnlColor(data.metrics.ema20VsEma50Pct)}
            />
          </dl>
          <p className="mb-2 text-xs text-zinc-300">{data.summary}</p>
          <div className="flex items-center justify-between gap-2">
            <span
              className="rounded border border-slate-700 bg-slate-800/60 px-2 py-1 font-mono text-[11px] text-zinc-200"
              title={preset.summary}
            >
              {preset.strategyId} · {preset.label}
            </span>
            <button
              type="button"
              disabled={!config || applied}
              className="shrink-0 rounded bg-sky-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-600 disabled:bg-slate-800 disabled:text-zinc-400"
              onClick={() => onLoad(preset)}
            >
              {applied ? 'Active' : 'Load Recommended'}
            </button>
          </div>
          <p className="mt-2 text-[11px] text-zinc-500">
            Advice for {pair} only. Loading fills the form and resets its watchlist; Apply affects
            every watched pair.
          </p>
        </>
      )}
    </section>
  );
}

function Metric({
  label,
  value,
  color = 'text-zinc-200',
}: { label: string; value: string; color?: string }) {
  return (
    <div className="rounded bg-zinc-950 px-2 py-1.5">
      <dt className="text-[10px] text-zinc-500">{label}</dt>
      <dd className={`font-mono text-xs ${color}`}>{value}</dd>
    </div>
  );
}
