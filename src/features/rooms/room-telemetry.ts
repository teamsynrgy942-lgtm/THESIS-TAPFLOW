import type { LatestRecord } from '../overview/overview-telemetry';
import type { FlowReading, PulseChartWindow, QueryResult, RoomStatus, RoomTelemetryReport } from '../telemetry/telemetry-types';

export interface RoomTelemetry {
  readings: LatestRecord<readonly FlowReading[]>;
  chartReadings: LatestRecord<readonly FlowReading[]>;
  chartWindow: PulseChartWindow | null;
  status: LatestRecord<RoomStatus>;
  checkedAt: string | null;
}

export function createRoomTelemetry(): RoomTelemetry {
  return {
    readings: { value: null, loaded: false, error: null },
    chartReadings: { value: null, loaded: false, error: null },
    chartWindow: null,
    status: { value: null, loaded: false, error: null },
    checkedAt: null,
  };
}

function applyResult<T, R>(previous: LatestRecord<R>, result: QueryResult<T>, select: (rows: T[]) => R | null): LatestRecord<R> {
  if (result.status !== 'error') return { value: select(result.rows), loaded: true, error: null };
  const clear = result.error.kind === 'authentication' || result.error.kind === 'permission';
  return { value: clear ? null : previous.value, loaded: true, error: result.error };
}

/** Merge rows by id, keeping only rows inside the current window, oldest first. */
export function mergeChartRows(previous: readonly FlowReading[], incoming: readonly FlowReading[], window: PulseChartWindow): FlowReading[] {
  const byId = new Map<string, FlowReading>();
  for (const row of [...previous, ...incoming]) byId.set(String(row.id), row);
  return [...byId.values()].filter((row) => {
    const timestamp = row.received_at ? Date.parse(row.received_at) : NaN;
    return Number.isFinite(timestamp) && timestamp >= window.start;
  }).sort((a, b) => Date.parse(a.received_at!) - Date.parse(b.received_at!));
}

/**
 * `fetchedFrom` marks an incremental chart read (only rows at or after that time were requested);
 * those rows are appended to the previous chart rows instead of replacing them.
 */
export function applyRoomTelemetryReport(previous: RoomTelemetry, report: RoomTelemetryReport, window?: PulseChartWindow, fetchedFrom?: number): RoomTelemetry {
  const failed: QueryResult<never> = report.status === 'blocked'
    ? { status: 'error', error: report.error } : { status: 'empty', rows: [] };
  const sameRange = !window || (previous.chartWindow && previous.chartWindow.end - previous.chartWindow.start === window.end - window.start);
  const incremental = Boolean(sameRange && window && fetchedFrom != null && fetchedFrom > window.start && previous.chartReadings.value);
  return {
    readings: applyResult(previous.readings, report.status === 'complete' ? report.readings : failed, (rows) => rows),
    chartReadings: applyResult(sameRange ? previous.chartReadings : createRoomTelemetry().chartReadings, report.status === 'complete' ? report.chart : failed,
      (rows) => incremental ? mergeChartRows(previous.chartReadings.value!, rows, window!) : rows),
    chartWindow: window ?? previous.chartWindow,
    status: applyResult(previous.status, report.status === 'complete' ? report.room : failed, (rows) => rows[0] ?? null),
    checkedAt: report.checkedAt,
  };
}

export function latestRoomReading(telemetry: RoomTelemetry): LatestRecord<FlowReading> {
  return { ...telemetry.readings, value: telemetry.readings.value?.[0] ?? null };
}

export function pulseChartSamples(readings: readonly FlowReading[]) {
  return readings.flatMap((reading) => {
    const timestamp = reading.received_at ? Date.parse(reading.received_at) : NaN;
    return reading.pulses != null && Number.isFinite(reading.pulses) && reading.pulses >= 0 && Number.isFinite(timestamp)
      ? [{ reading, timestamp, pulses: reading.pulses }] : [];
  }).sort((a, b) => a.timestamp - b.timestamp);
}

export const pulseChartRanges = [
  { id: '15m', label: 'Live (last 15 minutes)', milliseconds: 15 * 60_000 },
  { id: '1h', label: 'Last 1 hour', milliseconds: 60 * 60_000 },
  { id: '24h', label: 'Last 24 hours', milliseconds: 24 * 60 * 60_000 },
  { id: '7d', label: 'Last 7 days', milliseconds: 7 * 24 * 60 * 60_000 },
] as const;
export type PulseChartRange = typeof pulseChartRanges[number]['id'];
export const PULSE_SAMPLE_MS = 15_000;
export const PULSE_GAP_MS = 45_000;

