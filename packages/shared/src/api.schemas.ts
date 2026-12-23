import { z } from 'zod';
import type {
  DailyMaTrendParams,
  DailyTrendBreakoutParams,
  MarketRegimeSnapshot,
  RuntimeConfig,
  StrategyName,
  SwingPullbackParams,
} from './domain.js';

export const orderTypeSchema = z.enum(['market', 'limit']);
export const executionModeSchema = z.enum(['maker_prefer', 'market_only']);
export const engineControlSchema = z.enum(['start', 'pause', 'stop']);
export const candleTimeframeSchema = z.enum(['4h', '1d']);
export const strategyNameSchema = z.enum([
  'daily_trend_breakout',
  'daily_ma_trend',
  'swing_pullback',
]);
export const maTrendModeSchema = z.enum(['ema_cross', 'price_vs_sma']);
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
const MAX_ATR_MULTIPLE = 20;

const commonExecutionFields = {
  executionMode: executionModeSchema.default('maker_prefer'),
  estimatedTakerFeeBps: decimalString.default('9'),
  makerEntryTimeoutSec: z.number().int().min(MIN_MAKER_TIMEOUT_SEC).default(40),
  makerExitTimeoutSec: z.number().int().min(MIN_MAKER_TIMEOUT_SEC).default(25),
};

function addIssue(ctx: z.RefinementCtx, path: string, message: string): void {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
}

function refineFeeBps(p: { estimatedTakerFeeBps: string }, ctx: z.RefinementCtx): void {
  if (Number(p.estimatedTakerFeeBps) >= 1000) {
    addIssue(ctx, 'estimatedTakerFeeBps', 'must be below 1000');
  }
}

const dailyTrendBreakoutParamFields = z.object({
  ...commonExecutionFields,
  breakoutDays: z.number().int().min(2).max(200).default(20),
  atrPeriod: z.number().int().min(2).max(100).default(14),
  atrExitMultiple: positiveDecimalString.default('3.0'),
  hardStopPct: decimalString.default('0'),
});

/** Bounds are checked as numbers here only for validation, never to price orders. */
export const dailyTrendBreakoutParamsSchema = dailyTrendBreakoutParamFields.superRefine(
  (p, ctx) => {
    if (Number(p.atrExitMultiple) > MAX_ATR_MULTIPLE) {
      addIssue(ctx, 'atrExitMultiple', `must be at most ${MAX_ATR_MULTIPLE}`);
    }
    if (Number(p.hardStopPct) >= 100) {
      addIssue(ctx, 'hardStopPct', 'must be below 100');
    }
    refineFeeBps(p, ctx);
  },
);

const dailyMaTrendParamFields = z.object({
  ...commonExecutionFields,
  mode: maTrendModeSchema.default('ema_cross'),
  fastPeriod: z.number().int().min(2).max(200).default(20),
  slowPeriod: z.number().int().min(3).max(400).default(50),
  confirmCloses: z.number().int().min(1).max(10).default(1),
  atrStopMultiple: decimalString.default('0'),
});

export const dailyMaTrendParamsSchema = dailyMaTrendParamFields.superRefine((p, ctx) => {
  if (p.mode === 'ema_cross' && p.fastPeriod >= p.slowPeriod) {
    addIssue(ctx, 'fastPeriod', 'must be smaller than slowPeriod');
  }
  if (Number(p.atrStopMultiple) > MAX_ATR_MULTIPLE) {
    addIssue(ctx, 'atrStopMultiple', `must be at most ${MAX_ATR_MULTIPLE}`);
  }
  refineFeeBps(p, ctx);
});

const swingPullbackParamFields = z.object({
  ...commonExecutionFields,
  trendEmaDays: z.number().int().min(5).max(300).default(50),
  atrPeriod: z.number().int().min(2).max(100).default(14),
  pullbackAtrMultiple: positiveDecimalString.default('2.0'),
  stopAtrMultiple: positiveDecimalString.default('1.2'),
  targetAtrMultiple: positiveDecimalString.default('2.5'),
  maxHoldHours: z.number().int().min(0).max(720).default(72),
});

export const swingPullbackParamsSchema = swingPullbackParamFields.superRefine((p, ctx) => {
  for (const key of ['pullbackAtrMultiple', 'stopAtrMultiple', 'targetAtrMultiple'] as const) {
    if (Number(p[key]) > MAX_ATR_MULTIPLE) {
      addIssue(ctx, key, `must be at most ${MAX_ATR_MULTIPLE}`);
    }
  }
  refineFeeBps(p, ctx);
});

export const strategyParamsSchema = dailyTrendBreakoutParamsSchema;

export const DEFAULT_DAILY_TREND_BREAKOUT_PARAMS: DailyTrendBreakoutParams =
  dailyTrendBreakoutParamsSchema.parse({});
export const DEFAULT_DAILY_MA_TREND_PARAMS: DailyMaTrendParams = dailyMaTrendParamsSchema.parse({});
export const DEFAULT_SWING_PULLBACK_PARAMS: SwingPullbackParams = swingPullbackParamsSchema.parse(
  {},
);
export const DEFAULT_STRATEGY_PARAMS = DEFAULT_DAILY_TREND_BREAKOUT_PARAMS;

export const DEFAULT_PARAMS_BY_STRATEGY = {
  daily_trend_breakout: DEFAULT_DAILY_TREND_BREAKOUT_PARAMS,
  daily_ma_trend: DEFAULT_DAILY_MA_TREND_PARAMS,
  swing_pullback: DEFAULT_SWING_PULLBACK_PARAMS,
} as const;

export function strategyParamsSchemaFor(strategyName: StrategyName) {
  switch (strategyName) {
    case 'daily_trend_breakout':
      return dailyTrendBreakoutParamsSchema;
    case 'daily_ma_trend':
      return dailyMaTrendParamsSchema;
    case 'swing_pullback':
      return swingPullbackParamsSchema;
  }
}

export const DEFAULT_WATCH_PAIRS = ['BTC/USD', 'ETH/USD', 'SOL/USD'] as const;

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  dryRun: true,
  strategyId: 'daily_trend_breakout',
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
  estimatedTakerFeeBps: decimalString.optional(),
  makerEntryTimeoutSec: z.number().int().optional(),
  makerExitTimeoutSec: z.number().int().optional(),
  breakoutDays: z.number().int().optional(),
  atrPeriod: z.number().int().optional(),
  atrExitMultiple: decimalString.optional(),
  hardStopPct: decimalString.optional(),
  mode: maTrendModeSchema.optional(),
  fastPeriod: z.number().int().optional(),
  slowPeriod: z.number().int().optional(),
  confirmCloses: z.number().int().optional(),
  atrStopMultiple: decimalString.optional(),
  trendEmaDays: z.number().int().optional(),
  pullbackAtrMultiple: decimalString.optional(),
  stopAtrMultiple: decimalString.optional(),
  targetAtrMultiple: decimalString.optional(),
  maxHoldHours: z.number().int().optional(),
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
  'standard_20d',
  'slow_40d',
  'ema_20_50',
  'sma_50_filter',
  'deep_swing_4h',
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
