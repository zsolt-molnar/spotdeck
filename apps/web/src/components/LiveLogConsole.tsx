import type { SpotDeckWsEvent } from '@spotdeck/shared';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useState } from 'react';

interface Props {
  events: SpotDeckWsEvent[];
}

export function LiveLogConsole({ events }: Props) {
  const [open, setOpen] = useState(true);
  const logs = events.filter((e) => e.type === 'LOG' || e.type === 'RISK_REJECTED').slice(-100);

  return (
    <section className="border-t border-slate-800 bg-zinc-950/90">
      <button
        type="button"
        className="flex w-full items-center justify-between px-4 py-2 text-left text-xs font-semibold uppercase tracking-wide text-zinc-500 hover:bg-slate-900/50"
        onClick={() => setOpen((v) => !v)}
      >
        Live Log
        {open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
      </button>
      {open && (
        <div className="max-h-40 overflow-y-auto px-4 pb-3 font-mono text-[11px] leading-relaxed text-zinc-400">
          {logs.length === 0 && <div className="text-zinc-600">Waiting for events…</div>}
          {logs.map((e, i) => (
            <div key={`${e.ts}-${i}`} className="border-b border-slate-900 py-0.5">
              <span className="text-zinc-600">
                {new Date(e.ts).toLocaleTimeString([], { hour12: false })}
              </span>{' '}
              {e.type === 'LOG' && (
                <span className={e.payload.level === 'error' ? 'text-rose-400' : ''}>
                  [{e.payload.level}] {e.payload.message}
                </span>
              )}
              {e.type === 'RISK_REJECTED' && (
                <span className="text-amber-400">
                  RISK {e.payload.pair} {e.payload.side}: {e.payload.reasons.join('; ')}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
