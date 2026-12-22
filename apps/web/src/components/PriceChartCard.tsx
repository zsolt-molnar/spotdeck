import type { OrderResult, Ticker } from '@spotdeck/shared';
import {
  ColorType,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  LineSeries,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
  createChart,
  createSeriesMarkers,
} from 'lightweight-charts';
import { useCallback, useEffect, useRef } from 'react';
import { useOrders, usePairs, useTicks, useUpdateConfig } from '../hooks/useBotApi';
import { formatPct, formatPrice, priceDecimals, toDecimal } from '../utils/format';

const DEFAULT_PAIRS = ['BTC/USD', 'ETH/USD', 'SOL/USD'];
/** Orders older than the loaded chart are left out instead of piling up on the first bar. */
const MARKER_SLACK_SEC = 60;

interface Props {
  activePair: string;
  liveTicker?: Ticker | null;
}

interface Point {
  time: UTCTimestamp;
  value: number;
}

function toUnix(iso: string): UTCTimestamp {
  return Math.floor(new Date(iso).getTime() / 1000) as UTCTimestamp;
}

/** The library shows UTC unless told otherwise. */
function localTime(time: Time): string {
  return new Date(Number(time) * 1000).toLocaleTimeString([], { hour12: false });
}

/** One point per second, strictly ascending, as the chart requires. */
function toPoints(ticks: Ticker[]): Point[] {
  const bySecond = new Map<UTCTimestamp, number>();
  for (const t of ticks) {
    bySecond.set(toUnix(t.ts), Number(t.mid));
  }
  return [...bySecond].map(([time, value]) => ({ time, value })).sort((a, b) => a.time - b.time);
}

function toMarkers(orders: OrderResult[], pair: string, points: Point[]): SeriesMarker<Time>[] {
  const first = points[0];
  if (!first) {
    return [];
  }
  return orders
    .filter((o) => o.pair === pair && o.averageFillPrice && toDecimal(o.executedBaseAmount)?.gt(0))
    .map((o) => ({ order: o, at: toUnix(o.updatedAt ?? o.createdAt) }))
    .filter(({ at }) => at >= first.time - MARKER_SLACK_SEC)
    .map(({ order, at }): SeriesMarker<Time> => {
      const nearest = points.reduce((best, p) =>
        Math.abs(p.time - at) < Math.abs(best.time - at) ? p : best,
      );
      const buy = order.side === 'buy';
      return {
        time: nearest.time,
        position: buy ? 'belowBar' : 'aboveBar',
        shape: buy ? 'arrowUp' : 'arrowDown',
        color: buy ? '#34d399' : '#fb7185',
        text: `${order.side.toUpperCase()} ${formatPrice(order.averageFillPrice)}`,
      };
    })
    .sort((a, b) => Number(a.time) - Number(b.time));
}

export function PriceChartCard({ activePair, liveTicker }: Props) {
  const { data: ticks } = useTicks(activePair);
  const { data: orders } = useOrders();
  const { data: pairsData } = usePairs();
  const updateConfig = useUpdateConfig();
  const pairOptions = [
    ...new Set([activePair, ...(pairsData?.pairs.map((p) => p.pair) ?? DEFAULT_PAIRS)]),
  ];
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const pointsRef = useRef<Point[]>([]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const chart = createChart(container, {
      layout: {
        background: { type: ColorType.Solid, color: '#0f172a' },
        textColor: '#94a3b8',
      },
      grid: {
        vertLines: { color: '#1e293b' },
        horzLines: { color: '#1e293b' },
      },
      localization: { timeFormatter: localTime },
      timeScale: {
        timeVisible: true,
        secondsVisible: true,
        tickMarkFormatter: localTime,
      },
      width: container.clientWidth,
      height: 320,
    });
    const series = chart.addSeries(LineSeries, { color: '#38bdf8', lineWidth: 2 });
    chartRef.current = chart;
    seriesRef.current = series;
    markersRef.current = createSeriesMarkers(series, []);

    const onResize = () => chart.applyOptions({ width: container.clientWidth });
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      markersRef.current = null;
    };
  }, []);

  const drawMarkers = useCallback(() => {
    markersRef.current?.setMarkers(toMarkers(orders ?? [], activePair, pointsRef.current));
  }, [orders, activePair]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!series) {
      return;
    }
    // Also clears the previous pair while the new one loads.
    pointsRef.current = toPoints(ticks ?? []);
    const precision = priceDecimals(ticks?.at(-1)?.mid);
    series.applyOptions({
      priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision },
    });
    series.setData(pointsRef.current);
  }, [ticks]);

  useEffect(() => {
    const series = seriesRef.current;
    if (series && liveTicker?.pair === activePair) {
      const mid = toDecimal(liveTicker.mid);
      if (!mid || !mid.gt(0)) {
        return;
      }
      const point = { time: toUnix(liveTicker.ts), value: mid.toNumber() };
      const last = pointsRef.current.at(-1);
      if (!last) {
        const precision = priceDecimals(liveTicker.mid);
        series.applyOptions({
          priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision },
        });
        pointsRef.current.push(point);
        series.update(point);
      } else if (point.time > last.time) {
        pointsRef.current.push(point);
        series.update(point);
      } else if (point.time === last.time) {
        pointsRef.current[pointsRef.current.length - 1] = point;
        series.update(point);
      }
    }
  }, [liveTicker, activePair]);

  // Runs after the data effects above, so markers always snap to loaded bars.
  // biome-ignore lint/correctness/useExhaustiveDependencies: redraw when the bars change
  useEffect(drawMarkers, [drawMarkers, ticks, liveTicker]);

  const kpi = liveTicker ?? ticks?.at(-1);

  return (
    <section className="rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-400">Chart pair</h2>
        <select
          className="rounded border border-slate-700 bg-zinc-950 px-2 py-1 font-mono text-sm"
          value={activePair}
          onChange={(e) => updateConfig.mutate({ activePair: e.target.value })}
        >
          {pairOptions.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        {kpi && (
          <div className="ml-auto flex flex-wrap gap-4 font-mono text-xs text-zinc-300">
            <span title={kpi.bid}>
              Bid <strong className="text-emerald-400">{formatPrice(kpi.bid)}</strong>
            </span>
            <span title={kpi.ask}>
              Ask <strong className="text-rose-400">{formatPrice(kpi.ask)}</strong>
            </span>
            <span title={kpi.mid}>
              Mid <strong className="text-sky-400">{formatPrice(kpi.mid)}</strong>
            </span>
            <span title={kpi.spreadPct}>
              Spread <strong>{formatPct(kpi.spreadPct)}</strong>
            </span>
          </div>
        )}
      </div>
      <div ref={containerRef} className="w-full overflow-hidden rounded" />
    </section>
  );
}
