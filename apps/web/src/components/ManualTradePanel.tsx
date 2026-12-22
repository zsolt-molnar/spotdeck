import type { Balance, BotState, Ticker } from '@spotdeck/shared';
import { Decimal } from 'decimal.js';
import { useEffect, useState } from 'react';
import { usePlaceOrder } from '../hooks/useBotApi';
import { formatAmount, formatPrice, toDecimal } from '../utils/format';
import { useLiveConfirm } from './LiveConfirm';

interface Props {
  state?: BotState;
  ticker?: Ticker | null;
  balances?: Balance[];
}

export function ManualTradePanel({ state, ticker, balances }: Props) {
  const order = usePlaceOrder();
  const { guard, modal } = useLiveConfirm(state);
  const [orderType, setOrderType] = useState<'market' | 'limit'>('market');
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [amountType, setAmountType] = useState<'quote' | 'base'>('quote');
  const [amount, setAmount] = useState('50');
  const [limitPrice, setLimitPrice] = useState('');

  const pair = state?.config.activePair ?? 'BTC/USD';
  const [base = '', quote = ''] = pair.split('/');
  // biome-ignore lint/correctness/useExhaustiveDependencies: a price for one pair is wrong for another
  useEffect(() => setLimitPrice(''), [pair]);

  const isLimit = orderType === 'limit';
  const maxQuote = toDecimal(state?.config.maxOrderQuoteSize) ?? new Decimal(100);
  const spreadWarn =
    ticker && toDecimal(ticker.spreadPct)?.gt(toDecimal(state?.config.maxSpreadPct) ?? '0.25');
  const available = (currency: string) =>
    toDecimal(balances?.find((b) => b.currency === currency)?.available) ?? new Decimal(0);

  const price = toDecimal(isLimit ? limitPrice : side === 'buy' ? ticker?.ask : ticker?.bid);
  const size = toDecimal(amount);
  const estimate =
    price?.gt(0) && size
      ? amountType === 'quote'
        ? { base: size.div(price), quote: size }
        : { base: size, quote: size.mul(price) }
      : null;
  const wouldCross =
    isLimit && ticker && price && (side === 'buy' ? price.gte(ticker.ask) : price.lte(ticker.bid));
  const valid = size?.gt(0) && (!isLimit || price?.gt(0));

  const applyPct = (pct: number) => {
    if (!price?.gt(0)) {
      return;
    }
    const owned = side === 'buy' ? available(quote) : available(base).mul(price);
    const quoteSize = Decimal.min(owned, maxQuote).mul(pct).div(100);
    setAmount(
      amountType === 'quote'
        ? quoteSize.toFixed(2, Decimal.ROUND_DOWN)
        : quoteSize.div(price).toDecimalPlaces(8, Decimal.ROUND_DOWN).toFixed(),
    );
  };

  const submit = () =>
    guard(`Place live ${orderType} ${side} on ${pair}?`, () =>
      order.mutate({
        pair,
        side,
        amountType,
        amount,
        limitPrice: isLimit ? limitPrice : undefined,
        confirmLiveTrading: state?.mode === 'live' || undefined,
      }),
    );

  return (
    <section className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-zinc-400">
        Manual Trade
      </h2>
      <div className="mb-3 grid grid-cols-2 gap-1 rounded bg-zinc-950 p-1">
        {(['market', 'limit'] as const).map((t) => (
          <button
            key={t}
            type="button"
            className={`rounded py-1.5 font-mono text-[11px] uppercase ${
              orderType === t ? 'bg-slate-700 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
            }`}
            onClick={() => setOrderType(t)}
          >
            {t === 'market' ? 'Market' : 'Limit (post-only 0%)'}
          </button>
        ))}
      </div>
      <div className="mb-3 flex gap-2">
        {(['buy', 'sell'] as const).map((s) => (
          <button
            key={s}
            type="button"
            className={`flex-1 rounded py-2 text-sm font-semibold uppercase ${
              side === s
                ? s === 'buy'
                  ? 'bg-emerald-600 text-white'
                  : 'bg-rose-600 text-white'
                : 'bg-slate-800 text-zinc-400'
            }`}
            onClick={() => setSide(s)}
          >
            {s}
          </button>
        ))}
      </div>
      {isLimit && (
        <div className="mb-3">
          <label className="block text-xs text-zinc-500">
            Limit price ({quote})
            <input
              className="mt-1 w-full rounded border border-slate-700 bg-zinc-950 px-3 py-2 font-mono text-sm text-zinc-200"
              inputMode="decimal"
              value={limitPrice}
              onChange={(e) => setLimitPrice(e.target.value)}
            />
          </label>
          <div className="mt-2 flex gap-2">
            {(['bid', 'ask'] as const).map((level) => (
              <button
                key={level}
                type="button"
                disabled={!ticker}
                className="rounded bg-slate-800 px-2 py-1 font-mono text-xs text-zinc-300 enabled:hover:bg-slate-700 disabled:opacity-40"
                onClick={() => ticker && setLimitPrice(ticker[level])}
              >
                Best {level === 'bid' ? 'Bid' : 'Ask'} {formatPrice(ticker?.[level])}
              </button>
            ))}
          </div>
          {wouldCross && (
            <p className="mt-2 text-xs text-amber-400">
              This price crosses the book, so a post-only order will be rejected.
            </p>
          )}
        </div>
      )}
      <div className="mb-2 flex gap-2">
        {(['quote', 'base'] as const).map((t) => (
          <button
            key={t}
            type="button"
            className={`rounded px-3 py-1 font-mono text-xs uppercase ${
              amountType === t ? 'bg-sky-600/30 text-sky-300' : 'bg-slate-800 text-zinc-500'
            }`}
            onClick={() => setAmountType(t)}
          >
            {t === 'quote' ? quote : base}
          </button>
        ))}
      </div>
      <input
        aria-label="Amount"
        className="mb-2 w-full rounded border border-slate-700 bg-zinc-950 px-3 py-2 font-mono text-sm"
        inputMode="decimal"
        value={amount}
        onChange={(e) => setAmount(e.target.value)}
      />
      <div className="mb-3 flex gap-2">
        {[25, 50, 100].map((p) => (
          <button
            key={p}
            type="button"
            className="rounded bg-slate-800 px-2 py-1 font-mono text-xs text-zinc-300 hover:bg-slate-700"
            onClick={() => applyPct(p)}
          >
            {p}%
          </button>
        ))}
      </div>
      {estimate && (
        <p className="mb-2 font-mono text-xs text-zinc-400">
          Est. {formatAmount(estimate.base.toFixed(), base)} {base} /{' '}
          {formatAmount(estimate.quote.toFixed(), quote)} {quote}, fee {isLimit ? '0%' : '≈0.09%'}
        </p>
      )}
      {spreadWarn && (
        <p className="mb-2 text-xs text-amber-400">Spread exceeds maxSpreadPct risk limit</p>
      )}
      {order.isError && <p className="mb-2 text-xs text-rose-400">{order.error.message}</p>}
      {order.data?.status === 'rejected' && (
        <p className="mb-2 text-xs text-rose-400">
          Rejected: {order.data.rejectReason ?? 'no reason given'}
        </p>
      )}
      <button
        type="button"
        disabled={order.isPending || !valid || !state}
        className={`w-full rounded py-2 text-sm font-semibold uppercase text-white disabled:cursor-not-allowed disabled:opacity-40 ${
          side === 'buy' ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'
        }`}
        onClick={submit}
      >
        {order.isPending ? 'Submitting…' : `${side} ${pair}`}
      </button>
      {modal}
    </section>
  );
}
