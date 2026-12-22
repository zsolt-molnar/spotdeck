import { z } from 'zod';
import type {
  BearCapitulationParams,
  BullMomentumParams,
  MarketRegimeSnapshot,
  RuntimeConfig,
  StrategyName,
  ThresholdDipParams,
} from './domain.js';

export const orderTypeSchema = z.enum(['market', 'limit']);
export const executionModeSchema = z.enum(['maker_prefer', 'market_only']);
export const engineControlSchema = z.enum(['start', 'pause', 'stop']);
export const strategyNameSchema = z.enum(['threshold_dip', 'bull_momentum', 'bear_capitulation']);
export const decimalString = z.string().regex(/^\d+(\.\d+)?$/, 'must be a non-negative decimal');
export const signedDecimalString = z.string().regex(/^-?\d+(\.\d+)?$/, 'must be a decimal');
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

export const closePositionBodySchema = z.object({
  pair: tradablePairSchema,
  /** Required by the server when it runs in live mode. */
  confirmLiveTrading: z.boolean().optional(),
});

export const engineControlBodySchema = z.object({
  action: engineControlSchema,
  confirmLiveTrading: z.boolean().optional(),
});

/** Shorter maker timeouts would cancel most orders before they can fill at the default poll rate. */
export const MIN_MAKER_TIMEOUT_SEC = 10;
/** Upper bound for the `maxSpreadPct` risk gate. */
export const MAX_SPREAD_PCT_LIMIT = '5';

const commonExecutionFields = {
  executionMode: executionModeSchema.default('maker_prefer'),
  estimatedTakerFeeBps: decimalString.default('9'),
  makerEntryTimeoutSec: z.number().int().min(MIN_MAKER_TIMEOUT_SEC).default(40),
  makerExitTimeoutSec: z.number().int().min(MIN_MAKER_TIMEOUT_SEC).default(25),
};

function addIssue(ctx: z.RefinementCtx, path: string, message: string): void {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
}

function refineCommonExitBounds(
  p: { trailDropPct: string; stopLossPct: string; estimatedTakerFeeBps: string },
  ctx: z.RefinementCtx,
): void {
  for (const key of ['trailDropPct', 'stopLossPct'] as const) {
    if (Number(p[key]) >= 100) {
      addIssue(ctx, key, 'must be below 100');
    }
  }
  if (Number(p.estimatedTakerFeeBps) >= 1000) {
    addIssue(ctx, 'estimatedTakerFeeBps', 'must be below 1000');
  }
}

const thresholdDipParamFields = z.object({
  ...commonExecutionFields,
  lookbackMinutes: z.number().int().min(1).max(1440).default(60),
  dipPct: positiveDecimalString.default('2.0'),
  reboundConfirmPct: positiveDecimalString.default('0.30'),
  takeProfitPct: positiveDecimalString.default('1.1'),
  trailDropPct: positiveDecimalString.default('0.25'),
  stopLossPct: decimalString.default('2.5'),
  maxHoldMinutes: z.number().int().min(0).default(0),
});

/** Percentages are compared as numbers here only to validate bounds, never to price orders. */
export const thresholdDipParamsSchema = thresholdDipParamFields.superRefine((p, ctx) => {
  if (Number(p.dipPct) < 0.25) {
    addIssue(ctx, 'dipPct', 'must be at least 0.25');
  }
  if (Number(p.dipPct) >= 100) {
    addIssue(ctx, 'dipPct', 'must be below 100');
  }
  if (Number(p.reboundConfirmPct) >= Number(p.dipPct)) {
    addIssue(ctx, 'reboundConfirmPct', 'must be smaller than dipPct');
  }
  refineCommonExitBounds(p, ctx);
});

const bullMomentumParamFields = z.object({
  ...commonExecutionFields,
  fastEmaTicks: z.number().int().min(2).max(500).default(12),
  slowEmaTicks: z.number().int().min(3).max(2000).default(36),
  breakoutLookbackMinutes: z.number().int().min(1).max(1440).default(30),
  breakoutBufferPct: decimalString.default('0.15'),
  takeProfitPct: positiveDecimalString.default('1.5'),
  trailDropPct: positiveDecimalString.default('0.45'),
  stopLossPct: decimalString.default('2.0'),
  maxHoldMinutes: z.number().int().min(0).default(0),
});

export const bullMomentumParamsSchema = bullMomentumParamFields.superRefine((p, ctx) => {
  if (p.fastEmaTicks >= p.slowEmaTicks) {
    addIssue(ctx, 'fastEmaTicks', 'must be smaller than slowEmaTicks');
  }
  if (Number(p.breakoutBufferPct) >= 100) {
    addIssue(ctx, 'breakoutBufferPct', 'must be below 100');
  }
  refineCommonExitBounds(p, ctx);
});

