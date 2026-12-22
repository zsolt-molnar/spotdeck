import type { SpotDeckWsEvent, StrategyPreset } from '@spotdeck/shared';
import { useCallback, useState } from 'react';
import { BalancesCard } from './components/BalancesCard';
import { LiveLogConsole } from './components/LiveLogConsole';
import { MarketConditionCard } from './components/MarketConditionCard';
import { OrderHistoryTable } from './components/OrderHistoryTable';
import { PriceChartCard } from './components/PriceChartCard';
import { type DraftRequest, StrategyRiskForm } from './components/StrategyRiskForm';
import { TopStatusBar } from './components/TopStatusBar';
import { useBalances, useBotState, useStrategyStatus, useTicker } from './hooks/useBotApi';
import { useBotSocket } from './hooks/useBotSocket';

export function App() {
  const { data: state } = useBotState();
  const { data: balances } = useBalances();
  const [events, setEvents] = useState<SpotDeckWsEvent[]>([]);
  const [draftRequest, setDraftRequest] = useState<DraftRequest | null>(null);

  /** The count makes loading the same preset twice a new request. */
  const requestDraft = (preset: StrategyPreset) =>
    setDraftRequest((prev) => ({ preset, count: (prev?.count ?? 0) + 1 }));

  const onEvent = useCallback((event: SpotDeckWsEvent) => {
    if (event.type === 'LOG' || event.type === 'RISK_REJECTED') {
      setEvents((prev) => [...prev.slice(-200), event]);
    }
  }, []);

  const wsStatus = useBotSocket(onEvent);
  const activePair = state?.config.activePair ?? 'BTC/USD';
  const { data: strategy } = useStrategyStatus();
  const { data: liveTicker } = useTicker(activePair, state?.engine === 'running');

  return (
    <div className="flex min-h-screen flex-col">
      <TopStatusBar state={state} strategy={strategy} wsStatus={wsStatus} />
      <main className="mx-auto grid w-full max-w-[1600px] flex-1 gap-4 p-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <PriceChartCard activePair={activePair} liveTicker={liveTicker} />
          <OrderHistoryTable strategy={strategy} />
        </div>
        <div className="space-y-4">
          <BalancesCard balances={balances} state={state} />
          <MarketConditionCard pair={activePair} config={state?.config} onLoad={requestDraft} />
          <StrategyRiskForm state={state} strategy={strategy} draftRequest={draftRequest} />
        </div>
      </main>
      <LiveLogConsole events={events} />
    </div>
  );
}
