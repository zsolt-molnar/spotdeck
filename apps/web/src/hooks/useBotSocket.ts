import type { SpotDeckWsEvent } from '@spotdeck/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

export type ConnStatus = 'connecting' | 'open' | 'closed';

export function useBotSocket(onLog?: (event: SpotDeckWsEvent) => void) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<ConnStatus>('connecting');
  const onLogRef = useRef(onLog);
  onLogRef.current = onLog;

  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let connectedBefore = false;
    let retryMs = 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      if (closed) {
        return;
      }
      setStatus('connecting');
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${window.location.host}/ws`);

      ws.onopen = () => {
        setStatus('open');
        retryMs = 1000;
        if (connectedBefore) {
          // Re-hydrate missed orders, ticks, and snapshots after any disconnect.
          void qc.invalidateQueries({ queryKey: ['state'] });
          void qc.invalidateQueries({ queryKey: ['orders'] });
          void qc.invalidateQueries({ queryKey: ['balances'] });
          void qc.invalidateQueries({ queryKey: ['strategy'] });
          void qc.invalidateQueries({ queryKey: ['ticks'] });
        }
        connectedBefore = true;
      };

      ws.onmessage = (ev) => {
        try {
          const event = JSON.parse(String(ev.data)) as SpotDeckWsEvent;
          switch (event.type) {
            case 'STATE_CHANGE':
              qc.setQueryData(['state'], event.payload);
              break;
            case 'BALANCE_UPDATE':
              qc.setQueryData(['balances'], event.payload);
              break;
            case 'ORDER_EVENT':
              void qc.invalidateQueries({ queryKey: ['orders'] });
              break;
            case 'STRATEGY_STATE':
              qc.setQueryData(['strategy'], event.payload);
              break;
            case 'TICKER_UPDATE':
              qc.setQueryData(['ticker', event.payload.pair], event.payload);
              break;
            default:
              break;
          }
          onLogRef.current?.(event);
        } catch {
          // ignore malformed
        }
      };

      ws.onclose = () => {
        setStatus('closed');
        if (!closed) {
          timer = setTimeout(connect, retryMs);
          retryMs = Math.min(retryMs * 2, 15_000);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (timer) {
        clearTimeout(timer);
      }
      ws?.close();
    };
  }, [qc]);

  return status;
}
