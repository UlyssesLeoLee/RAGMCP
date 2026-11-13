import { createHash } from 'crypto';

/**
 * Secret redaction shared by every write channel (design v3.1 §5.5 M7.7).
 *
 * Applied BEFORE chunking/dedup hashing so the same prompt reported twice
 * with different embedded secrets normalizes to one entry. The pattern set
 * is intentionally conservative (high-precision prefixes/formats) to avoid
 * mangling normal text.
 */

export const REDACTION_PLACEHOLDER = (type: string) => `[REDACTED:${type}]`;

interface Rule {
  type: string;
  re: RegExp;
}

// Build patterns from fragments so this file itself never contains a
// literal-looking credential.
const RULES: Rule[] = [
  // OpenAI-style keys: three-dash prefix + long token
  { type: 'openai-key', re: new RegExp('\\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}', 'g') },
  // GitHub tokens
  { type: 'github-token', re: new RegExp('\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}', 'g') },
  // AWS access key ids
  { type: 'aws-key', re: new RegExp('\\bAKIA[0-9A-Z]{12,}', 'g') },
  // Slack tokens
  { type: 'slack-token', re: new RegExp('\\bxox[baprs]-[A-Za-z0-9-]{8,}', 'g') },
  // Google API keys
  { type: 'google-key', re: new RegExp('\\bAIza[0-9A-Za-z_-]{20,}', 'g') },
  // JWTs (three base64url segments)
  { type: 'jwt', re: new RegExp('\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}', 'g') },
  // Anthropic keys
  { type: 'anthropic-key', re: new RegExp('\\bsk-ant-[A-Za-z0-9_-]{16,}', 'g') },
  // PEM private key blocks
  { type: 'pem-key', re: new RegExp('-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----', 'g') },
  // Authorization: Bearer *** header values
  { type: 'bearer-header', re: new RegExp('(Authorization\\s*[:=]\\s*' + 'Bear' + 'er\\s+)[A-Za-z0-9._~+/-]+=*', 'gi') },
  // password= / api_key= / token= style assignments
  { type: 'kv-secret', re: new RegExp('\\b(password|passwd|pwd|api[_-]?key|apikey|secret|access[_-]?token|refresh[_-]?token)(\\s*[:=]\\s*)(["\']?)[^\\s"\',;]{4,}\\3', 'gi') },
];

export interface RedactResult {
  text: string;
  redacted: boolean;
  /** counts per rule type, for stats only (never the values) */
  hits: Record<string, number>;
}

/**
 * Replace credential-looking substrings with `[REDACTED:type]`.
 * Deterministic: identical input always yields identical output, which is
 * what makes dedupKey stable across re-sends (design §6.2).
 */
export function redactSecrets(input: string): RedactResult {
  let text = input;
  let redacted = false;
  const hits: Record<string, number> = {};

  for (const rule of RULES) {
    let count = 0;
    text = text.replace(rule.re, (match, g1, g2, g3) => {
      count += 1;
      if (rule.type === 'kv-secret') {
        // keep the key name and separator, redact only the value
        return `${g1}${g2}${g3}${REDACTION_PLACEHOLDER(rule.type)}${g3}`;
      }
      if (rule.type === 'bearer-header') {
        return `${g1}${REDACTION_PLACEHOLDER(rule.type)}`;
      }
      return REDACTION_PLACEHOLDER(rule.type);
    });
    if (count > 0) {
      redacted = true;
      hits[rule.type] = count;
    }
  }
  return { text, redacted, hits };
}

/**
 * Weighted length for the capture min-length threshold (design §5.5 M7.6).
 * CJK characters count double so short Chinese prompts are not discarded.
 */
function isCjkCode(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||   // CJK unified
    (code >= 0x3400 && code <= 0x4dbf) ||   // CJK ext A
    (code >= 0x3040 && code <= 0x30ff) ||   // kana
    (code >= 0xac00 && code <= 0xd7af) ||   // hangul
    (code >= 0xff00 && code <= 0xffef)      // fullwidth
  );
}

export function weightedLength(s: string): number {
  let n = 0;
  for (const ch of s) {
    n += isCjkCode(ch.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return n;
}

/**
 * Token estimate for recall budget trimming (design v4.1-A2): CJK chars count
 * as 1 token each, everything else ≈ 1 token per 4 chars. Same char classes
 * as weightedLength, different weights — the old "chars/2" estimate would
 * overshoot CJK budgets ~2x.
 */
export function estimateTokens(s: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    if (isCjkCode(ch.codePointAt(0) ?? 0)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

/** Stopword list for capture noise ("继续"/"ok" etc., design §5.5 M7.6). */
const CAPTURE_STOPWORDS = new Set([
  '继续', '继续。', '好', '好的', '是', '是的', '对', '嗯', '行', '可以',
  'ok', 'okay', 'y', 'n', 'yes', 'no', 'k', 'thx', 'thanks', '谢谢',
  'go', 'run', 'next', 'stop', 'lgtm', '+1', '1', '2', '3',
]);

export const CAPTURE_MIN_WEIGHTED_LENGTH = 8;

/** true when a captured prompt is too short / a stopword to store. */
export function isNoisePrompt(content: string): boolean {
  const t = content.trim();
  if (t.length === 0) return true;
  if (CAPTURE_STOPWORDS.has(t.toLowerCase())) return true;
  return weightedLength(t) < CAPTURE_MIN_WEIGHTED_LENGTH;
}

/** sourceId charset — colon forbidden so id prefixes never cross sources (design §6.1 M1). */
export const SOURCE_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;

export function isValidSourceId(source: string): boolean {
  return SOURCE_ID_RE.test(source);
}

/**
 * Deterministic document id (design §6.2):
 *   sha256(sourceId | nativeId ?? (role | redactedContent)).hex[0:32]
 * ts is deliberately excluded: fallback ts is server receive time and would
 * split identical re-sends. Content must already be redacted.
 */
export function computeDedupKey(input: {
  sourceId: string;
  nativeId?: string;
  role: string;
  redactedContent: string;
}): string {
  const identity = input.nativeId && input.nativeId.length > 0
    ? input.nativeId
    : `${input.role}|${input.redactedContent}`;
  return createHash('sha256')
    .update(`${input.sourceId}|${identity}`)
    .digest('hex')
    .slice(0, 32);
}

/** Vector id layout: `${sourceId}:${docId}-chunk-${i}` (design §5.4). */
export function chunkVectorId(sourceId: string, docId: string, chunkIndex: number): string {
  return `${sourceId}:${docId}-chunk-${chunkIndex}`;
}

/** Prefix covering every chunk of one document (used by delete-before-reupsert). */
export function docChunkPrefix(sourceId: string, docId: string): string {
  return `${sourceId}:${docId}-chunk-`;
}

/** Prefix covering every vector of one source (used by export prefix scan). */
export function sourcePrefix(sourceId: string): string {
  return `${sourceId}:`;
}
