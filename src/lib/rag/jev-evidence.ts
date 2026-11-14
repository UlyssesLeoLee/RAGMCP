import { callJev, JevAnswer, JevFailure } from '@/lib/providers/jev';
import { estimateTokens } from '@/lib/transfer/identity';

/**
 * J2 — post-retrieval evidence gating (design v5 §17.4, P7c).
 *
 * Retrieved candidates are packed into ONE Jev request: one Noul per
 * candidate ("does this passage help answer the query?") plus one overall
 * `answerable` Noul ("is the retained evidence sufficient to answer?").
 * All judgments are thresholded here in code (H10); on any failure the caller
 * degrades to the plain retrieval result (Jev is never a dependency, §17.5).
 *
 * The `answerable` gate is the high-value piece: when evidence is
 * insufficient the caller can return "not in your memories" WITHOUT invoking
 * the (expensive, hallucination-prone) generator — the exact failure mode
 * §16.2 identified.
 */

export interface J2Candidate {
  id: string;
  /** Chunk text; truncated to J2_ENTRY_CHAR_CAP before sending. */
  text: string;
}

export interface J2KeepDecision {
  id: string;
  noul: number;
  /** keep (>=YES) / drop (<=NO) / gray (in between, keep but downrank). */
  verdict: 'keep' | 'drop' | 'gray';
}

export interface J2Result {
  kept: J2KeepDecision[];
  dropped: J2KeepDecision[];
  gray: J2KeepDecision[];
  /** 0..1 probability the retained evidence suffices to answer. */
  answerable: number;
  /** True when answerable < J2_ANSWERABLE_MIN — caller should skip the LLM. */
  sufficient: boolean;
  model?: string;
  /** Per-candidate text actually sent (post-truncation) for audit. */
  inputTokensEstimate: number;
}

export type J2Outcome =
  | { ok: true; result: J2Result }
  | { ok: false; failure: JevFailure | { kind: 'no-candidates' } };

export const J2_KEEP_YES = 0.7;
export const J2_KEEP_NO = 0.3;
export const J2_ANSWERABLE_MIN = 0.3;
/** Same cap as recall's ENTRY_CHAR_CAP to bound the packed state. */
export const J2_ENTRY_CHAR_CAP = 800;
/** Pack at most this many candidates into one request (§17.5 budget). */
export const J2_MAX_CANDIDATES = 20;

/** PURE: threshold a set of per-candidate Noul answers + the answerable Noul. */
export function interpretJ2(
  answers: Record<string, JevAnswer>,
  candidateIds: string[]
): { kept: J2KeepDecision[]; dropped: J2KeepDecision[]; gray: J2KeepDecision[]; answerable: number } {
  const kept: J2KeepDecision[] = [];
  const dropped: J2KeepDecision[] = [];
  const gray: J2KeepDecision[] = [];
  for (const id of candidateIds) {
    const a = answers[id];
    if (!a || a.type !== 'noul') continue; // missing -> not judged, drop from keep set
    const d: J2KeepDecision = { id, noul: a.noul, verdict: a.noul >= J2_KEEP_YES ? 'keep' : a.noul <= J2_KEEP_NO ? 'drop' : 'gray' };
    if (d.verdict === 'keep') kept.push(d);
    else if (d.verdict === 'drop') dropped.push(d);
    else gray.push(d);
  }
  const ans = answers['answerable'];
  const answerable = ans && ans.type === 'noul' ? ans.noul : 0;
  return { kept, dropped, gray, answerable };
}

/**
 * Judge retrieved candidates against the query in one packed Jev call.
 * Never throws. Returns ok:false on any Jev failure (or empty candidate set)
 * so the caller can fall back to the ungated result.
 */
export async function judgeEvidence(opts: {
  query: string;
  candidates: J2Candidate[];
  apiKey: string;
  model?: string;
}): Promise<J2Outcome> {
  const candidates = opts.candidates.slice(0, J2_MAX_CANDIDATES);
  if (candidates.length === 0) {
    return { ok: false, failure: { kind: 'no-candidates' } };
  }

  // Truncate each candidate text, then build one Noul per candidate + answerable.
  const packed = candidates.map(c => ({ id: c.id, text: c.text.slice(0, J2_ENTRY_CHAR_CAP) }));
  const questions: Record<string, { type: 'noul'; instructions: string; criteria?: { true?: string; false?: string } }> = {};
  for (const c of packed) {
    questions[c.id] = {
      type: 'noul',
      instructions: `Does candidate "${c.id}" help answer the query in state? Judge only its text.`,
      criteria: { true: 'The passage contains evidence relevant to answering the query', false: 'Off-topic, or only shares surface terms' },
    };
  }
  questions['answerable'] = {
    type: 'noul',
    instructions: 'Considering ONLY the candidates in state, is there enough evidence to answer the query?',
    criteria: { true: 'The candidates together contain a sufficient answer', false: 'Insufficient — answering would require guessing' },
  };

  const state = {
    query: opts.query,
    candidates: packed.map(c => ({ id: c.id, text: c.text })),
  };

  const outcome = await callJev({ apiKey: opts.apiKey, state, questions, model: opts.model });
  if (!outcome.ok) return { ok: false, failure: outcome.failure };

  const { kept, dropped, gray, answerable } = interpretJ2(outcome.response.answers, packed.map(c => c.id));
  return {
    ok: true,
    result: {
      kept, dropped, gray,
      answerable,
      sufficient: answerable >= J2_ANSWERABLE_MIN,
      model: outcome.response.model,
      inputTokensEstimate: estimateTokens(JSON.stringify(state)),
    },
  };
}
