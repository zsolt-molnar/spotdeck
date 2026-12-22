import type {
  BotState,
  ExecutionMode,
  RuntimeConfigBody,
  StrategyName,
  StrategyPairStateSnapshot,
  StrategyPreset,
  StrategyStatus,
} from '@spotdeck/shared';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useClosePosition, usePairs, useUpdateConfig } from '../hooks/useBotApi';
import { formatPrice, formatSignedPct, toDecimal } from '../utils/format';
import {
  type Form,
  type PresetFields,
  defaultPresetForStrategy,
  findMatchingPreset,
  hasDraftChanges,
  hasPoorRiskReward,
  loadPresetIntoForm,
  minNetProfitPct,
  presetsForStrategy,
  toForm,
} from '../utils/strategy-presets';
import { useLiveConfirm } from './LiveConfirm';
import { type PairOption, WatchlistPicker, parsePair } from './WatchlistPicker';

const DEFAULT_PAIRS = ['BTC/USD', 'ETH/USD', 'SOL/USD'] as const;
/** Matches the server's allowance for maker exits that fall back to a market order. */
const MAKER_FRICTION_PCT = '0.1';

const STRATEGY_OPTIONS: ReadonlyArray<{ id: StrategyName; label: string }> = [
  { id: 'threshold_dip', label: 'threshold_dip — Neutral / Choppy (Dip & Rebound)' },
  { id: 'bull_momentum', label: 'bull_momentum — Bullish (EMA Trend Breakout)' },
  { id: 'bear_capitulation', label: 'bear_capitulation — Bearish (Cash + Capitulation Bounce)' },
];

function parseNonNegInt(raw: string, label: string): number | string {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return `${label} must be a whole number`;
  }
  return Number.parseInt(trimmed, 10);
}

/** A preset to load into the draft, sent from outside the form. */
export interface DraftRequest {
  preset: StrategyPreset;
  count: number;
}

interface Props {
  state?: BotState;
  strategy?: StrategyStatus;
  draftRequest?: DraftRequest | null;
}

type TextKey = {
  [K in keyof Form]: string extends Form[K] ? K : never;
}[keyof Form];

