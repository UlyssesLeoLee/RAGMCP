import { redactSecrets } from '@/lib/transfer/identity';
import { estimateTokens } from '@/lib/transfer/identity';

/**
 * Jev client — TypeSafe AI's System One judgment model (design v5 §17).
 *
 * Jev does NOT generate text. One POST evaluates a `state` (the data under
 * judgment) against a map of typed `questions`, all in parallel, returning
 * structured answers keyed by question id:
 *   - Choice: pick one of <=255 options -> choice + probabilities + confidence
 *   - Score:  ordered 2-10 level rubric  -> score (may fall between levels)
 *   - Noul:   yes/no probability 0..1    -> noul (no separate confidence)
 *
 * Endpoint: POST https://api.typesafe.ai/v1/systemone, Bearer auth.
 *
 * Red lines (design §17.3):
 *   H6: strictly opt-in; the key is caller-supplied per request, never stored,
 *       never logged, never echoed. No env fallback.
 *   H9: question text (instructions/criteria) is OUR code; memory content may
 *       only ever appear inside `state`, never in questions.
 *  H10: answers are numbers/labels consumed by code-side thresholds, never
 *       interpreted as instructions.
 *
 * Jev is an enhancement, never a dependency (§17.5): every failure mode
 * (timeout, 4xx/5xx, over-budget state) surfaces as a typed result the caller
 * degrades from — it must never break recall/chat.
 */

export const JEV_BASE_URL = 'https://api.typesafe.ai/v1';
export const JEV_DEFAULT_MODEL = 'jev-latest';
/** Conservative state budget (vendor figure ~32k for state+longest question). */
export const JEV_STATE_TOKEN_BUDGET = 24_000;

export interface JevNoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true?: string; false?: string };
}
export interface JevChoiceQuestion {
  type: 'choice';
  instructions: string;
  /** option value -> description (null = self-explanatory label); max 255. */
  criteria: Record<string, string | null>;
}
export interface JevScoreQuestion {
  type: 'score';
  instructions: string;
  /** ordered levels, index = level number; 2..10 entries. */
  criteria: string[];
}
export type JevQuestion = JevNoulQuestion | JevChoiceQuestion | JevScoreQuestion;

export interface JevNoulAnswer {
  type: 'noul';
  noul: number;
}
export interface JevChoiceAnswer {
  type: 'choice';
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}
export interface JevScoreAnswer {
  type: 'score';
  score: number;
  confidence: number;
  legend: Record<string, string>;
  probabilities: Record<string, number>;
}
export type JevAnswer = JevNoulAnswer | JevChoiceAnswer | JevScoreAnswer;

export interface JevResponse {
  /** Actual model version that answered (log this even when asking for an alias). */
  model: string;
  answers: Record<string, JevAnswer>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export interface JevCallOptions {
  apiKey: string;
  /** state: the data under judgment. NEVER question text. */
  state: string | Record<string, unknown>;
  questions: Record<string, JevQuestion>;
  model?: string;
  /** default JEV_STATE_TOKEN_BUDGET */
  stateTokenBudget?: number;
  timeoutMs?: number;
}

export type JevFailure =
  | { kind: 'missing-key' }
  | { kind: 'over-budget'; estimatedTokens: number; budget: number }
  | { kind: 'http'; status: number; message: string }
  | { kind: 'network'; message: string }
  | { kind: 'malformed'; message: string };

export type JevOutcome =
  | { ok: true; response: JevResponse }
  | { ok: false; failure: JevFailure };

/**
 * One packed Jev request. Never throws: every failure returns a typed
 * `failure` so callers degrade to the non-Jev path deterministically (§17.5).
 * The key never appears in any failure message or log line.
 */
export async function callJev(options: JevCallOptions): Promise<JevOutcome> {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) return { ok: false, failure: { kind: 'missing-key' } };

  // Budget guard BEFORE spending: estimate the serialized state with the
  // shared CJK-weighted estimator (§15.4-A2). Questions are our own fixed
  // code and intentionally excluded from the estimate's variable part.
  const budget = options.stateTokenBudget ?? JEV_STATE_TOKEN_BUDGET;
  const stateStr = typeof options.state === 'string'
    ? options.state
    : JSON.stringify(options.state);
  const estimated = estimateTokens(stateStr);
  if (estimated > budget) {
    return { ok: false, failure: { kind: 'over-budget', estimatedTokens: estimated, budget } };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  let res: Response;
  try {
    res = await fetch(`${JEV_BASE_URL}/systemone`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: options.model?.trim() || JEV_DEFAULT_MODEL,
        state: options.state,
        questions: options.questions,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    return {
      ok: false,
      failure: { kind: 'network', message: err instanceof Error ? err.name : 'network error' },
    };
  } finally {
    clearTimeout(timer);
  }

  const rawText = await res.text().catch(() => '');
  if (!res.ok) {
    // Redact defensively (a 401 body could echo key fragments), then cap.
    const { text } = redactSecrets(rawText.slice(0, 400));
    return { ok: false, failure: { kind: 'http', status: res.status, message: text } };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, failure: { kind: 'malformed', message: 'response is not valid JSON' } };
  }
  const body = parsed as Partial<JevResponse> & Record<string, unknown>;
  if (!body || typeof body.answers !== 'object' || body.answers === null) {
    return { ok: false, failure: { kind: 'malformed', message: 'missing answers object' } };
  }
  // Per-answer shape validation: drop anything unexpected instead of letting
  // NaN/undefined leak into thresholds.
  const answers: Record<string, JevAnswer> = {};
  for (const [id, a] of Object.entries(body.answers as Record<string, unknown>)) {
    const ans = normalizeAnswer(id, a, options.questions[id]);
    if (ans) answers[id] = ans;
  }
  return {
    ok: true,
    response: {
      model: typeof body.model === 'string' ? body.model : (options.model || JEV_DEFAULT_MODEL),
      answers,
      usage: (body.usage as JevResponse['usage']) ?? undefined,
    },
  };
}

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeAnswer(id: string, raw: unknown, q: JevQuestion | undefined): JevAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  const type = q?.type ?? a.type;
  if (type === 'noul') {
    if (!isNum(a.noul)) return null;
    return { type: 'noul', noul: Math.min(1, Math.max(0, a.noul)) };
  }
  if (type === 'choice') {
    if (typeof a.choice !== 'string' || !isNum(a.confidence)) return null;
    const probs: Record<string, number> = {};
    if (a.probabilities && typeof a.probabilities === 'object') {
      for (const [k, v] of Object.entries(a.probabilities as Record<string, unknown>)) {
        if (isNum(v)) probs[k] = v;
      }
    }
    return { type: 'choice', choice: a.choice, confidence: a.confidence, probabilities: probs };
  }
  if (type === 'score') {
    if (!isNum(a.score) || !isNum(a.confidence)) return null;
    return {
      type: 'score',
      score: a.score,
      confidence: a.confidence,
      legend: (a.legend as Record<string, string>) ?? {},
      probabilities: (a.probabilities as Record<string, number>) ?? {},
    };
  }
  void id;
  return null;
}
