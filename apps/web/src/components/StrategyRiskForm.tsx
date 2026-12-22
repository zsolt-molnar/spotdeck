import {
  type BotState,
  type ExecutionMode,
  type RuntimeConfig,
  STRATEGY_PRESETS,
  type StrategyId,
  type StrategyPairStateSnapshot,
  type StrategyPreset,
  type StrategyStatus,
} from '@spotdeck/shared';
import { type ReactNode, useEffect, useState } from 'react';
import { usePairs, useUpdateConfig } from '../hooks/useBotApi';
import { formatPrice, formatSignedPct, toDecimal } from '../utils/format';
import {
  type PresetFields,
  findMatchingPreset,
  hasPoorRiskReward,
  minNetProfitPct,
  presetToForm,
} from '../utils/strategy-presets';
import { type PairOption, WatchlistPicker, parsePair } from './WatchlistPicker';

const DEFAULT_PAIRS = ['BTC/USD', 'ETH/USD', 'SOL/USD'] as const;
/** Matches the server's allowance for maker exits that fall back to a market order. */
const MAKER_FRICTION_PCT = '0.1';

function parseNonNegInt(raw: string, label: string): number | string {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return `${label} must be a whole number`;
  }
  return Number.parseInt(trimmed, 10);
}

interface Props {
  state?: BotState;
  strategy?: StrategyStatus;
}

function toForm(cfg: RuntimeConfig) {
  const p = cfg.strategyParams;
  return {
    strategyId: cfg.strategyId,
    watchPairs: cfg.watchPairs,
    executionMode: p.executionMode,
    maxOrderQuoteSize: cfg.maxOrderQuoteSize,
    maxSpreadPct: cfg.maxSpreadPct,
    maxDailyLossQuote: cfg.maxDailyLossQuote,
    maxOpenPositions: String(cfg.maxOpenPositions),
    cooldownSeconds: String(cfg.cooldownSeconds),
    pollIntervalMs: String(cfg.pollIntervalMs),
    lookbackMinutes: String(p.lookbackMinutes),
    dipPct: p.dipPct,
    reboundConfirmPct: p.reboundConfirmPct,
    takeProfitPct: p.takeProfitPct,
    trailDropPct: p.trailDropPct,
    stopLossPct: p.stopLossPct,
    maxHoldMinutes: String(p.maxHoldMinutes),
    estimatedTakerFeeBps: p.estimatedTakerFeeBps,
    makerEntryTimeoutSec: String(p.makerEntryTimeoutSec),
    makerExitTimeoutSec: String(p.makerExitTimeoutSec),
  };
}

type Form = ReturnType<typeof toForm>;
type TextKey = {
  [K in keyof Form]: string extends Form[K] ? K : never;
}[keyof Form];

