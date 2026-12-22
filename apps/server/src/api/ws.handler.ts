import type { SpotDeckWsEvent } from '@spotdeck/shared';
import type { FastifyInstance } from 'fastify';
import type { Env } from '../config/env.js';
import type { BotEngine } from '../engine/bot-engine.js';
import type { EventBus } from '../engine/event-bus.js';
import { isAllowedOrigin, normalizeHeader, tokensMatch } from './security.js';

export function registerWs(app: FastifyInstance, engine: BotEngine, bus: EventBus, env: Env): void {
  app.get('/ws', { websocket: true }, (socket, req) => {
    if (!isAllowedOrigin(normalizeHeader(req.headers.origin), env)) {
      socket.close(1008, 'forbidden origin');
      return;
    }
    if (env.UI_AUTH_TOKEN) {
      const url = new URL(req.url, 'http://localhost');
      const token =
        normalizeHeader(req.headers['x-ui-token']) ?? url.searchParams.get('token') ?? undefined;
      if (!tokensMatch(token, env.UI_AUTH_TOKEN)) {
        socket.close(1008, 'unauthorized');
        return;
      }
    }

    let cleaned = false;
    let off = () => {};
    const cleanup = () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      off();
    };

    const send = (event: SpotDeckWsEvent) => {
      if (socket.readyState !== socket.OPEN) {
        return;
      }
      try {
        socket.send(JSON.stringify(event));
      } catch {
        cleanup();
      }
    };

    send({
      type: 'STATE_CHANGE',
      payload: engine.getState(),
      ts: new Date().toISOString(),
    });

    const ticker = engine.getTicker();
    if (ticker) {
      send({ type: 'TICKER_UPDATE', payload: ticker, ts: new Date().toISOString() });
    }
    send({
      type: 'BALANCE_UPDATE',
      payload: engine.getBalances(),
      ts: new Date().toISOString(),
    });

    send({
      type: 'STRATEGY_STATE',
      payload: engine.getStrategyStatus(),
      ts: new Date().toISOString(),
    });

    off = bus.onEvent(send);
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });
}
