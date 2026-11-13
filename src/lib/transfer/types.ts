/**
 * Memory-transfer domain types (design v3.1 §6).
 * Shared by the REST route, the MCP tool and (later) the UI/import paths so
 * every write channel goes through the same TransferExecutor semantics.
 */

/** Where a transfer request came from. Determined server-side, never trusted
 *  from the client. */
export type TransferChannel = 'mcp-push' | 'rest' | 'file-import' | 'ui' | 'prompt-capture';

/** Credential kind that authenticated the request (Run audit, design §6.5). */
export type TransferVia = 'bearer' | 'session' | `oauth:${string}` | 'capture-token';

export type RangeMode = 'incremental' | 'explicit' | 'rollingWindow';

export interface TimeRange {
  /** epoch ms or ISO8601 on input; normalized to epoch ms internally */
  from: number | string;
  to: number | string;
}

export interface TransferItem {
  role: 'system' | 'user' | 'assistant' | 'tool' | 'summary';
  content: string;
  /** epoch ms or ISO8601; optional. Missing => server receive time + tsMissing. */
  ts?: number | string;
  /** Platform-native message id when available (feeds dedupKey). */
  nativeId?: string;
  /** Free-form extra metadata (strings/numbers/booleans only). */
  metadata?: Record<string, string | number | boolean>;
}

export interface TransferRequest {
  source: string;
  items: TransferItem[];
  timeRange?: TimeRange;
  rangeMode?: RangeMode;
  rollingDays?: number;
  /** 'replace' is REST/UI only — the MCP schema must not accept it. */
  onOverlap?: 'skip' | 'replace';
  dryRun?: boolean;
  sourceType?: 'text' | 'markdown' | 'json' | 'conversation';
}

export interface TransferStats {
  ingested: number;
  reupserted: number;
  skippedDuplicates: number;
  skippedOutOfRange: number;
  skippedShort: number;
  chunks: number;
  redacted: number;
}

export type RunStatus = 'success' | 'partial' | 'failed' | 'dry-run' | 'ignored';

export interface TransferRun {
  runId: string;
  sourceId: string;
  channel: TransferChannel;
  via: TransferVia;
  status: RunStatus;
  rangeFrom: number | null;
  rangeTo: number | null;
  rangeMode: RangeMode;
  stats: TransferStats;
  watermarkBefore: number | null;
  watermarkAfter: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  trigger: 'manual' | 'schedule-due' | 'import' | 'capture';
}

export interface TransferResult {
  runId: string;
  status: RunStatus;
  stats: TransferStats;
  rangeFrom: number | null;
  rangeTo: number | null;
  watermarkBefore: number | null;
  watermarkAfter: number | null;
}

/** Normalized internal form of a time range (epoch ms, inclusive). */
export interface NormalizedRange {
  from: number;
  to: number;
}

export function normalizeTs(ts: number | string | undefined | null): number | null {
  if (ts === undefined || ts === null) return null;
  if (typeof ts === 'number') return Number.isFinite(ts) ? Math.trunc(ts) : null;
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : null;
}
