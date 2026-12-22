import type { OrderResult } from '@spotdeck/shared';
import { type Decimal, d } from './decimal.js';

/** The order fee converted to quote currency. */
export function feeInQuote(order: OrderResult): Decimal {
  const fee = d(order.feeAmount ?? '0');
  const base = order.pair.split('/')[0];
  return order.feeCurrency === base ? fee.mul(order.averageFillPrice ?? '0') : fee;
}

function notional(order: OrderResult): Decimal {
  return d(order.executedBaseAmount ?? '0').mul(order.averageFillPrice ?? '0');
}

/** Total quote cost of a buy, fees included. */
export function quoteSpent(order: OrderResult): Decimal {
  return notional(order).plus(feeInQuote(order));
}

/** Quote kept from a sell after fees. */
export function quoteReceived(order: OrderResult): Decimal {
  return notional(order).minus(feeInQuote(order));
}
