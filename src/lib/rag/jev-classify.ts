import { callJev, JevAnswer, JevFailure, JevChoiceQuestion, JevNoulQuestion } from '@/lib/providers/jev';
import { isValidSourceId } from '@/lib/transfer/identity';

/**
 * J1 — pre-retrieval classification (design v5 §17.4, P7b).
 *
 * The user's question goes to Jev (state = query text ONLY); Jev picks which
 * retrieval dimensions to narrow by. All question text and option taxonomies
 * are code-owned constants (H9): memory content can never influence them, so
 * a poisoned memory cannot manipulate the classification scheme.
 *
 * Every decision is thresholded here in code (H10) and every uncertainty
 * (low confidence, gray-zone noul, Jev failure) degrades to NO narrowing —
 * recall then runs exactly as before Jev existed (H6/H8 first insurance).
 */

/** Fixed platform taxonomy. `any` = do not narrow. Code-owned (H9). */
export const JEV_SOURCE_OPTIONS: Readonly<Record<string, string | null>> = {
  chatgpt: 'Memories imported from ChatGPT / OpenAI conversations',
  claude: 'Memories imported from Claude / Anthropic conversations',
  gemini: 'Memories imported from Gemini / Google conversations',
  minimax: 'Memories imported from MiniMax conversations',
  hermes: 'Memories imported from Hermes / Nous conversations',
  'claude-code': 'Memories imported from Claude Code sessions',
  docs: 'Personal notes and documents',
  any: 'Cannot tell, or the question spans several sources — do NOT narrow',
};

export const JEV_CHOICE_CONFIDENCE_MIN = 0.5;
/** Noul outside [NO, YES] is a gray zone -> do not act on it. */
export const JEV_NOUL_YES = 0.7;
export const JEV_NOUL_NO = 0.3;
/** recency=true narrows to the last N days. */
export const JEV_RECENCY_DAYS = 30;

export interface J1Narrowing {
  /** Source to filter by (already validated against SOURCE_ID_RE). */
  source?: string;
  /** Restrict to the last JEV_RECENCY_DAYS days. */
  recency?: boolean;
  /** Force summary preference on/off; undefined = leave caller default. */
  preferSummaries?: boolean;
  /** Human-readable audit of every judgment + decision (UI/trace). */
  decisions: string[];
  /** Actual Jev model version that answered. */
  model?: string;
}

export type J1Result =
  | { status: 'applied'; narrowing: J1Narrowing }
  | { status: 'no-narrowing'; narrowing: J1Narrowing }
  | { status: 'skipped'; reason: JevFailure['kind'] | 'invalid-source-choice'; narrowing?: undefined };

/** Extra owner-registered sources may extend the fixed taxonomy (still
 * owner-configured ids, never memory content — H9). */
export function buildJ1Questions(extraSources: string[] = []): Record<string, JevChoiceQuestion | JevNoulQuestion> {
  const sourceCriteria: Record<string, string | null> = { ...JEV_SOURCE_OPTIONS };
  for (const s of extraSources) {
    if (isValidSourceId(s) && !(s in sourceCriteria)) {
      sourceCriteria[s] = null; // self-explanatory label
    }
  }
  return {
    source: {
      type: 'choice',
      instructions:
        'Which single memory source is this question most likely about? Choose "any" unless the question clearly targets one source.',
      criteria: sourceCriteria,
    },
    kind: {
      type: 'choice',
      instructions:
        'Should retrieval prefer distilled summaries or raw original conversation records for this question?',
      criteria: {
        summary: 'Question asks for conclusions, decisions, preferences — distilled knowledge',
        original: 'Question asks what was literally said / exact details of a conversation',
        any: 'No clear preference — use the default',
      },
    },
    recency: {
      type: 'noul',
      instructions: `Does this question clearly concern ONLY recent content (roughly the last ${JEV_RECENCY_DAYS} days)?`,
      criteria: {
        true: 'Explicitly about recent events, "latest", "this week/month", current state',
        false: 'Timeless, historical, or unclear — do NOT narrow by time',
      },
    },
  };
}

/** PURE: interpret Jev answers with the §17.6 gates. Unit-testable. */
export function interpretJ1(answers: Record<string, JevAnswer>): J1Narrowing {
  const decisions: string[] = [];
  const out: J1Narrowing = { decisions };

  const src = answers['source'];
  if (src && src.type === 'choice') {
    if (src.choice === 'any') {
      decisions.push(`source=any (no narrowing)`);
    } else if (src.confidence < JEV_CHOICE_CONFIDENCE_MIN) {
      decisions.push(`source=${src.choice} rejected: confidence ${src.confidence.toFixed(2)} < ${JEV_CHOICE_CONFIDENCE_MIN}`);
    } else if (!isValidSourceId(src.choice)) {
      // Defensive: a choice outside the charset is never used as a filter.
      decisions.push(`source=${src.choice} rejected: not a valid source id`);
    } else {
      out.source = src.choice;
      decisions.push(`source=${src.choice} (confidence ${src.confidence.toFixed(2)})`);
    }
  }

  const kind = answers['kind'];
  if (kind && kind.type === 'choice' && kind.choice !== 'any') {
    if (kind.confidence < JEV_CHOICE_CONFIDENCE_MIN) {
      decisions.push(`kind=${kind.choice} rejected: confidence ${kind.confidence.toFixed(2)} < ${JEV_CHOICE_CONFIDENCE_MIN}`);
    } else {
      out.preferSummaries = kind.choice === 'summary';
      decisions.push(`preferSummaries=${out.preferSummaries} (kind=${kind.choice}, confidence ${kind.confidence.toFixed(2)})`);
    }
  }

  const rec = answers['recency'];
  if (rec && rec.type === 'noul') {
    if (rec.noul >= JEV_NOUL_YES) {
      out.recency = true;
      decisions.push(`recency=true (noul ${rec.noul.toFixed(2)})`);
    } else if (rec.noul > JEV_NOUL_NO) {
      decisions.push(`recency gray zone (noul ${rec.noul.toFixed(2)}) -> not applied`);
    } else {
      decisions.push(`recency=false (noul ${rec.noul.toFixed(2)})`);
    }
  }

  return out;
}

/**
 * Run J1 for a query. Never throws. On any Jev failure returns
 * status:'skipped' and the caller proceeds with the original (un-narrowed)
 * retrieval — Jev is an enhancement, never a dependency (§17.5).
 */
export async function classifyQueryForRetrieval(opts: {
  query: string;
  facets?: string[];
  apiKey: string;
  extraSources?: string[];
  model?: string;
}): Promise<J1Result> {
  const state = {
    query: opts.query,
    // Facets are the caller's own decomposition of the query, still
    // caller-provided data (not stored memories) — safe in state.
    ...(opts.facets && opts.facets.length > 0 ? { facets: opts.facets.slice(0, 5) } : {}),
  };
  const outcome = await callJev({
    apiKey: opts.apiKey,
    state,
    questions: buildJ1Questions(opts.extraSources),
    model: opts.model,
  });
  if (!outcome.ok) {
    return { status: 'skipped', reason: outcome.failure.kind };
  }
  const narrowing = interpretJ1(outcome.response.answers);
  narrowing.model = outcome.response.model;
  const hasNarrowing = narrowing.source !== undefined || narrowing.recency !== undefined || narrowing.preferSummaries !== undefined;
  return { status: hasNarrowing ? 'applied' : 'no-narrowing', narrowing };
}
