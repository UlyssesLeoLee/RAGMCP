import { z } from 'zod';
import { SOURCE_ID_RE } from '@/lib/transfer/identity';

/** zod schemas for the transfer REST surface (design §6.1 / §6.3 / §8). */

const tsUnion = z.union([z.number().int(), z.string().min(1)]);

export const TransferItemSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool', 'summary']).default('user'),
  content: z.string().min(1).max(100 * 1024),
  ts: tsUnion.optional(),
  tsTo: tsUnion.optional(),
  nativeId: z.string().min(1).max(512).optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

/** REST/UI schema — allows replace. The MCP tool schema omits it (§4.4). */
export const TransferRequestSchema = z.object({
  source: z.string().regex(SOURCE_ID_RE, 'source must match ^[a-z][a-z0-9-]{0,63}$'),
  items: z.array(TransferItemSchema).min(1).max(500),
  timeRange: z.object({ from: tsUnion, to: tsUnion }).optional(),
  rangeMode: z.enum(['incremental', 'explicit', 'rollingWindow']).default('incremental'),
  rollingDays: z.number().int().min(1).max(3650).optional(),
  onOverlap: z.enum(['skip', 'replace']).default('skip'),
  dryRun: z.boolean().default(false),
  sourceType: z.enum(['text', 'markdown', 'json', 'conversation']).optional(),
  /** Archive-rollback import: bypasses the compaction tombstone check (C1).
   *  Owner REST only — the capture-token path strips it and MCP omits it. */
  restore: z.boolean().default(false),
});

export const ScheduleSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('daily'),
    at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'at must be HH:mm'),
    tz: z.string().min(1).default('Asia/Shanghai'),
  }),
  z.object({
    type: z.literal('interval'),
    hours: z.number().int().min(1).max(168),
  }),
]);

export const PutScheduleSchema = z.object({
  sourceId: z.string().regex(SOURCE_ID_RE, 'sourceId must match ^[a-z][a-z0-9-]{0,63}$'),
  enabled: z.boolean().default(true),
  schedule: ScheduleSchema.nullable().default(null),
  rangeMode: z.enum(['incremental', 'explicit', 'rollingWindow']).default('incremental'),
  rollingDays: z.number().int().min(1).max(3650).default(7),
  capturePrompts: z.boolean().default(false),
});
