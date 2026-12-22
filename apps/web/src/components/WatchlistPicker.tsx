import { Check, Plus, Search, X } from 'lucide-react';
import { useMemo, useState } from 'react';

export interface PairOption {
  pair: string;
  base: string;
  quote: string;
}

/** Liquid majors offered as a one-click preset. Intersected with the live universe. */
export const MAJOR_PAIRS = ['BTC/USD', 'ETH/USD', 'SOL/USD'] as const;

export function parsePair(pair: string): PairOption {
  const slash = pair.lastIndexOf('/');
  if (slash <= 0 || slash === pair.length - 1) {
    return { pair, base: pair, quote: '' };
  }
  return { pair, base: pair.slice(0, slash), quote: pair.slice(slash + 1) };
}

/** `eth usd`, `eth/usd` and `ETHUSD` all mean the same search. */
function normalizeSearch(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function filterPairs(options: PairOption[], query: string): PairOption[] {
  const needle = normalizeSearch(query);
  return options
    .filter((o) => !needle || normalizeSearch(o.pair).includes(needle))
    .sort((a, b) => a.pair.localeCompare(b.pair));
}

interface Props {
  /** Every tradable pair, already deduped. */
  universe: PairOption[];
  selected: string[];
  /** True when the local selection differs from the saved server config. */
  dirty?: boolean;
  onChange: (next: string[]) => void;
}

export function WatchlistPicker({ universe, selected, dirty = false, onChange }: Props) {
  const [query, setQuery] = useState('');

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const results = useMemo(() => filterPairs(universe, query), [universe, query]);

  const watching = [...selected].sort((a, b) => a.localeCompare(b));
  const majors = MAJOR_PAIRS.filter((p) => universe.some((o) => o.pair === p));
  const isMajors = watching.length === majors.length && watching.every((p) => selectedSet.has(p));

  // The server requires at least one watched pair, so the last chip cannot be removed.
  const canRemove = selected.length > 1;

  const toggle = (pair: string) => {
    if (selectedSet.has(pair)) {
      if (canRemove) {
        onChange(selected.filter((p) => p !== pair));
      }
    } else {
      onChange([...selected, pair]);
    }
  };

  const addFirstMatch = () => {
    const first = results.find((o) => !selectedSet.has(o.pair));
    if (first) {
      onChange([...selected, first.pair]);
      setQuery('');
    }
  };

  return (
    <div className="mb-3">
      <div className="mb-1 flex items-center gap-2">
        <span className="text-xs text-zinc-500">Auto-trade watchlist</span>
        <span className="rounded-full bg-sky-600/20 px-1.5 py-px font-mono text-[10px] text-sky-300">
          {selected.length} watching
        </span>
        {dirty && (
          <span className="text-[10px] text-amber-400" title="Unsaved changes — press Apply">
            ● unsaved
          </span>
        )}
      </div>

      {watching.length > 0 ? (
        <div className="mb-2 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto pr-1">
          {watching.map((pair) => {
            const { base, quote } = parsePair(pair);
            return (
              <span
                key={pair}
                className="inline-flex items-center gap-1 rounded bg-sky-600/25 py-1 pl-2 pr-1 font-mono text-[11px] text-sky-200 ring-1 ring-sky-500/40"
              >
                {base}
                <span className="text-sky-400">/{quote}</span>
                <button
                  type="button"
                  disabled={!canRemove}
                  onClick={() => toggle(pair)}
                  aria-label={`Remove ${pair} from watchlist`}
                  title={
                    canRemove ? `Stop watching ${pair}` : 'At least one pair must stay watched'
                  }
                  className="rounded p-0.5 text-sky-300 hover:bg-sky-500/30 disabled:text-sky-500/50"
                >
                  <X size={11} />
                </button>
              </span>
            );
          })}
        </div>
      ) : (
        <p className="mb-2 rounded bg-slate-800/60 px-2 py-1.5 text-[11px] text-zinc-400">
          Nothing watched — no new entries until you add a pair below.
        </p>
      )}

      <div className="relative mb-2">
        <Search
          size={13}
          className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-zinc-500"
        />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addFirstMatch();
            } else if (e.key === 'Escape') {
              setQuery('');
            }
          }}
          placeholder="Search pair — e.g. ETH or ETHUSD…"
          aria-label="Search pairs to watch"
          className="w-full rounded border border-slate-700 bg-zinc-950 py-1.5 pl-7 pr-7 font-mono text-xs text-zinc-200 placeholder:font-sans placeholder:text-zinc-600 focus:border-sky-600 focus:outline-none"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery('')}
            aria-label="Clear search"
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-zinc-500 hover:text-zinc-300"
          >
            <X size={13} />
          </button>
        )}
      </div>

      <div className="max-h-44 overflow-y-auto rounded border border-slate-800 bg-zinc-950/60">
        {results.map((option) => {
          const isOn = selectedSet.has(option.pair);
          return (
            <button
              key={option.pair}
              type="button"
              aria-pressed={isOn}
              onClick={() => toggle(option.pair)}
              className={`flex w-full items-center justify-between px-2 py-1.5 font-mono text-[11px] hover:bg-slate-800/70 ${
                isOn ? 'bg-sky-600/10 text-sky-200' : 'text-zinc-300'
              }`}
            >
              <span>
                {option.base}
                <span className="text-zinc-500">/{option.quote}</span>
              </span>
              {isOn ? (
                <span className="flex items-center gap-1 text-[10px] text-sky-400">
                  <Check size={12} /> watching
                </span>
              ) : (
                <Plus size={12} className="text-zinc-600" />
              )}
            </button>
          );
        })}
        {results.length === 0 && (
          <p className="px-2 py-3 text-center text-[11px] text-zinc-500">
            No pairs match{query ? ` “${query.trim()}”` : ''}. Try a ticker like BTC or ETH.
          </p>
        )}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          disabled={majors.length === 0 || isMajors}
          onClick={() => onChange([...majors])}
          className="text-[11px] text-sky-400 hover:text-sky-300 disabled:text-zinc-600"
        >
          Watch majors only
        </button>
        <span className="text-[10px] text-zinc-500">
          Removing a pair stops new entries. An open position keeps its exits.
        </span>
      </div>
    </div>
  );
}
