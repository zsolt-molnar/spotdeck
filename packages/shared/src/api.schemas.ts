import { z } from 'zod';
import type { RuntimeConfig } from './domain.js';

export const orderSideSchema = z.enum(['buy', 'sell']);
export const amountTypeSchema = z.enum(['base', 'quote']);
export const orderTypeSchema = z.enum(['market', 'limit']);
export const executionModeSchema = z.enum(['maker_prefer', 'market_only']);
export const engineControlSchema = z.enum(['start', 'pause', 'stop']);
export const strategyIdSchema = z.enum(['manual_only', 'threshold_dip']);

export const decimalString = z.string().regex(/^\d+(\.\d+)?$/, 'must be a non-negative decimal');
const positiveDecimalString = decimalString.refine((v) => /[1-9]/.test(v), 'must be above 0');
const assetCode = z
  .string()
  .regex(/^[A-Za-z0-9]+$/, 'must be an alphanumeric asset code')
  .transform((v) => v.toUpperCase());
export const pairStringSchema = z
  .string()
  .regex(/^[A-Za-z0-9]+[/-][A-Za-z0-9]+$/, 'must look like BTC/USD')
  .transform((v) => v.replace('-', '/').toUpperCase());
const pairString = pairStringSchema;

/** The only quote currency SpotDeck lists, watches and accepts orders in. */
export const TRADING_QUOTE = 'USD';

export function isTradablePair(pair: string): boolean {
  return pair.endsWith(`/${TRADING_QUOTE}`);
}

export const tradablePairSchema = pairStringSchema.refine(isTradablePair, {
  message: `must be quoted in ${TRADING_QUOTE}`,
});

export const symbolPairSchema = z.object({
  base: assetCode,
  quote: assetCode,
});

const manualOrderFields = {
  pair: pairString.optional(),
  base: assetCode.optional(),
  quote: assetCode.optional(),
  side: orderSideSchema,
  amountType: amountTypeSchema,
  amount: positiveDecimalString,
  /** Required by the server when it runs in live mode. */
  confirmLiveTrading: z.boolean().optional(),
};

export const marketOrderBodySchema = z.object(manualOrderFields);

export const limitOrderBodySchema = z.object({
  ...manualOrderFields,
  limitPrice: positiveDecimalString,
  postOnly: z.boolean().default(true),
});

export const engineControlBodySchema = z.object({
  action: engineControlSchema,
  confirmLiveTrading: z.boolean().optional(),
});

/** Shorter maker timeouts would cancel most orders before they can fill at the default poll rate. */
export const MIN_MAKER_TIMEOUT_SEC = 10;
/** Upper bound for the `maxSpreadPct` risk gate. */
export const MAX_SPREAD_PCT_LIMIT = '5';

const strategyParamFields = z.object({
  executionMode: executionModeSchema.default('maker_prefer'),
  lookbackMinutes: z.number().int().min(1).max(1440).default(60),
  dipPct: positiveDecimalString.default('2.0'),
  reboundConfirmPct: positiveDecimalString.default('0.30'),
  takeProfitPct: positiveDecimalString.default('1.1'),
  trailDropPct: positiveDecimalString.default('0.25'),
  stopLossPct: decimalString.default('2.5'),
  maxHoldMinutes: z.number().int().min(0).default(0),
  estimatedTakerFeeBps: decimalString.default('9'),
  makerEntryTimeoutSec: z.number().int().min(MIN_MAKER_TIMEOUT_SEC).default(40),
  makerExitTimeoutSec: z.number().int().min(MIN_MAKER_TIMEOUT_SEC).default(25),
});

/** Percentages are compared as numbers here only to validate bounds, never to price orders. */
export const strategyParamsSchema = strategyParamFields.superRefine((p, ctx) => {
  const issue = (path: string, message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  if (Number(p.dipPct) < 0.25) {
    issue('dipPct', 'must be at least 0.25');
  }
  if (Number(p.reboundConfirmPct) >= Number(p.dipPct)) {
    issue('reboundConfirmPct', 'must be smaller than dipPct');
  }
  for (const key of ['dipPct', 'trailDropPct', 'stopLossPct'] as const) {
    if (Number(p[key]) >= 100) {
      issue(key, 'must be below 100');
    }
  }
  if (Number(p.estimatedTakerFeeBps) >= 1000) {
    issue('estimatedTakerFeeBps', 'must be below 1000');
  }
});

export const DEFAULT_STRATEGY_PARAMS = strategyParamsSchema.parse({});

/** One quote currency, so P&L and the daily loss limit share a single unit by default. */
export const DEFAULT_WATCH_PAIRS = ['BTC/USD', 'ETH/USD', 'SOL/USD'] as const;

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  dryRun: true,
  strategyId: 'threshold_dip',
  activePair: 'BTC/USD',
  watchPairs: [...DEFAULT_WATCH_PAIRS],
  maxOrderQuoteSize: '100',
  maxSpreadPct: '0.25',
  cooldownSeconds: 60,
  pollIntervalMs: 5000,
  maxOpenPositions: 3,
  maxDailyLossQuote: '50',
  preventDuplicateBaseAsset: true,
  strategyParams: DEFAULT_STRATEGY_PARAMS,
};

export const strategyParamsPatchSchema = z.object({
  executionMode: executionModeSchema.optional(),
  lookbackMinutes: z.number().int().optional(),
  dipPct: decimalString.optional(),
  reboundConfirmPct: decimalString.optional(),
  takeProfitPct: decimalString.optional(),
  trailDropPct: decimalString.optional(),
  stopLossPct: decimalString.optional(),
  maxHoldMinutes: z.number().int().optional(),
  estimatedTakerFeeBps: decimalString.optional(),
  makerEntryTimeoutSec: z.number().int().optional(),
  makerExitTimeoutSec: z.number().int().optional(),
});

export const runtimeConfigBodySchema = z.object({
  dryRun: z.boolean().optional(),
  strategyId: strategyIdSchema.optional(),
  activePair: tradablePairSchema.optional(),
  watchPairs: z.array(tradablePairSchema).min(1).optional(),
  maxOrderQuoteSize: positiveDecimalString.optional(),
  maxSpreadPct: positiveDecimalString
    .refine((v) => Number(v) <= Number(MAX_SPREAD_PCT_LIMIT), {
      message: `must be at most ${MAX_SPREAD_PCT_LIMIT}`,
    })
    .optional(),
  cooldownSeconds: z.number().int().min(0).optional(),
  pollIntervalMs: z.number().int().min(1000).optional(),
  maxOpenPositions: z.number().int().min(1).optional(),
  maxDailyLossQuote: decimalString.optional(),
  preventDuplicateBaseAsset: z.boolean().optional(),
  strategyParams: strategyParamsPatchSchema.optional(),
});

export const tickerQuerySchema = z.object({
  pair: pairString.optional(),
});

export const ordersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

export const ticksQuerySchema = z.object({
  pair: pairString.optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
});

export const healthResponseSchema = z.object({
  app: z.literal('spotdeck'),
  ok: z.literal(true),
  uptime: z.number(),
});

export type MarketOrderBody = z.input<typeof marketOrderBodySchema>;
export type LimitOrderBody = z.input<typeof limitOrderBodySchema>;
export type EngineControlBody = z.infer<typeof engineControlBodySchema>;
export type RuntimeConfigBody = z.infer<typeof runtimeConfigBodySchema>;
