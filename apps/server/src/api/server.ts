import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { type Env, getRepoRoot } from '../config/env.js';
import type { SpotDeckDb } from '../db/sqlite.js';
import type { BotEngine } from '../engine/bot-engine.js';
import type { EventBus } from '../engine/event-bus.js';
import type { MarketRegimeService } from '../engine/market-regime.service.js';
import { logger } from '../utils/logger.js';
import { registerRoutes } from './routes.js';
import { isAllowedOrigin } from './security.js';
import { registerWs } from './ws.handler.js';

export async function buildServer(
  env: Env,
  engine: BotEngine,
  bus: EventBus,
  db: SpotDeckDb,
  marketRegime: MarketRegimeService,
) {
  const app = Fastify({
    logger: false,
  });

  await app.register(cors, {
    origin: (origin, cb) => cb(null, isAllowedOrigin(origin, env)),
  });
  await app.register(websocket);

  // Routes only use an error handler that is set before they are registered.
  app.setErrorHandler((err, _req, reply) => {
    const error = err as Error & { statusCode?: number };
    if (err instanceof ZodError) {
      const issues = err.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
      reply.status(400).send({ error: issues.join('; ') });
      return;
    }
    const status = error.statusCode ?? 500;
    logger.error({ err: error }, 'Request error');
    reply.status(status).send({
      error: error.message,
    });
  });

  registerRoutes(app, engine, db, env, marketRegime);
  registerWs(app, engine, bus, env);

  const webDist = path.join(getRepoRoot(), 'apps/web/dist');
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/ws')) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}

export async function startServer(
  env: Env,
  engine: BotEngine,
  bus: EventBus,
  db: SpotDeckDb,
  marketRegime: MarketRegimeService,
) {
  const app = await buildServer(env, engine, bus, db, marketRegime);
  await app.listen({ host: env.HOST, port: env.PORT });
  logger.info({ host: env.HOST, port: env.PORT }, 'SpotDeck HTTP+WS listening');
  return app;
}
