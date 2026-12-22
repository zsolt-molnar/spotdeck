import { describe, expect, it } from 'vitest';
import {
  formatAmount,
  formatPct,
  formatPnl,
  formatPrice,
  formatSignedPct,
  pnlColor,
  priceDecimals,
  toDecimal,
} from '../src/utils/format';

describe('web format helpers', () => {
  it('parses valid decimals and rejects empty or non-finite inputs', () => {
    expect(toDecimal('123.45')?.toFixed(2)).toBe('123.45');
    expect(toDecimal('')).toBeNull();
    expect(toDecimal(undefined)).toBeNull();
    expect(toDecimal('NaN')).toBeNull();
    expect(toDecimal('Infinity')).toBeNull();
    expect(toDecimal('abc')).toBeNull();
  });

  it('formats prices with adaptive decimals and thousands separators', () => {
    expect(priceDecimals('45030.36')).toBe(2);
    expect(priceDecimals('56.956')).toBe(3);
    expect(priceDecimals('0.0012345')).toBe(7);
    expect(formatPrice('45030.36123456789')).toBe('45,030.36');
    expect(formatPrice('56.9564')).toBe('56.956');
    expect(formatPrice(undefined)).toBe('—');
  });

  it('formats fiat vs crypto amounts without 28-digit noise', () => {
    expect(formatAmount('12345.67890123456789', 'USD')).toBe('12,345.68');
    expect(formatAmount('1.234567891234', 'ETH')).toBe('1.234568');
    expect(formatAmount('0.000123456789', 'BTC')).toBe('0.00012346');
    expect(formatAmount(undefined, 'USD')).toBe('—');
  });

  it('formats percentages, signed P&L, and colors cleanly', () => {
    expect(formatPct('0.123456789')).toBe('0.123%');
    expect(formatSignedPct('1.567')).toBe('+1.57%');
    expect(formatSignedPct('-0.4')).toBe('-0.40%');
    expect(formatPnl('0.012345', 'USD')).toBe('+0.0123 USD');
    expect(formatPnl('-12.345', 'USD')).toBe('-12.35 USD');
    expect(formatPnl('0', 'USD')).toBe('0.00 USD');
    expect(pnlColor('1')).toBe('text-emerald-400');
    expect(pnlColor('-1')).toBe('text-rose-400');
    expect(pnlColor('0')).toBe('text-zinc-400');
  });
});
