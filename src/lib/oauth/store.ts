import { createHash, randomBytes } from 'crypto';
import { getRedis } from '@/lib/redis';

/**
 * Self-built OAuth 2.1 authorization-server token store (design v3.1 §4.2②).
 *
 * All secrets (authorization codes, access tokens, refresh tokens) are random
 * 256-bit values; only their SHA-256 hashes are persisted, so a Redis leak
 * does not expose usable tokens. No signing key is required (R2).
 */

const ULID_TIME = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Monotonic-ish sortable id (timestamp + random), Crockford base32. */
export function newId(prefix: string): string {
  const now = Date.now();
  let t = '';
  let n = now;
  for (let i = 0; i < 10; i += 1) {
    t = ULID_TIME[n % 32] + t;
    n = Math.floor(n / 32);
  }
  const rand = randomBytes(8);
  let r = '';
  for (let i = 0; i < 8; i += 1) r += ULID_TIME[rand[i] % 32];
  return `${prefix}_${t}${r}`;
}

export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// ---- Registered clients (DCR + CIMD) ----

export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  platform?: string;
  createdAt: number;
  lastUsedAt?: number;
  /** CIMD clients are identified by an https URL serving metadata. */
  cimd?: boolean;
}

const clientKey = (clientId: string) => `ragmcp:mcp:client:${clientId}`;

export async function saveClient(c: OAuthClient): Promise<void> {
  await getRedis().set(clientKey(c.clientId), JSON.stringify(c));
}

export async function getClient(clientId: string): Promise<OAuthClient | null> {
  const raw = await getRedis().get<string>(clientKey(clientId));
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : (raw as unknown as OAuthClient);
}

export async function touchClient(clientId: string): Promise<void> {
  const c = await getClient(clientId);
  if (c) { c.lastUsedAt = Date.now(); await saveClient(c); }
}

export async function deleteClient(clientId: string): Promise<void> {
  await getRedis().del(clientKey(clientId));
}

// ---- Authorization codes (one-time, 60s) ----

export interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scope: string;
  sub: string;
  createdAt: number;
}

export async function putAuthCode(code: string, rec: AuthCodeRecord): Promise<void> {
  await getRedis().set(`ragmcp:oauth:code:${hashToken(code)}`, JSON.stringify(rec), { ex: 60 });
}

/** Consume (read + delete atomically-ish) a one-time code. */
export async function takeAuthCode(code: string): Promise<AuthCodeRecord | null> {
  const redis = getRedis();
  const key = `ragmcp:oauth:code:${hashToken(code)}`;
  const raw = await redis.get<string>(key);
  if (!raw) return null;
  await redis.del(key);
  return typeof raw === 'string' ? JSON.parse(raw) : (raw as unknown as AuthCodeRecord);
}

// ---- Access tokens (1h) ----

export interface AccessTokenRecord {
  sub: string;
  clientId: string;
  scope: string;
  epoch: number;
  createdAt: number;
  expiresAt: number;
}

export async function putAccessToken(token: string, rec: AccessTokenRecord): Promise<void> {
  const ttl = Math.max(1, Math.ceil((rec.expiresAt - Date.now()) / 1000));
  await getRedis().set(`ragmcp:oauth:at:${hashToken(token)}`, JSON.stringify(rec), { ex: ttl });
}

export async function getAccessToken(token: string): Promise<AccessTokenRecord | null> {
  const raw = await getRedis().get<string>(`ragmcp:oauth:at:${hashToken(token)}`);
  if (!raw) return null;
  const rec = typeof raw === 'string' ? JSON.parse(raw) : (raw as unknown as AccessTokenRecord);
  if (rec.expiresAt <= Date.now()) return null;
  return rec;
}

// ---- Refresh tokens (30d, rotating) ----

export interface RefreshTokenRecord {
  sub: string;
  clientId: string;
  scope: string;
  epoch: number;
  createdAt: number;
  /** set when rotated out; presence means this rt was already used */
  replacedBy?: string;
}

export async function putRefreshToken(token: string, rec: RefreshTokenRecord): Promise<void> {
  await getRedis().set(`ragmcp:oauth:rt:${hashToken(token)}`, JSON.stringify(rec), { ex: 30 * 86400 });
}

export async function getRefreshToken(token: string): Promise<RefreshTokenRecord | null> {
  const raw = await getRedis().get<string>(`ragmcp:oauth:rt:${hashToken(token)}`);
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : (raw as unknown as RefreshTokenRecord);
}

export async function markRefreshUsed(token: string, replacedBy: string): Promise<void> {
  const redis = getRedis();
  const key = `ragmcp:oauth:rt:${hashToken(token)}`;
  const rec = await getRefreshToken(token);
  if (rec) {
    rec.replacedBy = replacedBy;
    // keep a tombstone so replay of the old rt is detectable, then expires
    await redis.set(key, JSON.stringify(rec), { ex: 30 * 86400 });
  }
}

export async function deleteRefreshToken(token: string): Promise<void> {
  await getRedis().del(`ragmcp:oauth:rt:${hashToken(token)}`);
}

/** Revoke every token belonging to a client (refresh-rotation replay defense). */
export async function revokeClientTokens(clientId: string): Promise<void> {
  // Access/refresh tokens are stored by hash and not enumerable by client
  // without a scan; for a single-user service we instead bump a per-client
  // "epoch" — tokens carry the epoch they were minted under and are rejected
  // if it changed. See verifyAccessToken.
  await getRedis().incr(`ragmcp:oauth:epoch:${clientId}`);
}

export async function getClientEpoch(clientId: string): Promise<number> {
  const v = await getRedis().get<number>(`ragmcp:oauth:epoch:${clientId}`);
  return typeof v === 'number' ? v : parseInt(String(v ?? '0'), 10) || 0;
}
