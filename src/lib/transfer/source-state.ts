import { getRedis } from '@/lib/redis';
import { TransferRun } from './types';

/**
 * Per-source transfer state in Redis (design v3.1 §6.3 / §7.1).
 *
 * One JSON blob per source holds the schedule, the capture switch, the
 * watermark and the last successful run time. Due state is never stored — it
 * is computed on read (§6.4), so there is no cron, no lock and no background
 * writer.
 */

export type ScheduleType = 'daily' | 'interval';

export interface DailySchedule {
  type: 'daily';
  at: string;            // "HH:mm"
  tz: string;            // IANA tz, default Asia/Shanghai
}
export interface IntervalSchedule {
  type: 'interval';
  hours: number;         // 1..168
}
export type Schedule = DailySchedule | IntervalSchedule;

export interface SourceState {
  sourceId: string;
  enabled: boolean;
  schedule: Schedule | null;
  rangeMode: 'incremental' | 'explicit' | 'rollingWindow';
  rollingDays: number;
  onOverlap: 'skip';     // scheduled runs never replace
  capturePrompts: boolean;
  watermark: number | null;         // max(ts) of successfully written items
  lastSuccessRunAt: number | null;
  scheduleUpdatedAt: number | null;
  captureCount: number;
  lastCaptureAt: number | null;
  lastCaptureIgnoredAt: number | null;
}

const RUNS_PER_SOURCE = 50;

function sourceKey(sourceId: string): string {
  return `ragmcp:transfer:source:${sourceId}`;
}
function runsKey(sourceId: string): string {
  return `ragmcp:transfer:runs:${sourceId}`;
}
function captureRunsKey(sourceId: string): string {
  return `ragmcp:capture-runs:${sourceId}`;
}

export function emptySourceState(sourceId: string): SourceState {
  return {
    sourceId,
    enabled: false,
    schedule: null,
    rangeMode: 'incremental',
    rollingDays: 7,
    onOverlap: 'skip',
    capturePrompts: false,
    watermark: null,
    lastSuccessRunAt: null,
    scheduleUpdatedAt: null,
    captureCount: 0,
    lastCaptureAt: null,
    lastCaptureIgnoredAt: null,
  };
}

export async function getSourceState(sourceId: string): Promise<SourceState> {
  const redis = getRedis();
  const raw = await redis.get<string>(sourceKey(sourceId));
  if (!raw) return emptySourceState(sourceId);
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { ...emptySourceState(sourceId), ...parsed, sourceId };
}

export async function putSourceState(state: SourceState): Promise<void> {
  const redis = getRedis();
  await redis.set(sourceKey(state.sourceId), JSON.stringify(state));
}

/** Update just the watermark + lastSuccessRunAt after a successful normal run.
 *  capture runs must NOT call this (design §6.5 M7.5). */
export async function advanceWatermark(
  sourceId: string,
  watermark: number | null,
  atMs: number
): Promise<void> {
  const state = await getSourceState(sourceId);
  if (watermark !== null) {
    state.watermark = state.watermark === null ? watermark : Math.max(state.watermark, watermark);
  }
  state.lastSuccessRunAt = atMs;
  await putSourceState(state);
}

export async function recordCaptureActivity(
  sourceId: string,
  opts: { ignored: boolean; ingested?: number }
): Promise<void> {
  const state = await getSourceState(sourceId);
  const now = Date.now();
  if (opts.ignored) {
    state.lastCaptureIgnoredAt = now;
  } else {
    state.lastCaptureAt = now;
    state.captureCount += opts.ingested ?? 0;
  }
  // NOTE: deliberately does not touch watermark / lastSuccessRunAt (M7.5).
  await putSourceState(state);
}

export async function appendRun(sourceId: string, run: TransferRun): Promise<void> {
  const redis = getRedis();
  const key = run.channel === 'prompt-capture' ? captureRunsKey(sourceId) : runsKey(sourceId);
  await redis.lpush(key, JSON.stringify(run));
  await redis.ltrim(key, 0, RUNS_PER_SOURCE - 1);
}

export async function listRuns(
  sourceId: string,
  opts: { capture?: boolean; limit?: number } = {}
): Promise<TransferRun[]> {
  const redis = getRedis();
  const key = opts.capture ? captureRunsKey(sourceId) : runsKey(sourceId);
  const raw = await redis.lrange<string>(key, 0, (opts.limit ?? RUNS_PER_SOURCE) - 1);
  return raw.map(r => (typeof r === 'string' ? JSON.parse(r) : r)) as TransferRun[];
}

/** Wall-clock parts of an instant in a timezone. */
function tzParts(instantMs: number, tz: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const parts = fmt.formatToParts(new Date(instantMs));
  const get = (t: string) => parseInt(parts.find(p => p.type === t)?.value ?? '0', 10);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour') % 24, mi: get('minute') };
}

/**
 * Convert a wall-clock time in `tz` to a UTC instant. One-pass offset
 * approximation: exact except within the hour around a DST transition,
 * which is acceptable for a personal daily scheduler.
 */
function zonedTimeToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const utcGuess = Date.UTC(y, mo - 1, d, h, mi, 0);
  const p = tzParts(utcGuess, tz);
  const localAtGuess = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, 0);
  const offset = localAtGuess - utcGuess;
  return utcGuess - offset;
}

/**
 * nextRunAt(schedule, anchor) — pure function (design §6.4).
 * daily: the first occurrence of `at` in `tz` strictly after `anchor`.
 * interval: anchor + hours.
 */
export function nextRunAt(schedule: Schedule, anchorMs: number): number {
  if (schedule.type === 'interval') {
    return anchorMs + schedule.hours * 3600_000;
  }
  const [hh, mm] = schedule.at.split(':').map(n => parseInt(n, 10));
  const tz = schedule.tz || 'Asia/Shanghai';

  // Scan up to 400 local days from the anchor; return the first target
  // instant that is strictly after the anchor.
  const startParts = tzParts(anchorMs, tz);
  const baseDayUtc = Date.UTC(startParts.y, startParts.mo - 1, startParts.d);
  for (let dayOffset = 0; dayOffset < 400; dayOffset += 1) {
    const dayUtc = baseDayUtc + dayOffset * 86400_000;
    const dp = new Date(dayUtc);
    const candidate = zonedTimeToUtc(
      dp.getUTCFullYear(), dp.getUTCMonth() + 1, dp.getUTCDate(), hh, mm, tz
    );
    if (candidate > anchorMs) return candidate;
  }
  return anchorMs + 86400_000;
}

/**
 * due(sourceId) — computed at read time, no stored flag (design §6.4).
 * Returns null when not due; otherwise { dueSince, suggestedRange }.
 */
export function computeDue(
  state: SourceState,
  nowMs: number
): { dueSince: number; suggestedRange: { from: number; to: number } } | null {
  if (!state.enabled || !state.schedule) return null;
  const anchor = Math.max(
    state.lastSuccessRunAt ?? 0,
    state.watermark ?? 0,
    state.scheduleUpdatedAt ?? 0
  );
  const next = nextRunAt(state.schedule, anchor);
  if (next > nowMs) return null;
  return {
    dueSince: next,
    suggestedRange: { from: state.watermark ?? 0, to: nowMs },
  };
}
