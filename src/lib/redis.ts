import { Redis } from '@upstash/redis';

/**
 * Shared lazy Redis client (Upstash). Constructed on first use so missing /
 * placeholder env vars never break `next build` (same rationale as the lazy
 * proxy in src/lib/auth.ts).
 */
let redisClient: Redis | null = null;

export function getRedis(): Redis {
  if (!redisClient) {
    const url = process.env.UPSTASH_REDIS_URL ?? '';
    const token = process.env.UPSTASH_REDIS_TOKEN ?? '';
    if (!url.startsWith('https') || !token) {
      throw new Error('UPSTASH_REDIS_URL/UPSTASH_REDIS_TOKEN are not configured.');
    }
    redisClient = new Redis({ url, token });
  }
  return redisClient;
}
