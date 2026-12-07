import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Line, LineChart, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import type { DotItemDotProps } from 'recharts';
import type { LatestRecord } from '../../features/overview/overview-telemetry';
import { telemetryErrorLabel } from '../../features/overview/overview-telemetry';
import type { FlowReading, PulseChartWindow } from '../../features/telemetry/telemetry-types';
import {
  bucketPulseSamples, buildPulseChart, formatPulseTimestamp, latestPulseBurst, pulseBucketLabel,
  pulseChartBucketMs, pulseChartRanges, pulseChartWindow,
} from '../../features/rooms/room-telemetry';
import type { PulseBucket, PulseChartRange } from '../../features/rooms/room-telemetry';
import { RoomEmptyState } from './RoomDetailPanel';

type PulseSample = ReturnType<typeof buildPulseChart>['samples'][number];

type ChartPoint = { timestamp: number; pulses: null; sample: null }
  | { timestamp: number; pulses: number; sample: PulseSample; sampleIndex: number };

/** Inner chart margin in pixels; Recharts and the bar view use the same value so drag-zoom math matches both. */
const MARGIN = 4;
const LIVE_TICK_MS = 5_000;
const MIN_ZOOM_MS = 30_000;
const MIN_DRAG_PX = 8;

function sampleKey(sample: PulseSample) {
  return `${sample.reading.id}|${sample.timestamp}`;
}

function bucketKey(bucket: PulseBucket) {
  return `bucket|${bucket.start}`;
}

function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, size] as const;
}

