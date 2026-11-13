import { createHash, randomBytes } from 'crypto';
import { getRedis } from '@/lib/redis';

/**
 * Scoped capture tokens (design v3.1 §5.5 M7.3).
 *
 * A capture token can ONLY POST prompt-capture transfers for one source —
 * it cannot read, search or export memories. Hooks on user machines get one
 * of these instead of the full RAG_API_TOKEN. Stored as sha256 hashes,
 * individually revocable from the UI.
 */

export interface ScopedTokenRecord {
  tokenId: string;
  label: string;          // e.g. machine name
  scope: `capture:${string}`;
  createdAt: number;
  lastUsedAt?: number;
}

const tokenKey = (hash: string) => `ragmcp:token:${hash}`;
const tokenIdToHashKey = (tokenId: string) => `ragmcp:token-id:${tokenId}`;
const indexKey = 'ragmcp:token-index'; // set of tokenIds

function sha256(v: string): string {
  return createHash('sha256').update(v).digest('hex');
}

export interface IssuedToken {
  record: ScopedTokenRecord;
  /** Raw token — shown to the user exactly once, never stored. */
  raw: string;
}

export async function issueScopedToken(
  sourceId: string,
  label: string
): Promise<IssuedToken> {
  const raw = `rc_${randomBytes(24).toString('base64url')}`;
  const tokenId = `tok_${randomBytes(8).toString('hex')}`;
  const record: ScopedTokenRecord = {
    tokenId,
    label,
    scope: `capture:${sourceId}`,
    createdAt: Date.now(),
  };
  const redis = getRedis();
  const hash = sha256(raw);
  await redis.set(tokenKey(hash), JSON.stringify(record));
  // tokenId -> hash lets the UI revoke by id and actually disable the token.
  await redis.set(tokenIdToHashKey(tokenId), hash);
  await redis.sadd(indexKey, JSON.stringify({ tokenId, label, scope: record.scope, createdAt: record.createdAt }));
  return { record, raw };
}

export async function getScopedToken(raw: string): Promise<ScopedTokenRecord | null> {
  if (!raw.startsWith('rc_')) return null;
  const redis = getRedis();
  const key = tokenKey(sha256(raw));
  const record = await redis.get<string>(key);
  if (!record) return null;
  const rec: ScopedTokenRecord = typeof record === 'string' ? JSON.parse(record) : (record as unknown as ScopedTokenRecord);
  // Update lastUsedAt without storing the raw token anywhere.
  rec.lastUsedAt = Date.now();
  await redis.set(key, JSON.stringify(rec));
  return rec;
}

export async function revokeScopedToken(opts: { raw?: string; tokenId?: string }): Promise<boolean> {
  const redis = getRedis();
  if (opts.raw) {
    const hash = sha256(opts.raw);
    const rec = await redis.get<string>(tokenKey(hash));
    await redis.del(tokenKey(hash));
    if (rec) {
      const parsed: ScopedTokenRecord = typeof rec === 'string' ? JSON.parse(rec) : (rec as unknown as ScopedTokenRecord);
      await redis.del(tokenIdToHashKey(parsed.tokenId));
      await removeFromIndex(parsed.tokenId);
    }
    return !!rec;
  }
  if (opts.tokenId) {
    const hash = await redis.get<string>(tokenIdToHashKey(opts.tokenId));
    if (hash) await redis.del(tokenKey(typeof hash === 'string' ? hash : String(hash)));
    await redis.del(tokenIdToHashKey(opts.tokenId));
    await removeFromIndex(opts.tokenId);
    return !!hash;
  }
  return false;
}

async function removeFromIndex(tokenId: string): Promise<void> {
  const redis = getRedis();
  const members = await redis.smembers(indexKey);
  for (const m of members) {
    try {
      const info = JSON.parse(m as string);
      if (info.tokenId === tokenId) await redis.srem(indexKey, m as string);
    } catch { /* ignore malformed index entries */ }
  }
}

export async function listScopedTokens(): Promise<Array<{ tokenId: string; label: string; scope: string; createdAt: number }>> {
  const members = await getRedis().smembers(indexKey);
  return members.map(m => {
    try { return JSON.parse(m as string); } catch { return null; }
  }).filter(Boolean) as Array<{ tokenId: string; label: string; scope: string; createdAt: number }>;
}
