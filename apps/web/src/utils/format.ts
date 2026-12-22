import { TRADING_QUOTE } from '@spotdeck/shared';
import { Decimal } from 'decimal.js';

/** Null for empty or partly typed input, so callers can show a placeholder. */
export function toDecimal(value: string | number | null | undefined): Decimal | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  try {
    const parsed = new Decimal(value);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

function group(fixed: string): string {
  const [whole = '0', fraction] = fixed.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ',');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}

export function formatPct(value: string | undefined, decimals = 3): string {
  const parsed = toDecimal(value);
  return parsed ? `${parsed.toFixed(decimals)}%` : '—';
}

export function formatSignedPct(value: string | undefined): string {
  const parsed = toDecimal(value);
  return parsed ? `${parsed.gte(0) ? '+' : ''}${parsed.toFixed(2)}%` : '—';
}

/** Decimals that keep the price tick visible: 45,030.36, 56.956, 0.0012345. */
export function priceDecimals(value: string | undefined): number {
  const abs = toDecimal(value)?.abs();
  if (!abs || abs.gte(1000)) {
    return 2;
  }
  return abs.gte(1) || abs.isZero() ? 3 : Math.min(10, 4 - abs.e);
}

export function formatPrice(value: string | undefined): string {
  const parsed = toDecimal(value);
  return parsed ? group(parsed.toFixed(priceDecimals(value))) : '—';
}

/** USD with 2 decimals; crypto with 6, or 8 below one unit, without trailing zeros. */
export function formatAmount(value: string | undefined, currency: string): string {
  const parsed = toDecimal(value);
  if (!parsed) {
    return '—';
  }
  if (currency === TRADING_QUOTE) {
    return group(parsed.toFixed(2));
  }
  return group(parsed.toDecimalPlaces(parsed.abs().gte(1) ? 6 : 8).toFixed());
}

export function formatPnl(value: string | undefined, currency: string): string {
  const parsed = toDecimal(value);
  if (!parsed) {
    return '—';
  }
  // Small scalps would round to 0.00.
  const decimals = parsed.isZero() || parsed.abs().gte(1) ? 2 : 4;
  return `${parsed.gt(0) ? '+' : ''}${parsed.toFixed(decimals)} ${currency}`;
}

export function pnlColor(value: string | undefined): string {
  const parsed = toDecimal(value);
  if (!parsed || parsed.isZero()) {
    return 'text-zinc-400';
  }
  return parsed.gt(0) ? 'text-emerald-400' : 'text-rose-400';
}
