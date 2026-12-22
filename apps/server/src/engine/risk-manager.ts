import type {
  Balance,
  LimitOrderRequest,
  MarketOrderRequest,
  OrderSide,
  PairInfo,
  RuntimeConfig,
  Ticker,
  TriggerSource,
} from '@spotdeck/shared';
import { pairToSlash } from '@spotdeck/shared';
import { Decimal, d, dStr, floorToStep } from '../utils/decimal.js';

const DUPLICATE_SELL_LOCK_MS = 3000;
const MIN_TICKER_AGE_MS = 30_000;

type OrderRequest = MarketOrderRequest | LimitOrderRequest;

export interface RiskContext {
  /** Pairs with a strategy holding or a working strategy entry. */
  exposedPairs?: string[];
  realizedTodayByQuote?: Record<string, string>;
  pairInfo?: PairInfo;
  /** Overrides the ticker staleness threshold (ms). */
  maxTickerAgeMs?: number;
  /** Set when the order closes a position the strategy holds. */
  exit?: {
    /** Stops must get out even when the spread is wide. */
    urgent: boolean;
    /** False when balances could not be refreshed, so they must not shrink the exit. */
    balancesFresh: boolean;
  };
}

export interface RiskCheckResult<T extends OrderRequest = OrderRequest> {
  approved: boolean;
  reasons: string[];
  /** The order with its amount rounded to the exchange step and, for exits, to the balance. */
  order: T;
  /** The position is gone or too small to sell, so retrying cannot succeed. */
  unsellable: boolean;
}