export function StrategyRiskForm({ state, strategy, draftRequest }: Props) {
  const sectionRef = useRef<HTMLElement>(null);
  const update = useUpdateConfig();
  const close = useClosePosition();
  const { guard, modal } = useLiveConfirm(state);
  const { data: pairsData } = usePairs();
  const cfg = state?.config;
  const [form, setForm] = useState<Form | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  /** True after a manual edit, which clears the preset highlight until the next load or Apply. */
  const [edited, setEdited] = useState(false);
  const formSnapshotKey = cfg ? JSON.stringify(toForm(cfg)) : null;

  // Only resync when editable config fields change on the server, ignoring chart `activePair` switches.
  // biome-ignore lint/correctness/useExhaustiveDependencies: formSnapshotKey captures every field in toForm(cfg)
  useEffect(() => {
    if (cfg) {
      setForm(toForm(cfg));
      setValidationError(null);
      setEdited(false);
    }
  }, [formSnapshotKey]);

  useEffect(() => {
    if (draftRequest) {
      setValidationError(null);
      setEdited(false);
      setForm((prev) => prev && loadPresetIntoForm(prev, draftRequest.preset));
      sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [draftRequest]);

  if (!form) {
    return null;
  }

  const pairUniverse: PairOption[] = (() => {
    const byPair = new Map<string, PairOption>();
    const listed =
      pairsData?.pairs.map((p) => ({ pair: p.pair, base: p.base, quote: p.quote })) ??
      DEFAULT_PAIRS.map(parsePair);
    for (const option of [...listed, ...form.watchPairs.map(parsePair)]) {
      byPair.set(option.pair, option);
    }
    return [...byPair.values()];
  })();
  const watchDirty =
    !!cfg && [...form.watchPairs].sort().join(',') !== [...cfg.watchPairs].sort().join(',');

  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    setValidationError(null);
    setEdited(true);
    setForm((prev) => prev && { ...prev, [key]: value });
  };

  /** Switching strategy auto-loads its default preset into draft state without applying. */
  const handleStrategyChange = (nextStrategyId: StrategyName) =>
    loadPreset(defaultPresetForStrategy(nextStrategyId));

  /** Fills the form only; the server is not updated until Apply. */
  const loadPreset = (preset: StrategyPreset) => {
    setValidationError(null);
    setEdited(false);
    setForm((prev) => prev && loadPresetIntoForm(prev, preset));
  };

  const closePosition = (pair: string) =>
    guard(`Sell the whole ${pair} position at market?`, () =>
      close.mutate({ pair, confirmLiveTrading: state?.mode === 'live' || undefined }),
    );

  const visiblePresets = presetsForStrategy(form.strategyId);
  const activePreset = edited ? undefined : findMatchingPreset(form);
  const field = (label: string, key: TextKey) => (
    <Field label={label} value={form[key]} onChange={(v) => set(key, v)} />
  );

  const dirty = !!cfg && hasDraftChanges(form, toForm(cfg));
  const maker = form.executionMode === 'maker_prefer';
  const statePairs = Object.entries(strategy?.pairs ?? {}).filter(
    ([pair, s]) => cfg?.watchPairs.includes(pair) || s.positionBaseSize !== undefined,
  );

  const apply = () => {
    const baseInts: Record<string, number | string> = {
      maxOpenPositions: parseNonNegInt(form.maxOpenPositions, 'Max open positions'),
      cooldownSeconds: parseNonNegInt(form.cooldownSeconds, 'Pair cooldown'),
      pollIntervalMs: parseNonNegInt(form.pollIntervalMs, 'Poll (ms)'),
      maxHoldMinutes: parseNonNegInt(form.maxHoldMinutes, 'Max hold min'),
      makerEntryTimeoutSec: parseNonNegInt(form.makerEntryTimeoutSec, 'Entry timeout (s)'),
      makerExitTimeoutSec: parseNonNegInt(form.makerExitTimeoutSec, 'Exit timeout (s)'),
    };

    if (form.strategyId === 'threshold_dip') {
      baseInts.lookbackMinutes = parseNonNegInt(form.lookbackMinutes, 'Lookback (min)');
    } else if (form.strategyId === 'bull_momentum') {
      baseInts.fastEmaTicks = parseNonNegInt(form.fastEmaTicks, 'Fast EMA (ticks)');
      baseInts.slowEmaTicks = parseNonNegInt(form.slowEmaTicks, 'Slow EMA (ticks)');
      baseInts.breakoutLookbackMinutes = parseNonNegInt(
        form.breakoutLookbackMinutes,
        'Breakout lookback (min)',
      );
    } else if (form.strategyId === 'bear_capitulation') {
      baseInts.lookbackMinutes = parseNonNegInt(form.lookbackMinutes, 'Lookback (min)');
      baseInts.stabilizeTicks = parseNonNegInt(form.stabilizeTicks, 'Stabilize ticks');
    }

    const firstErr = Object.values(baseInts).find((v): v is string => typeof v === 'string');
    if (firstErr) {
      setValidationError(firstErr);
      return;
    }

    setValidationError(null);
    const payload: RuntimeConfigBody = {
      strategyId: form.strategyId,
      watchPairs: form.watchPairs,
      maxOrderQuoteSize: form.maxOrderQuoteSize,
      maxSpreadPct: form.maxSpreadPct,
      maxDailyLossQuote: form.maxDailyLossQuote,
      maxOpenPositions: baseInts.maxOpenPositions as number,
      cooldownSeconds: baseInts.cooldownSeconds as number,
      pollIntervalMs: baseInts.pollIntervalMs as number,
    };

    const commonParams = {
      executionMode: form.executionMode,
      takeProfitPct: form.takeProfitPct,
      trailDropPct: form.trailDropPct,
      stopLossPct: form.stopLossPct,
      maxHoldMinutes: baseInts.maxHoldMinutes as number,
      estimatedTakerFeeBps: form.estimatedTakerFeeBps,
      makerEntryTimeoutSec: baseInts.makerEntryTimeoutSec as number,
      makerExitTimeoutSec: baseInts.makerExitTimeoutSec as number,
    };
    if (form.strategyId === 'threshold_dip') {
      payload.strategyParams = {
        ...commonParams,
        lookbackMinutes: baseInts.lookbackMinutes as number,
        dipPct: form.dipPct,
        reboundConfirmPct: form.reboundConfirmPct,
      };
    } else if (form.strategyId === 'bull_momentum') {
      payload.strategyParams = {
        ...commonParams,
        fastEmaTicks: baseInts.fastEmaTicks as number,
        slowEmaTicks: baseInts.slowEmaTicks as number,
        breakoutLookbackMinutes: baseInts.breakoutLookbackMinutes as number,
        breakoutBufferPct: form.breakoutBufferPct,
      };
    } else if (form.strategyId === 'bear_capitulation') {
      payload.strategyParams = {
        ...commonParams,
        lookbackMinutes: baseInts.lookbackMinutes as number,
        flushDropPct: form.flushDropPct,
        stabilizeTicks: baseInts.stabilizeTicks as number,
        reboundConfirmPct: form.reboundConfirmPct,
      };
    }

    update.mutate(payload, { onSuccess: () => setEdited(false) });
  };

  return (
    <section
      ref={sectionRef}
      className={`rounded-lg border bg-slate-900/60 p-4 ${
        dirty ? 'border-amber-500/50' : 'border-slate-800'
      }`}
    >
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-zinc-400">
        Strategy & Risk
      </h2>
      <output className="block">
        {dirty && (
          <span className="mb-3 block rounded bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-300">
            Unapplied changes. The bot keeps its current settings until you press Apply.
          </span>
        )}
      </output>

      {statePairs.length > 0 && (
        <div className="mb-3 space-y-1">
          {statePairs.map(([pair, s]) => (
            <div key={pair} className="flex items-center justify-between font-mono text-[11px]">
              <span className="text-zinc-400">{pair}</span>
              <span className="flex items-center gap-2">
                <StatePill snapshot={s} />
                {s.positionBaseSize !== undefined && (
                  <button
                    type="button"
                    aria-label={`Close ${pair} position`}
                    title="Sells the whole position at market. The pair stays on the watchlist, so a running bot may buy it again."
                    disabled={!state || close.isPending}
                    className="rounded bg-rose-700/90 px-2 py-0.5 text-white enabled:hover:bg-rose-600 disabled:cursor-not-allowed disabled:opacity-40"
                    onClick={() => closePosition(pair)}
                  >
                    {close.isPending && close.variables.pair === pair ? 'Closing…' : 'Close'}
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
      {close.isError && (
        <p role="alert" className="mb-3 text-xs text-rose-400">
          {close.error.message}
        </p>
      )}
      {modal}

      <label className="mb-3 block text-xs text-zinc-500">
        Strategy
        <select
          className="mt-1 w-full rounded border border-slate-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs text-zinc-200"
          value={form.strategyId}
          onChange={(e) => handleStrategyChange(e.target.value as StrategyName)}
        >
          {STRATEGY_OPTIONS.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      <PresetBar presets={visiblePresets} active={activePreset} form={form} onSelect={loadPreset} />

      <WatchlistPicker
        universe={pairUniverse}
        selected={form.watchPairs}
        dirty={watchDirty}
        onChange={(next) => set('watchPairs', next)}
      />

      <Group title="Execution mode">
        <div className="col-span-2 grid grid-cols-2 gap-1 rounded bg-zinc-950 p-1">
          {(
            [
              ['maker_prefer', 'Maker 0% + market SL'],
              ['market_only', 'Market only 0.09%'],
            ] as Array<[ExecutionMode, string]>
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={`rounded px-1 py-1.5 text-[11px] ${
                form.executionMode === mode
                  ? 'bg-slate-700 text-zinc-100'
                  : 'text-zinc-500 hover:text-zinc-300'
              }`}
              onClick={() => set('executionMode', mode)}
            >
              {label}
            </button>
          ))}
        </div>
        <FeeCallout
          maker={maker}
          feeBps={form.estimatedTakerFeeBps}
          takeProfitPct={form.takeProfitPct}
        />
      </Group>

      {form.strategyId === 'threshold_dip' && (
        <Group title="Dip entry">
          {field('Lookback (min)', 'lookbackMinutes')}
          {field('Dip %', 'dipPct')}
          {field('Rebound %', 'reboundConfirmPct')}
          {maker && field('Entry timeout (s)', 'makerEntryTimeoutSec')}
        </Group>
      )}

      {form.strategyId === 'bull_momentum' && (
        <Group title="EMA breakout entry">
          {field('Fast EMA (ticks)', 'fastEmaTicks')}
          {field('Slow EMA (ticks)', 'slowEmaTicks')}
          {field('Breakout lookback (min)', 'breakoutLookbackMinutes')}
          {field('Breakout buffer %', 'breakoutBufferPct')}
          {maker && field('Entry timeout (s)', 'makerEntryTimeoutSec')}
        </Group>
      )}

      {form.strategyId === 'bear_capitulation' && (
        <Group title="Capitulation entry">
          {field('Lookback (min)', 'lookbackMinutes')}
          {field('Flush drop %', 'flushDropPct')}
          {field('Stabilize ticks', 'stabilizeTicks')}
          {field('Rebound %', 'reboundConfirmPct')}
          {maker && field('Entry timeout (s)', 'makerEntryTimeoutSec')}
        </Group>
      )}

      <Group title="Profit and stop exit">
        {field('Take profit % (net)', 'takeProfitPct')}
        {field('Trail drop %', 'trailDropPct')}
        {field('Stop loss % (0 = off)', 'stopLossPct')}
        {field(
          form.strategyId === 'bear_capitulation'
            ? 'Max hold min (min 1)'
            : 'Max hold min (0 = off)',
          'maxHoldMinutes',
        )}
        {maker && field('Exit timeout (s)', 'makerExitTimeoutSec')}
        {field('Taker fee (bps)', 'estimatedTakerFeeBps')}
        {hasPoorRiskReward(form.takeProfitPct, form.stopLossPct) && (
          <Warning>
            Low reward for the risk: take profit is under 35% of the stop loss, so one stop can
            erase about three or more wins.
          </Warning>
        )}
      </Group>

      <Group title="Portfolio risk">
        {field('Max order (quote)', 'maxOrderQuoteSize')}
        {field('Max open positions', 'maxOpenPositions')}
        {field('Max daily loss (0 = off)', 'maxDailyLossQuote')}
        {field('Pair cooldown (s)', 'cooldownSeconds')}
        {field('Max spread %', 'maxSpreadPct')}
        {field('Poll (ms)', 'pollIntervalMs')}
      </Group>

      {validationError && <p className="mb-2 text-xs text-rose-400">{validationError}</p>}
      {update.isError && <p className="mb-2 text-xs text-rose-400">{update.error.message}</p>}
      <button
        type="button"
        disabled={update.isPending}
        className="w-full rounded bg-sky-700 py-2 text-sm font-medium text-white hover:bg-sky-600 disabled:opacity-40"
        onClick={apply}
      >
        {update.isPending ? 'Applying…' : dirty ? 'Apply changes' : 'Apply'}
      </button>
    </section>
  );
}

function PresetBar({
  presets,
  active,
  form,
  onSelect,
}: {
  presets: readonly StrategyPreset[];
  active: StrategyPreset | undefined;
  form: PresetFields;
  onSelect: (preset: StrategyPreset) => void;
}) {
  const net = minNetProfitPct(form);
  const netColor = !net
    ? 'text-zinc-400'
    : net.gt(0)
      ? 'text-emerald-300'
      : net.isZero()
        ? 'text-amber-300'
        : 'text-rose-400';

  const gridCols = presets.length === 2 ? 'grid-cols-2' : 'grid-cols-3';
  return (
    <div className="mb-3">
      <div className={`grid ${gridCols} gap-1`}>
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            aria-pressed={preset.id === active?.id}
            title={`${preset.summary} Fills the form. Nothing changes until you press Apply.`}
            className={`rounded border px-1 py-1.5 text-[11px] ${
              preset.id === active?.id
                ? 'border-sky-600 bg-sky-500/15 text-sky-200'
                : 'border-slate-700 bg-slate-800/60 text-zinc-300 hover:bg-slate-700'
            }`}
            onClick={() => onSelect(preset)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <p className="mt-1.5 truncate text-[11px] text-zinc-400" title={active?.summary}>
        {active?.summary ?? 'Custom settings'}
      </p>
      <p
        className="text-[11px] text-zinc-500"
        title="Take profit minus trail drop minus two taker fees. Excludes the spread and stop-losses."
      >
        Min net after trail and taker fees:{' '}
        <span className={`font-mono ${netColor}`}>{formatSignedPct(net?.toFixed())}</span>
      </p>
    </div>
  );
}

function StatePill({ snapshot }: { snapshot: StrategyPairStateSnapshot }) {
  const { phase, unrealizedPnlPct, entryFillPrice, targetExitPrice, stopPrice } = snapshot;
  const pnl = formatSignedPct(unrealizedPnlPct);
  const winning = toDecimal(unrealizedPnlPct)?.gte(0);
  const heldColor = winning ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300';
  const [label, color] = {
    WATCHING: ['WATCHING', 'bg-slate-800 text-zinc-400'],
    ARMED_DIP: ['ARMED', 'bg-amber-500/15 text-amber-300'],
    WORKING_BUY: ['WORKING BUY', 'bg-cyan-500/15 text-cyan-300'],
    HOLDING: [`HOLDING ${pnl}`, heldColor],
    TRAILING_EXIT: [`TRAILING ${pnl}`, heldColor],
    WORKING_SELL: [`WORKING SELL ${pnl}`, 'bg-cyan-500/15 text-cyan-300'],
  }[phase] as [string, string];
  const details = entryFillPrice
    ? `Entry ${formatPrice(entryFillPrice)}, target ${formatPrice(targetExitPrice)}, stop ${formatPrice(stopPrice)}`
    : snapshot.fastEma && snapshot.slowEma
      ? `Fast EMA ${formatPrice(snapshot.fastEma)}, Slow EMA ${formatPrice(snapshot.slowEma)}, High ${formatPrice(snapshot.rollingHigh ?? snapshot.windowPeak)}`
      : snapshot.stabilizeCount !== undefined
        ? `Peak ${formatPrice(snapshot.windowPeak)}, trough ${formatPrice(snapshot.localTrough)}, stable ${snapshot.stabilizeCount}`
        : `Peak ${formatPrice(snapshot.windowPeak)}, trough ${formatPrice(snapshot.localTrough)}`;
  return (
    <span title={details} className={`rounded-full px-2 py-0.5 ${color}`}>
      {label}
    </span>
  );
}

function FeeCallout({
  maker,
  feeBps,
  takeProfitPct,
}: { maker: boolean; feeBps: string; takeProfitPct: string }) {
  const feePct = toDecimal(feeBps)?.div(100);
  const roundTrip = maker ? toDecimal(MAKER_FRICTION_PCT) : feePct?.mul(2);
  const tooSmall = roundTrip && toDecimal(takeProfitPct)?.lt(roundTrip);
  const fee = feePct?.toFixed(2) ?? '—';
  return (
    <p
      className={`col-span-2 rounded px-2 py-1.5 text-[11px] ${
        tooSmall ? 'bg-amber-500/15 text-amber-300' : 'bg-slate-800/60 text-zinc-400'
      }`}
    >
      {maker
        ? `Fees: 0.00% maker, ${fee}% on a market fallback or stop-loss.`
        : `Fees: ${feePct?.mul(2).toFixed(2) ?? '—'}% round trip as taker, plus the spread.`}
      {tooSmall && ` Take profit is below the ${roundTrip.toFixed(2)}% fee allowance.`}
    </p>
  );
}

function Warning({ children }: { children: ReactNode }) {
  return (
    <p className="col-span-2 mb-2 rounded bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-300/90">
      {children}
    </p>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="mb-3 border-t border-slate-800 pt-2">
      <legend className="pr-2 text-xs font-medium text-zinc-400">{title}</legend>
      <div className="grid grid-cols-2 gap-2">{children}</div>
    </fieldset>
  );
}

function Field({
  label,
  value,
  onChange,
}: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="block text-xs text-zinc-500">
      {label}
      <input
        className="mt-1 w-full rounded border border-slate-700 bg-zinc-950 px-2 py-1.5 font-mono text-sm text-zinc-200"
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
