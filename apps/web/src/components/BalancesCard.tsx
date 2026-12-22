import type { Balance, BotState } from '@spotdeck/shared';
import { usePaperReset } from '../hooks/useBotApi';
import { formatAmount, toDecimal } from '../utils/format';

interface Props {
  balances?: Balance[];
  state?: BotState;
}

export function BalancesCard({ balances, state }: Props) {
  const reset = usePaperReset();
  const paper = state?.mode === 'dry_run';
  const running = state?.engine === 'running';
  const [base, quote] = (state?.config.activePair ?? 'BTC/USD').split('/');
  const relevant = (balances ?? []).filter(
    (b) => !(toDecimal(b.total)?.isZero() ?? true) || b.currency === base || b.currency === quote,
  );

  return (
    <section className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-400">Balances</h2>
        {paper && (
          <button
            type="button"
            disabled={running || reset.isPending}
            title={
              running
                ? 'Stop the engine first'
                : 'Restores the starting balances and clears paper orders and positions'
            }
            className="rounded border border-amber-500/40 px-2 py-1 font-mono text-[10px] uppercase text-amber-300 enabled:hover:bg-amber-500/10 disabled:cursor-not-allowed disabled:opacity-40"
            onClick={() => reset.mutate()}
          >
            Reset Paper Wallet
          </button>
        )}
      </div>
      {reset.isError && <p className="mb-2 text-xs text-rose-400">{reset.error.message}</p>}
      <ul className="space-y-2 font-mono text-sm">
        {relevant.map((b) => (
          <li key={b.currency} className="flex justify-between text-zinc-300">
            <span>{b.currency}</span>
            <span className="text-right" title={`${b.total} ${b.currency}`}>
              {formatAmount(b.available, b.currency)}
              {toDecimal(b.reserved)?.gt(0) && (
                <span className="ml-2 text-xs text-zinc-500">
                  +{formatAmount(b.reserved, b.currency)} in orders
                </span>
              )}
            </span>
          </li>
        ))}
        {relevant.length === 0 && <li className="text-zinc-500">No balances</li>}
      </ul>
    </section>
  );
}