function safeDecimal(value: string | undefined): Decimal | null {
  if (value === undefined || value.trim() === '') {
    return null;
  }
  try {
    const parsed = d(value);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

export function isBelowMinimum(base: Decimal, price: string, info?: PairInfo): boolean {
  const px = safeDecimal(price);
  if (!base.isFinite() || !px || px.lte(0)) {
    return true;
  }
  return (
    floorToStep(base, info?.baseStep).lte(0) ||
    base.lt(info?.minBaseSize ?? '0') ||
    base.mul(px).lt(info?.minQuoteSize ?? '0')
  );
}

export class RiskManager {
  private readonly lastBuyAtByPair = new Map<string, number>();
  private readonly lastSellAt = new Map<string, number>();

  constructor(private config: RuntimeConfig) {}

  updateConfig(config: RuntimeConfig): void {
    this.config = config;
  }

  recordOrder(pair: string, side: OrderSide, source: TriggerSource, now = Date.now()): void {
    if (side === 'buy') {
      this.lastBuyAtByPair.set(pair, now);
    } else {
      this.lastSellAt.set(`${source}:${pair}`, now);
    }
  }

  /** Call once a sell is confirmed closed, so its replacement is not seen as a duplicate. */
  releaseSellLock(pair: string, source: TriggerSource): void {
    this.lastSellAt.delete(`${source}:${pair}`);
  }

  check<T extends OrderRequest>(
    request: T,
    ticker: Ticker,
    balances: Balance[],
    ctx: RiskContext = {},
    now = Date.now(),
  ): RiskCheckResult<T> {
    const reasons: string[] = [];
    const pair = pairToSlash(request.pair);
    const { base, quote } = request.pair;

    if (pairToSlash(ticker.pair) !== pair) {
      reasons.push(`Ticker pair ${ticker.pair} does not match order ${pair}`);
    }

    const bid = safeDecimal(ticker.bid);
    const ask = safeDecimal(ticker.ask);
    const mid = safeDecimal(ticker.mid);
    const spread = safeDecimal(ticker.spreadPct);
    if (!bid || !ask || !mid || !spread || bid.lte(0) || ask.lte(0) || mid.lte(0)) {
      reasons.push(`Invalid ticker prices for ${pair}`);
    } else if (ask.lt(bid) || spread.lt(0)) {
      reasons.push(`Inverted book on ${pair}: ask ${dStr(ask)} < bid ${dStr(bid)}`);
    }

    const tickerTs = Date.parse(ticker.ts);
    const maxAgeMs =
      ctx.maxTickerAgeMs ?? Math.max(MIN_TICKER_AGE_MS, this.config.pollIntervalMs * 6);
    if (!Number.isFinite(tickerTs)) {
      reasons.push(`Invalid ticker timestamp for ${pair}`);
    } else if (now - tickerTs > maxAgeMs) {
      reasons.push(`Stale ticker for ${pair} (${now - tickerTs}ms old, max ${maxAgeMs}ms)`);
    }

    const rawAmount = safeDecimal(request.amount);
    if (!rawAmount || rawAmount.lte(0)) {
      reasons.push(`Invalid order amount: ${request.amount}`);
    }

    const priceDec =
      'limitPrice' in request
        ? safeDecimal(request.limitPrice)
        : request.side === 'buy'
          ? ask
          : bid;
    if (!priceDec || priceDec.lte(0)) {
      reasons.push('Invalid execution price');
    }

    if (reasons.length > 0 || !bid || !ask || !spread || !rawAmount || !priceDec) {
      return {
        approved: false,
        reasons,
        order: request,
        unsellable: false,
      };
    }

    const price = dStr(priceDec);
    const baseBalance = balances.find((b) => b.currency === base);
    const baseAvailable = d(baseBalance?.available ?? '0');

    let amount = rawAmount;
    if (ctx.exit?.balancesFresh) {
      const owned = Decimal.min(amount, baseBalance?.total ?? '0');
      if (isBelowMinimum(owned, ticker.bid, ctx.pairInfo)) {
        return {
          approved: false,
          reasons: ['Nothing left to sell'],
          order: request,
          unsellable: true,
        };
      }
      amount = Decimal.min(amount, baseAvailable);
    }
    amount = floorToStep(
      amount,
      request.amountType === 'base' ? ctx.pairInfo?.baseStep : ctx.pairInfo?.quoteStep,
    );
    const baseAmount = request.amountType === 'base' ? amount : amount.div(priceDec);
    const notional = request.amountType === 'quote' ? amount : amount.mul(priceDec);

    if (isBelowMinimum(baseAmount, price, ctx.pairInfo)) {
      reasons.push(`Order of ${dStr(amount)} is below the exchange minimum or already reserved`);
    }
    if (ctx.pairInfo?.maxBaseSize && baseAmount.gt(ctx.pairInfo.maxBaseSize)) {
      reasons.push(
        `Base amount ${dStr(baseAmount)} exceeds maxBaseSize ${ctx.pairInfo.maxBaseSize}`,
      );
    }
    if (!ctx.exit?.urgent && spread.gt(this.config.maxSpreadPct)) {
      reasons.push(`Spread ${spread.toFixed(3)}% exceeds max ${this.config.maxSpreadPct}%`);
    }
    if (!ctx.exit && notional.gt(this.config.maxOrderQuoteSize)) {
      reasons.push(
        `Notional ${notional.toFixed(2)} exceeds maxOrderQuoteSize ${this.config.maxOrderQuoteSize}`,
      );
    }

    if (request.side === 'buy') {
      const available = d(balances.find((b) => b.currency === quote)?.available ?? '0');
      if (available.lt(notional)) {
        reasons.push(
          `Insufficient ${quote}: need ${notional.toFixed(2)}, have ${available.toFixed(2)}`,
        );
      }
      this.checkEntry(request, pair, ctx, now, reasons);
    } else {
      if (!ctx.exit && baseAvailable.lt(baseAmount)) {
        reasons.push(
          `Insufficient ${base}: need ${baseAmount.toFixed(8)}, have ${baseAvailable.toFixed(8)}`,
        );
      }
      const lastSell = this.lastSellAt.get(`${request.triggerSource}:${pair}`);
      if (lastSell !== undefined && now - lastSell < DUPLICATE_SELL_LOCK_MS) {
        reasons.push(`Duplicate sell on ${pair}`);
      }
    }

    return {
      approved: reasons.length === 0,
      reasons,
      order: { ...request, amount: dStr(amount) },
      unsellable: false,
    };
  }

  private checkEntry(
    order: OrderRequest,
    pair: string,
    ctx: RiskContext,
    now: number,
    reasons: string[],
  ): void {
    const lastBuy = this.lastBuyAtByPair.get(pair);
    if (lastBuy !== undefined && now - lastBuy < this.config.cooldownSeconds * 1000) {
      reasons.push(`Cooldown active on ${pair} (${this.config.cooldownSeconds}s)`);
    }

    const { quote, base } = order.pair;
    const maxLoss = d(this.config.maxDailyLossQuote);
    const realized = d(ctx.realizedTodayByQuote?.[quote] ?? '0');
    if (maxLoss.gt(0) && realized.lte(maxLoss.neg())) {
      reasons.push(`Daily loss limit reached: ${realized.toFixed(2)} ${quote}`);
    }

    if (order.triggerSource !== 'strategy') {
      return;
    }
    const exposed = ctx.exposedPairs ?? [];
    if (exposed.includes(pair)) {
      reasons.push(`Already exposed to ${pair}`);
    }
    if (exposed.length >= this.config.maxOpenPositions) {
      reasons.push(`Max open positions reached (${this.config.maxOpenPositions})`);
    }
    const sameBase = exposed.find((p) => p !== pair && p.split('/')[0] === base);
    if (this.config.preventDuplicateBaseAsset && sameBase) {
      reasons.push(`Already exposed to ${base} through ${sameBase}`);
    }
  }
}
