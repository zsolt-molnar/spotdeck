import type {
  Balance,
  BotState,
  EngineControlBody,
  LimitOrderBody,
  MarketOrderBody,
  OrderResult,
  PairInfo,
  RuntimeConfig,
  RuntimeConfigBody,
  StrategyStatus,
  Ticker,
} from '@spotdeck/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

const jsonHeaders = { 'Content-Type': 'application/json' };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? res.statusText);
  }
  return res.json() as Promise<T>;
}

export function useBotState() {
  return useQuery({
    queryKey: ['state'],
    queryFn: () => api<BotState>('/api/state'),
    refetchInterval: 10_000,
  });
}

export function useBalances() {
  return useQuery({
    queryKey: ['balances'],
    queryFn: () => api<Balance[]>('/api/balances'),
  });
}

export function useOrders() {
  return useQuery({
    queryKey: ['orders'],
    queryFn: () => api<OrderResult[]>('/api/orders'),
  });
}

export function useTicks(pair: string) {
  return useQuery({
    queryKey: ['ticks', pair],
    queryFn: () => api<Ticker[]>(`/api/ticks?limit=2000&pair=${encodeURIComponent(pair)}`),
  });
}

/** The socket updates this while the engine runs; polling covers the time it does not. */
export function useTicker(pair: string, engineRunning: boolean) {
  return useQuery({
    queryKey: ['ticker', pair],
    queryFn: () => api<Ticker>(`/api/ticker?pair=${encodeURIComponent(pair)}`),
    refetchInterval: engineRunning ? false : 5_000,
  });
}

export function usePairs() {
  return useQuery({
    queryKey: ['pairs'],
    queryFn: () => api<{ activePair: string; pairs: PairInfo[] }>('/api/pairs'),
    staleTime: 60_000,
  });
}

export function useStrategyStatus() {
  return useQuery({
    queryKey: ['strategy'],
    queryFn: () => api<StrategyStatus>('/api/strategy/state'),
  });
}

export function useEngineControl() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: EngineControlBody) =>
      api<BotState>('/api/engine/control', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      }),
    onSuccess: (state) => {
      qc.setQueryData(['state'], state);
    },
  });
}

export function useUpdateConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: RuntimeConfigBody) =>
      api<{ config: RuntimeConfig; warnings: string[]; state: BotState }>('/api/config', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      }),
    onSuccess: (data) => {
      qc.setQueryData(['state'], data.state);
    },
  });
}

function useRefreshOrders() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['orders'] });
    void qc.invalidateQueries({ queryKey: ['balances'] });
  };
}

/** Sends a post-only limit order when `limitPrice` is set, otherwise a market order. */
export function usePlaceOrder() {
  return useMutation({
    mutationFn: ({ limitPrice, ...body }: MarketOrderBody & { limitPrice?: string }) => {
      const limitBody: LimitOrderBody | null = limitPrice
        ? { ...body, limitPrice, postOnly: true }
        : null;
      return api<OrderResult>(limitBody ? '/api/orders/limit' : '/api/orders/market', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(limitBody ?? body),
      });
    },
    onSettled: useRefreshOrders(),
  });
}

export function useCancelOrder() {
  return useMutation({
    mutationFn: (exchangeOrderId: string) =>
      api<OrderResult>(`/api/orders/${encodeURIComponent(exchangeOrderId)}`, { method: 'DELETE' }),
    onSettled: useRefreshOrders(),
  });
}

export function usePaperReset() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<Balance[]>('/api/balances/paper-reset', { method: 'POST' }),
    onSuccess: (balances) => {
      qc.setQueryData(['balances'], balances);
      void qc.invalidateQueries({ queryKey: ['orders'] });
      void qc.invalidateQueries({ queryKey: ['strategy'] });
    },
  });
}
