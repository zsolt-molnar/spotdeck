import type { BotState } from '@spotdeck/shared';
import { type ReactNode, useState } from 'react';

interface Pending {
  title: string;
  run: () => void;
}

/** Runs an action at once in paper mode, and only after an explicit confirmation in live mode. */
export function useLiveConfirm(state?: BotState): {
  guard: (title: string, run: () => void) => void;
  modal: ReactNode;
} {
  const [pending, setPending] = useState<Pending | null>(null);

  const guard = (title: string, run: () => void) => {
    if (state?.mode === 'dry_run') {
      run();
    } else {
      setPending({ title, run });
    }
  };

  const modal = pending && (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="w-full max-w-md rounded-lg border border-rose-500/40 bg-slate-900 p-5 shadow-xl">
        <h2 className="text-lg font-semibold text-rose-300">{pending.title}</h2>
        <p className="mt-2 text-sm text-zinc-400">
          The server is in LIVE mode. This sends real orders to Revolut X with real money.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            className="rounded px-3 py-1.5 text-sm text-zinc-300 hover:bg-slate-800"
            onClick={() => setPending(null)}
          >
            Back
          </button>
          <button
            type="button"
            className="rounded bg-rose-600 px-3 py-1.5 text-sm font-medium text-white"
            onClick={() => {
              pending.run();
              setPending(null);
            }}
          >
            Confirm live trading
          </button>
        </div>
      </div>
    </div>
  );

  return { guard, modal };
}
