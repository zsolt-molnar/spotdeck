import type { Env } from '../config/env.js';
import type { IExchangeProvider } from '../core/exchange.interface.js';
import { PaperExchangeProvider, type PaperStateStore } from './paper/paper.provider.js';
import { RevolutXProvider } from './revolut-x/revolut-x.provider.js';

export function createExchangeProvider(env: Env, store?: PaperStateStore): IExchangeProvider {
  const revolut = new RevolutXProvider(env);
  if (env.DRY_RUN) {
    return new PaperExchangeProvider(revolut, { store });
  }
  return revolut;
}