export function pulseChartWindow(range: PulseChartRange, now: number): PulseChartWindow {
  const duration = pulseChartRanges.find((option) => option.id === range)!.milliseconds;
  return { start: now - duration, end: now };
}

export function buildPulseChart(readings: readonly FlowReading[], window: PulseChartWindow) {
  const inWindow = readings.filter((reading) => {
    const timestamp = reading.received_at ? Date.parse(reading.received_at) : NaN;
    return timestamp >= window.start && timestamp <= window.end;
  });
  const expectedInterval = inWindow.filter((reading) => reading.sample_ms === PULSE_SAMPLE_MS);
  const samples = pulseChartSamples(expectedInterval);
  const segments: (typeof samples)[] = [];
  for (const sample of samples) {
    const previous = segments.at(-1)?.at(-1);
    const gap = previous ? sample.timestamp - previous.timestamp : Infinity;
    // Equal receipt times remain separate points rather than implying a vertical flow change.
    if (!previous || gap > PULSE_GAP_MS || gap <= 0) segments.push([sample]);
    else segments[segments.length - 1].push(sample);
  }
  return {
    samples, segments,
    otherIntervals: inWindow.length - expectedInterval.length,
    invalidSamples: expectedInterval.length - samples.length,
  };
}

/** Short spans draw every sample; longer spans group samples into bars so bursts stay readable. */
export function pulseChartBucketMs(spanMs: number): number | null {
  const hour = 60 * 60_000;
  if (spanMs <= 2 * hour) return null;
  if (spanMs <= 8 * hour) return 5 * 60_000;
  if (spanMs <= 48 * hour) return hour;
  return 6 * hour;
}

export function pulseBucketLabel(bucketMs: number): string {
  const hours = bucketMs / (60 * 60_000);
  return hours === 1 ? 'hour' : hours > 1 ? `${hours} hours` : `${bucketMs / 60_000} minutes`;
}

export interface PulseBucket { start: number; end: number; pulses: number; samples: number }

/** Total pulses per bucket. Buckets without samples are omitted so no flow is never drawn as zero flow. */
export function bucketPulseSamples(samples: readonly { timestamp: number; pulses: number }[], bucketMs: number): PulseBucket[] {
  const buckets = new Map<number, PulseBucket>();
  for (const sample of samples) {
    const start = Math.floor(sample.timestamp / bucketMs) * bucketMs;
    const bucket = buckets.get(start) ?? { start, end: start + bucketMs, pulses: 0, samples: 0 };
    bucket.pulses += sample.pulses;
    bucket.samples += 1;
    buckets.set(start, bucket);
  }
  return [...buckets.values()].sort((a, b) => a.start - b.start);
}

/** The most recent run of 15-second samples (gaps up to 45 s), padded so it fills the chart. */
export function latestPulseBurst(readings: readonly FlowReading[]) {
  const chart = buildPulseChart(readings, { start: -Infinity, end: Infinity });
  const burst = chart.segments.at(-1);
  if (!burst) return null;
  const first = burst[0].timestamp;
  const last = burst[burst.length - 1].timestamp;
  const padding = Math.max(30_000, (last - first) * 0.08);
  const span = Math.max(3 * 60_000, last - first + 2 * padding);
  const middle = (first + last) / 2;
  return { first, last, window: { start: middle - span / 2, end: middle + span / 2 } };
}

const pulseTimeFormatters = {
  tooltip: new Intl.DateTimeFormat('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }),
  seconds: new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }),
  short: new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
  day: new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
};

/** Without `axisSpanMs`, a full tooltip timestamp; with it, an axis label sized to the visible span. */
export function formatPulseTimestamp(timestamp: number, axisSpanMs?: number): string {
  const formatter = axisSpanMs == null ? pulseTimeFormatters.tooltip
    : axisSpanMs > 20 * 60 * 60_000 ? pulseTimeFormatters.day
    : axisSpanMs < 10 * 60_000 ? pulseTimeFormatters.seconds : pulseTimeFormatters.short;
  return formatter.format(new Date(timestamp)) + (axisSpanMs == null ? ' PHT' : '');
}