const bearCapitulationParamFields = z.object({
  ...commonExecutionFields,
  lookbackMinutes: z.number().int().min(1).max(1440).default(120),
  flushDropPct: positiveDecimalString.default('4.0'),
  stabilizeTicks: z.number().int().min(1).max(100).default(4),
  reboundConfirmPct: positiveDecimalString.default('0.50'),
  takeProfitPct: positiveDecimalString.default('1.4'),
  trailDropPct: positiveDecimalString.default('0.30'),
  stopLossPct: decimalString.default('2.2'),
  /** Mandatory anti-baghold time-stop in bearish regimes. */
  maxHoldMinutes: z.number().int().min(1).default(90),
});

export const bearCapitulationParamsSchema = bearCapitulationParamFields.superRefine((p, ctx) => {
  if (Number(p.flushDropPct) < 0.25) {
    addIssue(ctx, 'flushDropPct', 'must be at least 0.25');
  }
  if (Number(p.flushDropPct) >= 100) {
    addIssue(ctx, 'flushDropPct', 'must be below 100');
  }
  if (Number(p.reboundConfirmPct) >= Number(p.flushDropPct)) {
    addIssue(ctx, 'reboundConfirmPct', 'must be smaller than flushDropPct');
  }
  refineCommonExitBounds(p, ctx);
});

export const strategyParamsSchema = thresholdDipParamsSchema;

export const DEFAULT_THRESHOLD_DIP_PARAMS: ThresholdDipParams = thresholdDipParamsSchema.parse({});
export const DEFAULT_BULL_MOMENTUM_PARAMS: BullMomentumParams = bullMomentumParamsSchema.parse({});
export const DEFAULT_BEAR_CAPITULATION_PARAMS: BearCapitulationParams =
  bearCapitulationParamsSchema.parse({});
export const DEFAULT_STRATEGY_PARAMS = DEFAULT_THRESHOLD_DIP_PARAMS;

export const DEFAULT_PARAMS_BY_STRATEGY = {
  threshold_dip: DEFAULT_THRESHOLD_DIP_PARAMS,
  bull_momentum: DEFAULT_BULL_MOMENTUM_PARAMS,
  bear_capitulation: DEFAULT_BEAR_CAPITULATION_PARAMS,
} as const;

export function strategyParamsSchemaFor(strategyName: StrategyName) {
  switch (strategyName) {
    case 'threshold_dip':
      return thresholdDipParamsSchema;
    case 'bull_momentum':
      return bullMomentumParamsSchema;
    case 'bear_capitulation':
      return bearCapitulationParamsSchema;
  }
}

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
  strategyParams: DEFAULT_STRATEGY_PARAMS,
};

export const strategyParamsPatchSchema = z.object({
  executionMode: executionModeSchema.optional(),
  lookbackMinutes: z.number().int().optional(),
  dipPct: decimalString.optional(),
  reboundConfirmPct: decimalString.optional(),
  fastEmaTicks: z.number().int().optional(),
  slowEmaTicks: z.number().int().optional(),
  breakoutLookbackMinutes: z.number().int().optional(),
  breakoutBufferPct: decimalString.optional(),
  flushDropPct: decimalString.optional(),
  stabilizeTicks: z.number().int().optional(),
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
  strategyId: strategyNameSchema.optional(),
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

export const marketRegimeQuerySchema = z.object({
  pair: tradablePairSchema.optional(),
});

export const marketRegimeSchema = z.enum(['bullish', 'choppy', 'bearish_flush', 'low_vol']);

export const presetKeySchema = z.enum([
  'smoke_test',
  'choppy_range',
  'balanced_24h',
  'bull_breakout',
  'bull_pullback',
  'deep_flush',
  'defensive_bounce',
]);

export const marketRegimeSnapshotSchema: z.ZodType<
  MarketRegimeSnapshot,
  z.ZodTypeDef,
  MarketRegimeSnapshot
> = z.object({
  pair: symbolPairSchema,
  regime: marketRegimeSchema,
  recommendedStrategy: strategyNameSchema,
  recommendedPreset: presetKeySchema,
  metrics: z.object({
    change24hPct: signedDecimalString,
    range24hPct: decimalString,
    drawdownFrom24hHighPct: decimalString,
    ema20VsEma50Pct: signedDecimalString,
    slope6hPct: signedDecimalString,
  }),
  summary: z.string().min(1),
  fetchedAt: z.string().datetime(),
  candleCount: z.number().int().min(0),
});

export const healthResponseSchema = z.object({
  app: z.literal('spotdeck'),
  ok: z.literal(true),
  uptime: z.number(),
});

export type ClosePositionBody = z.infer<typeof closePositionBodySchema>;
export type EngineControlBody = z.infer<typeof engineControlBodySchema>;
export type RuntimeConfigBody = z.infer<typeof runtimeConfigBodySchema>;
