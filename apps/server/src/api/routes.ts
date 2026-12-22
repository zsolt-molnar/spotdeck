import {
  engineControlBodySchema,
  limitOrderBodySchema,
  marketOrderBodySchema,
  ordersQuerySchema,
  runtimeConfigBodySchema,
  tickerQuerySchema,
  ticksQuerySchema,
  tradablePairSchema,
} from '@spotdeck/shared';
import type { FastifyInstance } from 'fastify';
import type { Env } from '../config/env.js';
import type { SpotDeckDb } from '../db/sqlite.js';
import type { BotEngine } from '../engine/bot-engine.js';
import { assertUiAuth } from './security.js';

function pairFrom(body: { pair?: string; base?: string; quote?: string }): string {
  const pair = body.pair ?? (body.base && body.quote ? `${body.base}/${body.quote}` : undefined);
  if (!pair) {
    throw Object.assign(new Error('pair or base+quote required'), { statusCode: 400 });
  }
  return tradablePairSchema.parse(pair);
}

export function registerRoutes(
  app: FastifyInstance,
  engine: BotEngine,
  db: SpotDeckDb,
  env: Env,
): void {
  const started = Date.now();

  app.addHook('preHandler', async (req) => {
    if (req.url.startsWith('/api') || req.url.startsWith('/ws')) {
      assertUiAuth(req.headers, req.query as Record<string, unknown>, env);
    }
  });

  app.get('/api/health', async () => ({
    app: 'spotdeck' as const,
    ok: true as const,
    uptime: Date.now() - started,
  }));

  app.get('/api/state', async () => engine.getState());

  app.get('/api/pairs', async () => {
    const state = engine.getState();
    const pairs = await engine.getPairs();
    return {
      activePair: state.config.activePair,
      pairs,
    };
  });

  app.get('/api/strategy/state', async () => engine.getStrategyStatus());

  app.get('/api/ticker', async (req) => {
    const { pair } = tickerQuerySchema.parse(req.query);
    return engine.fetchTicker(pair ?? engine.getState().config.activePair);
  });

  app.get('/api/balances', async () => engine.getBalances());

  app.post('/api/balances/paper-reset', async () => engine.resetPaperBalances());

  app.post('/api/engine/control', async (req) => {
    const body = engineControlBodySchema.parse(req.body);
    if (body.action === 'start') {
      await engine.start(body.confirmLiveTrading);
    } else if (body.action === 'pause') {
      await engine.pause();
    } else {
      await engine.stop();
    }
    return engine.getState();
  });

  app.post('/api/config', async (req) => {
    const body = runtimeConfigBodySchema.parse(req.body);
    const { config, warnings } = await engine.updateConfig(body);
    return { config, warnings, state: engine.getState() };
  });

  app.post('/api/orders/market', async (req) => {
    const body = marketOrderBodySchema.parse(req.body);
    return engine.placeManualOrder({ ...body, pair: pairFrom(body) });
  });

  app.post('/api/orders/limit', async (req) => {
    const body = limitOrderBodySchema.parse(req.body);
    return engine.placeManualLimitOrder({ ...body, pair: pairFrom(body) });
  });

  app.delete('/api/orders/:id', async (req) => {
    const { id } = req.params as { id: string };
    const order = await engine.cancelOrder(id);
    if (!order) {
      throw Object.assign(new Error('No open order with this id'), { statusCode: 404 });
    }
    return order;
  });

  app.get('/api/orders', async (req) => {
    const { limit } = ordersQuerySchema.parse(req.query);
    return db.listOrders(limit);
  });

  app.get('/api/ticks', async (req) => {
    const { pair, limit } = ticksQuerySchema.parse(req.query);
    return db.listTicks(pair ?? engine.getState().config.activePair, limit);
  });
}
