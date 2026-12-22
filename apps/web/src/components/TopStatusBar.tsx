import type { BotState, StrategyStatus } from '@spotdeck/shared';
import { OctagonX, Pause, Play, Radio, TriangleAlert } from 'lucide-react';
import { useEngineControl } from '../hooks/useBotApi';
import type { ConnStatus } from '../hooks/useBotSocket';
import { useLiveConfirm } from './LiveConfirm';

interface Props {
  state?: BotState;
  strategy?: StrategyStatus;
  wsStatus: ConnStatus;
}

const ENGINE_STYLE = {
  running: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300',
  paused: 'border-amber-500/50 bg-amber-500/15 text-amber-300',
  stopped: 'border-slate-700 text-zinc-400',
};

const TRANSPORT =
  'inline-flex items-center gap-1 rounded px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-40';

export function TopStatusBar({ state, strategy, wsStatus }: Props) {
  const control = useEngineControl();
  const { guard, modal } = useLiveConfirm(state);

  const live = state?.mode === 'live';
  const engine = state?.engine ?? 'stopped';
  const running = engine === 'running';
  const heldPositions = Object.values(strategy?.pairs ?? {}).filter(
    (p) => p.positionBaseSize !== undefined,
  ).length;
  const unprotected = heldPositions > 0 && (!running || state?.config.strategyId === 'manual_only');

  return (
    <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur">
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center gap-4 px-4 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-9 w-9 items-center justify-center rounded-md bg-sky-500/15 text-sky-400">
            <Radio size={18} />
          </div>
          <div>
            <div className="text-lg font-semibold tracking-tight text-zinc-50">SpotDeck</div>
            <div className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
              Spot Execution & Control Deck
            </div>
          </div>
        </div>

        <span className="rounded border border-slate-700 px-2 py-0.5 font-mono text-xs text-zinc-300">
          Revolut X
        </span>

        <span className="flex items-center gap-1.5 font-mono text-xs text-zinc-400">
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              wsStatus === 'open'
                ? 'bg-emerald-400'
                : wsStatus === 'connecting'
                  ? 'bg-amber-400'
                  : 'bg-rose-500'
            }`}
          />
          WS {wsStatus}
        </span>

        <span
          className={`rounded border px-2 py-0.5 font-mono text-xs uppercase ${ENGINE_STYLE[engine]}`}
        >
          {engine}
        </span>

        {state && (
          <span
            title="Set by DRY_RUN in .env. Changing it needs a server restart."
            className={`rounded px-3 py-1 font-mono text-xs font-semibold uppercase ring-1 ${
              live
                ? 'bg-rose-500/20 text-rose-300 ring-rose-500/50'
                : 'bg-amber-500/20 text-amber-300 ring-amber-500/40'
            }`}
          >
            {live ? 'Live Trading' : 'Paper / Dry Run'}
          </span>
        )}

        <div className="ml-auto flex items-center gap-2">
          {control.isError && (
            <span className="text-xs text-rose-400">{control.error.message}</span>
          )}
          <button
            type="button"
            disabled={!state || running || control.isPending}
            className={`${TRANSPORT} bg-emerald-600/80 text-white enabled:hover:bg-emerald-500`}
            onClick={() =>
              guard('Start live auto-trading?', () =>
                control.mutate({ action: 'start', confirmLiveTrading: live || undefined }),
              )
            }
          >
            <Play size={14} /> {engine === 'paused' ? 'Resume' : 'Start'}
          </button>
          <button
            type="button"
            disabled={!running || control.isPending}
            className={`${TRANSPORT} ${
              engine === 'paused' ? 'bg-amber-600/80 text-white' : 'bg-slate-700 text-zinc-100'
            } enabled:hover:bg-slate-600`}
            onClick={() => control.mutate({ action: 'pause' })}
          >
            <Pause size={14} /> {engine === 'paused' ? 'Paused' : 'Pause'}
          </button>
          <button
            type="button"
            className={`${TRANSPORT} bg-rose-700/90 text-white hover:bg-rose-600`}
            onClick={() => control.mutate({ action: 'stop' })}
          >
            <OctagonX size={14} /> Emergency Stop
          </button>
        </div>
      </div>
      {unprotected && (
        <div className="flex items-center justify-center gap-2 bg-amber-500/15 px-4 py-1.5 text-xs text-amber-300">
          <TriangleAlert size={14} />
          {heldPositions} open position{heldPositions > 1 ? 's have' : ' has'} no stop-loss while
          auto-trading is off.
        </div>
      )}
      {modal}
    </header>
  );
}
