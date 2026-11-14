import { redactSecrets } from '@/lib/transfer/identity';
import type { AIProvider } from '@/lib/config';

/**
 * Map an opaque provider SDK error into a safe, actionable client response.
 *
 * Why this exists: the OpenAI/Anthropic/Google SDKs throw errors whose
 * `.name` is just `"Error"` (the useful detail lives on `.status` / `.message`
 * / `.error`), so the old `console.error(error.name)` + blanket
 * `500 Internal server error` hid the real cause from the user. A rejected
 * MiniMax key, an international-vs-China endpoint mismatch, a bad model id and
 * a rate limit all looked identical.
 *
 * Safety: the caller's API key is NEVER returned or logged. We extract only the
 * upstream human-readable message, run it through `redactSecrets` (defensive —
 * some 401 bodies echo part of the key), and cap its length. Logs carry only
 * the provider name + numeric status, never the message.
 */
export interface ProviderErrorInfo {
  /** HTTP status to return to the caller. Upstream failures map to 502. */
  status: number;
  /** Redacted, human-readable reason (safe to show the owner). */
  message: string;
  /** Optional concrete next step for the most common failure modes. */
  hint?: string;
}

/** Best-effort numeric HTTP status off any SDK error shape. */
function statusOf(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as Record<string, unknown>;
  const cand = [e.status, e.statusCode, e.code, (e.response as Record<string, unknown> | undefined)?.status];
  for (const c of cand) {
    if (typeof c === 'number' && c >= 100 && c <= 599) return c;
    if (typeof c === 'string' && /^\d{3}$/.test(c)) return Number(c);
  }
  return null;
}

/**
 * Pull the most human-readable upstream message out of the nested error bodies
 * the different SDKs produce, e.g.:
 *  - MiniMax/OpenAI: `{ error: { message: "login fail: ..." } }` or the SDK's
 *    flattened `.message` ("401 login fail: ...").
 *  - Anthropic: `{ error: { error: { message } } }`.
 */
function rawMessage(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err ?? 'unknown error');
  const e = err as Record<string, unknown>;
  const body = e.error as Record<string, unknown> | undefined;
  const nested = body?.error as Record<string, unknown> | undefined;
  const candidates = [
    typeof nested?.message === 'string' ? nested.message : null,
    typeof body?.message === 'string' ? body.message : null,
    typeof body?.type === 'string' ? body.type : null,
    typeof e.message === 'string' ? e.message : null,
  ];
  const found = candidates.find(c => c && c.trim().length > 0);
  return found ?? (e.name ? String(e.name) : 'unknown error');
}

const MAX_MSG = 400;

/** Region-mismatch guidance is the single most common MiniMax failure. */
function hintFor(provider: AIProvider, status: number | null): string | undefined {
  if (provider === 'minimax' && (status === 401 || status === 403)) {
    return 'MiniMax 有两套互不相通的平台：中国站（platform.minimax.cn 申请密钥，走 Anthropic 协议 https://api.minimax.cn/anthropic，本服务默认）与国际站（www.minimax.io 申请密钥，走 OpenAI 协议 https://api.minimax.io/v1，需设 MINIMAX_PROTOCOL=openai）。请确认你的 key 是在哪边申请的：国际站 key 配到中国站端点会被拒。中国站 key 还请注意 api.minimax.cn 走 x-api-key 认证。';
  }
  if (provider === 'minimax' && status === 400) {
    return 'MiniMax Anthropic 兼容端点只支持 MiniMax-M3.1-Flash / MiniMax-M3；M3.1-Flash 强制开启 thinking（传 disabled 会 400），thinking token 计入 max_tokens。其他模型请改用国际站 OpenAI 协议（MINIMAX_PROTOCOL=openai）。';
  }
  if (status === 404) {
    return '模型 id 可能不存在或该密钥无权访问——用 credentials.model 指定一个有效模型（默认见 GET /api/rag/providers）。';
  }
  if (status === 429) {
    return '触发上游限流/额度用尽，请稍后重试或检查该平台的配额。';
  }
  if (status === 401 || status === 403) {
    return '该平台拒绝了 API key——确认 key 正确、未过期、且属于对应接入点。';
  }
  return undefined;
}

const PROVIDER_LABEL: Record<AIProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  minimax: 'MiniMax',
  nous: 'Nous Portal',
};

/**
 * Convert any thrown value from a provider call into a safe client response.
 * Network/timeout/unknown errors (no HTTP status) become 502 with a generic
 * but honest message.
 */
export function describeProviderError(err: unknown, provider: AIProvider): ProviderErrorInfo {
  const status = statusOf(err);
  const label = PROVIDER_LABEL[provider] ?? provider;

  // Redact defensively, then trim. Never include the raw upstream string as-is.
  const { text } = redactSecrets(rawMessage(err));
  const safe = text.length > MAX_MSG ? text.slice(0, MAX_MSG) + '…' : text;

  const message = status
    ? `${label} 请求失败 (HTTP ${status}): ${safe}`
    : `${label} 请求失败（网络/超时或上游异常）: ${safe}`;

  return {
    // Upstream call failed → 502 Bad Gateway (our own owner-auth 401 is
    // handled separately by requireOwner, so 502 is unambiguous here).
    status: 502,
    message,
    hint: hintFor(provider, status),
  };
}

/** Structured, secret-free log line for provider failures. */
export function logProviderError(err: unknown, provider: AIProvider, phase: 'chat' | 'stream'): void {
  const status = statusOf(err);
  const name = err instanceof Error ? err.name : typeof err;
  console.error('provider error', { phase, provider, status, name });
}
