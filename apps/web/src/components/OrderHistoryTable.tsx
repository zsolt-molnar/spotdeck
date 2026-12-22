import type { OrderResult, StrategyStatus } from '@spotdeck/shared';
import { useCancelOrder, useOrders } from '../hooks/useBotApi';
import { formatAmount, formatPnl, formatPrice, pnlColor, toDecimal } from '../utils/format';

const COLUMNS = [
  'Time',
  'Mode',
  'Pair',
  'Side',
  'Exec',
  'Size',
  'Price',
  'P&L',
  'Status',
  'Source',
];
const OPEN_STATUSES = new Set(['open', 'partially_filled', 'pending']);

function ExecBadge({ order }: { order: OrderResult }) {
  const limit = order.orderType === 'limit';
  const label = limit ? (order.isMaker ? 'LIMIT · MAKER 0%' : 'LIMIT') : 'MARKET · TAKER';
  const feeTitle = order.feeAmount
    ? `Fee ${formatAmount(order.feeAmount, order.feeCurrency ?? '')} ${order.feeCurrency ?? ''}`.trim()
    : undefined;
  return (
    <span
      title={feeTitle}
      className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] ${
        limit ? 'bg-cyan-500/15 text-cyan-300' : 'bg-amber-500/15 text-amber-300'
      }`}
    >
      {label}
    </span>
  );
}

export function OrderHistoryTable({ strategy }: { strategy?: StrategyStatus }) {
  const { data: orders = [] } = useOrders();
  const cancel = useCancelOrder();
  const realized = Object.entries(strategy?.realizedTodayByQuote ?? {});

  return (
    <section className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-400">
          Order History
        </h2>
        <span className="ml-auto text-xs text-zinc-500">Net P&L today</span>
        {realized.length === 0 && <span className="font-mono text-xs text-zinc-500">none</span>}
        {realized.map(([quote, pnl]) => (
          <span
            key={quote}
            title={pnl}
            className={`rounded-full bg-slate-800 px-2.5 py-0.5 font-mono text-xs ${pnlColor(pnl)}`}
          >
            {formatPnl(pnl, quote)}
          </span>
        ))}
      </div>
      {cancel.isError && <p className="mb-2 text-xs text-rose-400">{cancel.error.message}</p>}
      <div className="max-h-[480px] overflow-auto">
        <table className="w-full min-w-[900px] text-left font-mono text-xs">
          <thead className="sticky top-0 bg-slate-900 text-zinc-500">
            <tr>
              {COLUMNS.map((c) => (
                <th key={c} className="pb-2 pr-3 font-medium">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => {
              const [base = '', quote = ''] = o.pair.split('/');
              const filled = toDecimal(o.executedBaseAmount)?.gt(0) ?? false;
              const size = filled ? o.executedBaseAmount : o.requestedAmount;
              const unit = filled || o.amountType === 'base' ? base : quote;
              const price = filled ? o.averageFillPrice : o.limitPrice;
              return (
                <tr
                  key={o.clientOrderId}
                  title={`clientOrderId ${o.clientOrderId}`}
                  className="border-t border-slate-800/80"
                >
                  <td className="py-1.5 pr-3 text-zinc-400">
                    {new Date(o.updatedAt ?? o.createdAt).toLocaleTimeString([], { hour12: false })}
                  </td>
                  <td className={`pr-3 ${o.mode === 'live' ? 'text-rose-400' : 'text-amber-400'}`}>
                    {o.mode === 'live' ? 'LIVE' : 'PAPER'}
                  </td>
                  <td className="pr-3">{o.pair}</td>
                  <td
                    className={`pr-3 uppercase ${o.side === 'buy' ? 'text-emerald-400' : 'text-rose-400'}`}
                  >
                    {o.side}
                  </td>
                  <td className="pr-3">
                    <ExecBadge order={o} />
                  </td>
                  <td className="whitespace-nowrap pr-3" title={size}>
                    {formatAmount(size, unit)} {unit}
                  </td>
                  <td className="pr-3" title={price}>
                    {formatPrice(price)}
                  </td>
                  <td
                    className={`whitespace-nowrap pr-3 ${pnlColor(o.realizedPnlQuote)}`}
                    title={o.realizedPnlQuote}
                  >
                    {formatPnl(o.realizedPnlQuote, quote)}
                  </td>
                  <td className="whitespace-nowrap pr-3" title={o.rejectReason}>
                    {o.status}
                    {OPEN_STATUSES.has(o.status) &&
                      o.orderType === 'limit' &&
                      o.exchangeOrderId && (
                        <button
                          type="button"
                          disabled={cancel.isPending}
                          className="ml-2 rounded border border-rose-500/40 px-1.5 text-[10px] uppercase text-rose-300 hover:bg-rose-500/10 disabled:opacity-40"
                          onClick={() => cancel.mutate(o.exchangeOrderId)}
                        >
                          Cancel
                        </button>
                      )}
                  </td>
                  <td className="whitespace-nowrap pr-3 text-zinc-500">
                    {o.reason?.replaceAll('_', ' ') ?? o.triggerSource?.replaceAll('_', ' ') ?? '—'}
                  </td>
                </tr>
              );
            })}
            {orders.length === 0 && (
              <tr>
                <td colSpan={COLUMNS.length} className="py-4 text-center text-zinc-600">
                  No orders yet
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
