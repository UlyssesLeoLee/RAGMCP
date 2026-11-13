import { getRedis } from '@/lib/redis';

/**
 * Fixed-window rate limits backed by Redis INCR+EXPIRE (design §9.6).
 * Buckets are independent per channel so bulk import cannot starve manual
 * transfers and high-frequency capture cannot starve either.
 */

export type RateBucket =
  | { kind: 'manual'; key: string }        // 10/min
  | { kind: 'import'; key: string }        // 120/h
  | { kind: 'capture'; key: string }       // 60/min/source
  | { kind: 'dcr'; key: string };          // 10/h/IP

const LIMITS: Record<RateBucket['kind'], { limit: number; windowSec: number }> = {
  manual: { limit: 10, windowSec: 60 },
  import: { limit: 120, windowSec: 3600 },
  capture: { limit: 60, windowSec: 60 },
  dcr: { limit: 10, windowSec: 3600 },
};

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  retryAfterSec: number;
}

export async function checkRateLimit(bucket: RateBucket): Promise<RateLimitResult> {
  const { limit, windowSec } = LIMITS[bucket.kind];
  const redis = getRedis();
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % windowSec);
  const key = `ragmcp:ratelimit:${bucket.kind}:${bucket.key}:${windowStart}`;

  let count: number;
  try {
    count = await redis.incr(key);
    if (count === 1) await redis.expire(key, windowSec);
  } catch {
    // Fail open on Redis errors: availability over strictness for a
    // single-user service (auth itself is still enforced).
    return { ok: true, remaining: limit, retryAfterSec: 0 };
  }
  const remaining = Math.max(0, limit - count);
  if (count > limit) {
    return { ok: false, remaining: 0, retryAfterSec: windowStart + windowSec - now };
  }
  return { ok: true, remaining, retryAfterSec: 0 };
}
