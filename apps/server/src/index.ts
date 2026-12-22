import { startServer } from './api/server.js';
import { loadEnv } from './config/env.js';
import type { IStrategy } from './core/strategy.interface.js';
import { openDb } from './db/sqlite.js';
import { BotEngine } from './engine/bot-engine.js';
import { EventBus } from './engine/event-bus.js';
import { createExchangeProvider } from './providers/provider.factory.js';
import { ManualOnlyStrategy } from './strategies/manual-only.strategy.js';
import { ThresholdDipStrategy } from './strategies/threshold-dip.strategy.js';
import { logger } from './utils/logger.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const db = openDb(env.SPOTDECK_DB_PATH);
  const bus = new EventBus();
  const provider = createExchangeProvider(env, db);

  const strategies = new Map<string, IStrategy>([
    ['manual_only', new ManualOnlyStrategy()],
    ['threshold_dip', new ThresholdDipStrategy()],
  ]);

  const engine = new BotEngine(provider, strategies, bus, db, env);
  await engine.initialize();
  const app = await startServer(env, engine, bus, db);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info('Shutting down SpotDeck');
    try {
      await app.close();
    } catch (err) {
      logger.error({ err }, 'Error closing HTTP server during shutdown');
    }
    try {
      await engine.shutdown();
    } catch (err) {
      logger.error({ err }, 'Shutdown could not cancel all orders; they are checked on next start');
    }
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  logger.error({ err }, 'Fatal boot error');
  process.exit(1);
});
