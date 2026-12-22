import { Decimal } from 'decimal.js';

Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_UP });

export { Decimal };

export function d(value: string | number | Decimal): Decimal {
  return value instanceof Decimal ? value : new Decimal(value);
}

export function dStr(value: string | number | Decimal): string {
  return d(value).toFixed();
}

export function midPrice(bid: string | Decimal, ask: string | Decimal): Decimal {
  return d(bid).plus(d(ask)).div(2);
}

export function spreadPct(bid: string | Decimal, ask: string | Decimal): Decimal {
  const mid = midPrice(bid, ask);
  if (mid.isZero()) {
    return new Decimal(0);
  }
  return d(ask).minus(d(bid)).div(mid).mul(100);
}

/** Largest multiple of `step` not above `value`. */
export function floorToStep(value: string | Decimal, step: string | undefined): Decimal {
  return toStep(value, step, Decimal.ROUND_DOWN);
}

/** Smallest multiple of `step` not below `value`. */
export function ceilToStep(value: string | Decimal, step: string | undefined): Decimal {
  return toStep(value, step, Decimal.ROUND_UP);
}

function toStep(
  value: string | Decimal,
  step: string | undefined,
  rounding: Decimal.Rounding,
): Decimal {
  if (!step || d(step).lte(0)) {
    return d(value);
  }
  return d(value).div(step).toDecimalPlaces(0, rounding).mul(step);
}