export function RoomPulseChart({ readings, latest, now, range, onRangeChange }: {
  readings: LatestRecord<readonly FlowReading[]>;
  /** Newest recorded samples regardless of period, used to show the last burst when the period is empty. */
  latest: LatestRecord<readonly FlowReading[]>;
  now: number; range: PulseChartRange;
  onRangeChange: (range: PulseChartRange) => void;
}) {
  const [plot, plotSize] = useElementSize<HTMLDivElement>();
  const rangeId = useId();
  const tooltipId = useId();
  const [activePoint, setActivePoint] = useState<{ key: string; x: number; y: number } | null>(null);
  const [zoom, setZoom] = useState<PulseChartWindow | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const live = range === '15m' || range === '1h';

  // Short periods scroll on their own between refreshes, so the newest sample stays at the right edge.
  const [clock, setClock] = useState(now);
  useEffect(() => {
    if (!live || zoom) return;
    const timer = window.setInterval(() => setClock(Date.now()), LIVE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [live, zoom]);
  const displayNow = Math.max(now, clock);
  const rangeWindow = pulseChartWindow(range, displayNow);

  const rows = readings.value ?? [];
  const inRange = useMemo(() => buildPulseChart(rows, rangeWindow), [rows, rangeWindow.start, rangeWindow.end]);
  const burst = useMemo(() => !inRange.samples.length && readings.loaded && !readings.error
    ? latestPulseBurst(latest.value ?? []) : null, [inRange, readings.loaded, readings.error, latest.value]);
  const source = burst ? latest.value ?? [] : rows;
  const view = zoom ?? burst?.window ?? rangeWindow;
  const span = view.end - view.start;
  const chart = useMemo(() => buildPulseChart(source, view), [source, view.start, view.end]);
  const bucketMs = pulseChartBucketMs(span);
  const buckets = useMemo(() => bucketMs ? bucketPulseSamples(chart.samples, bucketMs) : null, [chart, bucketMs]);

  const points = useMemo(() => {
    const data: ChartPoint[] = [];
    let sampleIndex = 0;
    for (const segment of chart.segments) {
      if (data.length) {
        // An explicit null breaks the Recharts path, including between equal timestamps.
        data.push({ timestamp: segment[0].timestamp, pulses: null, sample: null });
      }
      for (const sample of segment) {
        data.push({ timestamp: sample.timestamp, pulses: sample.pulses, sample, sampleIndex: sampleIndex++ });
      }
    }
    return data;
  }, [chart]);

  const peak = buckets ? buckets.reduce((max, bucket) => Math.max(max, bucket.pulses), 0)
    : chart.samples.reduce((max, sample) => Math.max(max, sample.pulses), 0);
  const maximum = Math.max(2, Math.ceil(peak / 2) * 2);
  const itemCount = buckets ? buckets.length : chart.samples.length;
  const activeIndex = !activePoint ? -1 : buckets
    ? buckets.findIndex((bucket) => bucketKey(bucket) === activePoint.key)
    : chart.samples.findIndex((sample) => sampleKey(sample) === activePoint.key);
  const activeSample = !buckets && activeIndex >= 0 ? chart.samples[activeIndex] : undefined;
  const activeBucket = buckets && activeIndex >= 0 ? buckets[activeIndex] : undefined;

  useEffect(() => {
    const dismiss = (event: globalThis.PointerEvent) => {
      if (!plot.current?.contains(event.target as Node)) setActivePoint(null);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [plot]);

  // Drag-to-zoom (mouse only, so touch scrolling keeps working).
  useEffect(() => {
    if (!drag) return;
    const move = (event: globalThis.PointerEvent) => {
      const bounds = plot.current?.getBoundingClientRect();
      if (bounds) setDrag((current) => current && { ...current, to: event.clientX - bounds.left });
    };
    const finish = (event: globalThis.PointerEvent) => {
      const bounds = plot.current?.getBoundingClientRect();
      const to = bounds ? event.clientX - bounds.left : drag.to;
      setDrag(null);
      if (Math.abs(to - drag.from) < MIN_DRAG_PX) return;
      const start = pixelToTime(Math.min(drag.from, to));
      const end = pixelToTime(Math.max(drag.from, to));
      if (end - start >= MIN_ZOOM_MS) { setZoom({ start, end }); setActivePoint(null); }
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', finish);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
    };
  });

  function pixelToTime(x: number) {
    const usable = Math.max(1, plotSize.width - 2 * MARGIN);
    const ratio = Math.min(1, Math.max(0, (x - MARGIN) / usable));
    return view.start + ratio * span;
  }

  function startDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'mouse' || event.button !== 0 || !itemCount) return;
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
    event.preventDefault();
    setDrag({ from: x, to: x });
  }

  function changeRange(next: PulseChartRange) {
    setActivePoint(null);
    setZoom(null);
    setClock(Date.now());
    onRangeChange(next);
  }

  function navigate(event: KeyboardEvent<SVGElement>, index: number, select: () => void) {
    if (event.key === 'Escape') { setActivePoint(null); return; }
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(); return; }
    const next = event.key === 'ArrowLeft' ? Math.max(0, index - 1)
      : event.key === 'ArrowRight' ? Math.min(itemCount - 1, index + 1)
      : event.key === 'Home' ? 0 : event.key === 'End' ? itemCount - 1 : null;
    if (next == null) return;
    event.preventDefault();
    event.currentTarget.ownerSVGElement?.querySelector<SVGElement>(`[data-point-index="${next}"]`)?.focus();
  }

  function renderDot({ cx, cy, payload }: DotItemDotProps) {
    const point = payload as ChartPoint | undefined;
    if (!point?.sample || cx == null || cy == null) return null;
    // Recharts can render a previous data frame while a range change is settling.
    const { sample, sampleIndex: index } = point;
    const key = sampleKey(sample);
    const selected = key === activePoint?.key;
    const select = () => setActivePoint({ key, x: cx, y: cy });
    return <circle cx={cx} cy={cy} r={selected ? 5 : 3} fill="#09628d" stroke="transparent" strokeWidth={10} data-point-index={index}
      role="button" tabIndex={index === Math.max(0, activeIndex) ? 0 : -1}
      aria-label={`${formatPulseTimestamp(sample.timestamp)}, ${sample.pulses} pulses, ${sample.reading.sample_ms} ms measurement interval`}
      aria-describedby={selected ? tooltipId : undefined}
      onPointerEnter={() => !drag && select()} onFocus={select} onBlur={() => setActivePoint(null)}
      onClick={select} onKeyDown={(event) => navigate(event, index, select)} />;
  }

  function renderBars(list: readonly PulseBucket[]) {
    const { width, height } = plotSize;
    if (!width || !height) return null;
    const usableWidth = width - 2 * MARGIN;
    const usableHeight = height - 2 * MARGIN;
    const x = (timestamp: number) => MARGIN + ((timestamp - view.start) / span) * usableWidth;
    const y = (pulses: number) => MARGIN + (1 - Math.min(pulses, maximum) / maximum) * usableHeight;
    return <svg className="rd-pulse-bars" width={width} height={height} role="presentation">
      {list.map((bucket, index) => {
        const left = Math.max(MARGIN, x(bucket.start));
        const right = Math.min(width - MARGIN, x(bucket.end));
        if (right <= left) return null;
        const gap = Math.min(2, (right - left) * 0.2);
        const top = Math.min(y(bucket.pulses), height - MARGIN - 1.5);
        const key = bucketKey(bucket);
        const selected = key === activePoint?.key;
        const select = () => setActivePoint({ key, x: (left + right) / 2, y: top });
        return <rect key={key} x={left + gap / 2} width={Math.max(1, right - left - gap)} y={top} height={height - MARGIN - top}
          rx={Math.min(2, (right - left) / 4)} className={selected ? 'is-selected' : undefined} data-point-index={index}
          role="button" tabIndex={index === Math.max(0, activeIndex) ? 0 : -1}
          aria-label={`${formatPulseTimestamp(bucket.start)} to ${formatPulseTimestamp(bucket.end, 1)}, ${bucket.pulses} pulses from ${bucket.samples} samples`}
          aria-describedby={selected ? tooltipId : undefined}
          onPointerEnter={() => !drag && select()} onFocus={select} onBlur={() => setActivePoint(null)}
          onClick={select} onKeyDown={(event) => navigate(event, index, select)} />;
      })}
    </svg>;
  }

  const rangeLabel = pulseChartRanges.find((option) => option.id === range)!.label.replace(/^Live \((.*)\)$/, '$1').toLowerCase();
  const unit = bucketMs ? `Total pulses per ${pulseBucketLabel(bucketMs)}` : 'Pulses per sample';

  return <div className="rd-pulse-chart">
    <div className="rd-pulse-chart__controls">
      <p className="rd-pulse-chart__unit">{unit}</p>
      <div className="rd-pulse-chart__range">
        {zoom && <button type="button" className="rd-pulse-chart__reset" onClick={() => { setZoom(null); setActivePoint(null); setClock(Date.now()); }}>Reset zoom</button>}
        {live && !zoom && !burst && readings.loaded && !readings.error && <span className="rd-pulse-chart__live">Live</span>}
        <label htmlFor={rangeId}>Time range</label>
        <select id={rangeId} value={range} onChange={(event) => {
          const selected = pulseChartRanges.find((option) => option.id === event.target.value);
          if (selected) changeRange(selected.id);
        }}>
          {pulseChartRanges.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
      </div>
    </div>
    {burst && <p className="rd-pulse-chart__notice" role="status">
      No flow in the {rangeLabel}. Showing the last activity, <time dateTime={new Date(burst.last).toISOString()}>{formatPulseTimestamp(burst.first, 30 * 3_600_000)}–{formatPulseTimestamp(burst.last, 1)} PHT</time>.
    </p>}
    {readings.error && <p className="rd-sample-note rd-sample-note--error" role="alert">
      Chart: {telemetryErrorLabel(readings.error)}{Boolean(readings.value?.length) && ' Last known records shown.'}
    </p>}
    <div ref={plot} className={`rd-flow__plot${drag ? ' is-dragging' : ''}`} role="group" aria-label="Pulse history chart" aria-busy={!readings.loaded}
      onPointerDown={startDrag} onDoubleClick={() => zoom && setZoom(null)}>
      <div className="rd-flow__axis" aria-hidden="true"><span>{maximum}</span><span>{maximum / 2}</span><span>0</span></div>
      {itemCount ? <div className="rd-flow__series"
        role="group" aria-label={buckets
          ? `${buckets.length} periods; total pulses per ${pulseBucketLabel(bucketMs!)}, by received timestamp`
          : `${chart.samples.length} pulse measurements; pulses per sample, by received timestamp`}>
        {buckets ? renderBars(buckets) : <ResponsiveContainer width="100%" height="100%" onResize={() => setActivePoint(null)}>
          <LineChart data={points} margin={{ top: MARGIN, right: MARGIN, bottom: MARGIN, left: MARGIN }} accessibilityLayer={false}>
            <XAxis dataKey="timestamp" type="number" scale="linear" domain={[view.start, view.end]} allowDataOverflow hide />
            <YAxis type="number" domain={[0, maximum]} allowDataOverflow hide />
            <Line type="linear" dataKey="pulses" stroke="#09628d" strokeWidth={2} connectNulls={false}
              isAnimationActive={false} activeDot={false} dot={renderDot} />
          </LineChart>
        </ResponsiveContainer>}
      </div> : <RoomEmptyState layout="center" icon="chartEmpty"
        title={!readings.loaded ? 'Loading pulse measurements…' : readings.error ? 'Pulse measurements unavailable' : 'No measurements during this period'} />}
      {drag && Math.abs(drag.to - drag.from) >= MIN_DRAG_PX && <div className="rd-pulse-chart__selection" aria-hidden="true"
        style={{ left: Math.min(drag.from, drag.to), width: Math.abs(drag.to - drag.from) }} />}
      {activePoint && (activeSample || activeBucket) && !drag && <div id={tooltipId} role="tooltip" className="rd-pulse-tooltip" style={{
        left: `max(4px, min(${activePoint.x + 8}px, 100% - 230px))`,
        top: `max(4px, min(${activePoint.y - 90}px, 100% - 96px))`,
      }}>
        {activeSample ? <>
          <time dateTime={activeSample.reading.received_at!}>{formatPulseTimestamp(activeSample.timestamp)}</time>
          <span>Raw pulses: <strong>{activeSample.pulses}</strong></span>
          <span>Measurement interval: <strong>{activeSample.reading.sample_ms} ms</strong></span>
        </> : activeBucket && <>
          <time dateTime={new Date(activeBucket.start).toISOString()}>
            {formatPulseTimestamp(activeBucket.start)} – {formatPulseTimestamp(activeBucket.end, 1)}
          </time>
          <span>Total pulses: <strong>{activeBucket.pulses}</strong></span>
          <span>Samples: <strong>{activeBucket.samples}</strong></span>
        </>}
      </div>}
    </div>
    <div className="rd-pulse-chart__ticks" aria-label="Time axis in Philippine Time">
      {[view.start, (view.start + view.end) / 2, view.end].map((timestamp) =>
        <time key={timestamp} dateTime={new Date(timestamp).toISOString()}>{formatPulseTimestamp(timestamp, span)}</time>)}
    </div>
    <p className="rd-pulse-chart__caption">
      Philippine Time (PHT) · {bucketMs ? 'Each bar totals the pulses in its period; periods without samples are left blank.' : 'Gaps over 45 seconds are left blank.'}
      {itemCount > 0 && ' Drag across the chart to zoom in.'}
    </p>
    {chart.otherIntervals > 0 && <p className="rd-sample-note">The chart uses 15-second samples. See recorded samples for other intervals.</p>}
    {chart.invalidSamples > 0 && <p className="rd-sample-note">Samples without valid pulse counts are excluded.</p>}
  </div>;
}