export function StrategyRiskForm({ state, strategy }: Props) {
  const update = useUpdateConfig();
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
  /** Fills the form only; the server is not updated until Apply. */
  const loadPreset = (preset: StrategyPreset) => {
    setValidationError(null);
    setEdited(false);
    setForm((prev) => prev && { ...prev, ...presetToForm(preset) });
  };
  const activePreset = edited ? undefined : findMatchingPreset(form);
  const field = (label: string, key: TextKey) => (
    <Field label={label} value={form[key]} onChange={(v) => set(key, v)} />
  );

  const maker = form.executionMode === 'maker_prefer';
  const auto = form.strategyId === 'threshold_dip';
  const statePairs = Object.entries(strategy?.pairs ?? {}).filter(
    ([pair, s]) => cfg?.watchPairs.includes(pair) || s.positionBaseSize !== undefined,
  );

  const apply = () => {
    const intValues = {
      maxOpenPositions: parseNonNegInt(form.maxOpenPositions, 'Max open positions'),
      cooldownSeconds: parseNonNegInt(form.cooldownSeconds, 'Pair cooldown'),
      pollIntervalMs: parseNonNegInt(form.pollIntervalMs, 'Poll (ms)'),
      lookbackMinutes: parseNonNegInt(form.lookbackMinutes, 'Lookback (min)'),
      maxHoldMinutes: parseNonNegInt(form.maxHoldMinutes, 'Max hold min'),
      makerEntryTimeoutSec: parseNonNegInt(form.makerEntryTimeoutSec, 'Entry timeout (s)'),
      makerExitTimeoutSec: parseNonNegInt(form.makerExitTimeoutSec, 'Exit timeout (s)'),
    };
    const firstErr = Object.values(intValues).find((v): v is string => typeof v === 'string');
    if (firstErr) {
      setValidationError(firstErr);
      return;
    }
    setValidationError(null);
    update.mutate(
      {
        strategyId: form.strategyId,
        watchPairs: form.watchPairs,
        maxOrderQuoteSize: form.maxOrderQuoteSize,
        maxSpreadPct: form.maxSpreadPct,
        maxDailyLossQuote: form.maxDailyLossQuote,
        maxOpenPositions: intValues.maxOpenPositions as number,
        cooldownSeconds: intValues.cooldownSeconds as number,
        pollIntervalMs: intValues.pollIntervalMs as number,
        strategyParams: {
          executionMode: form.executionMode,
          lookbackMinutes: intValues.lookbackMinutes as number,
          dipPct: form.dipPct,
          reboundConfirmPct: form.reboundConfirmPct,
          takeProfitPct: form.takeProfitPct,
          trailDropPct: form.trailDropPct,
          stopLossPct: form.stopLossPct,
          maxHoldMinutes: intValues.maxHoldMinutes as number,
          estimatedTakerFeeBps: form.estimatedTakerFeeBps,
          makerEntryTimeoutSec: intValues.makerEntryTimeoutSec as number,
          makerExitTimeoutSec: intValues.makerExitTimeoutSec as number,
        },
      },
      { onSuccess: () => setEdited(false) },
    );
  };

  return (
    <section className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-zinc-400">
        Strategy & Risk
      </h2>

      {statePairs.length > 0 && (
        <div className="mb-3 space-y-1">
          {statePairs.map(([pair, s]) => (
            <div key={pair} className="flex items-center justify-between font-mono text-[11px]">
              <span className="text-zinc-400">{pair}</span>
              <StatePill snapshot={s} />
            </div>
          ))}
        </div>
      )}

      <PresetBar active={activePreset} form={form} onSelect={loadPreset} />

      <label className="mb-3 block text-xs text-zinc-500">
        Strategy
        <select
          className="mt-1 w-full rounded border border-slate-700 bg-zinc-950 px-2 py-1.5 font-mono text-sm"
          value={form.strategyId}
          onChange={(e) => set('strategyId', e.target.value as StrategyId)}
        >
          <option value="threshold_dip">threshold_dip (auto)</option>
          <option value="manual_only">manual_only</option>
        </select>
      </label>

      <WatchlistPicker
        universe={pairUniverse}
        selected={form.watchPairs}
        dirty={watchDirty}
        onChange={(next) => set('watchPairs', next)}
      />

      {auto && (
        <>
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
          <Group title="Dip entry">
            {field('Lookback (min)', 'lookbackMinutes')}
            {field('Dip %', 'dipPct')}
            {field('Rebound %', 'reboundConfirmPct')}
            {maker && field('Entry timeout (s)', 'makerEntryTimeoutSec')}
          </Group>
          <Group title="Profit and stop exit">
            {field('Take profit % (net)', 'takeProfitPct')}
            {field('Trail drop %', 'trailDropPct')}
            {field('Stop loss % (0 = off)', 'stopLossPct')}
            {field('Max hold min (0 = off)', 'maxHoldMinutes')}
            {maker && field('Exit timeout (s)', 'makerExitTimeoutSec')}
            {field('Taker fee (bps)', 'estimatedTakerFeeBps')}
            {hasPoorRiskReward(form.takeProfitPct, form.stopLossPct) && (
              <Warning>
                Low reward for the risk: take profit is under 35% of the stop loss, so one stop can
                erase about three or more wins.
              </Warning>
            )}
          </Group>
        </>
      )}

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
        {update.isPending ? 'Applying…' : 'Apply'}
      </button>
    </section>
  );
}

function PresetBar({
  active,
  form,
  onSelect,
}: {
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
  return (
    <div className="mb-3">
      <div className="grid grid-cols-3 gap-1">
        {STRATEGY_PRESETS.map((preset) => (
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
      {form.strategyId === 'manual_only' ? (
        <p className="text-[11px] text-amber-300">Open positions have no automatic stop-loss.</p>
      ) : (
        <p
          className="text-[11px] text-zinc-500"
          title="Take profit minus trail drop minus two taker fees. Excludes the spread and stop-losses."
        >
          Min net after trail and taker fees:{' '}
          <span className={`font-mono ${netColor}`}>{formatSignedPct(net?.toFixed())}</span>
        </p>
      )}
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
