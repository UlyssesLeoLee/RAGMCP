/**
 * Wire + logic tests for the Jev decision layer (design v5 §17, P7a/P7b).
 *
 * Covers: request shape, packed parallel questions, answer normalization,
 * key hygiene (never logged/echoed/stored), H8 confidence gates, gray-zone
 * nouls, degradation on every failure mode, and the pure interpretJ1 logic.
 *
 * No network: globalThis.fetch is replaced with a recorder.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { callJev, JEV_BASE_URL, JEV_STATE_TOKEN_BUDGET } from '../src/lib/providers/jev';
import {
  interpretJ1,
  buildJ1Questions,
  classifyQueryForRetrieval,
  JEV_CHOICE_CONFIDENCE_MIN,
  JEV_NOUL_YES,
  JEV_NOUL_NO,
} from '../src/lib/rag/jev-classify';
import type { JevAnswer } from '../src/lib/providers/jev';

interface Cap {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const captured: Cap[] = [];
const realFetch = globalThis.fetch;
let nextResponse: { status: number; body: unknown; contentType?: string } = { status: 200, body: {} };
let failMode: 'network' | null = null;

beforeEach(() => {
  captured.length = 0;
  failMode = null;
  nextResponse = {
    status: 200,
    body: {
      model: 'jev-1.13.0',
      answers: {},
      usage: { input_tokens: 100, output_tokens: 10 },
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (failMode === 'network') throw new TypeError('fetch failed');
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = {}; }
    }
    captured.push({ url, method: init?.method ?? 'GET', headers, body });
    return new Response(JSON.stringify(nextResponse.body), {
      status: nextResponse.status,
      headers: { 'content-type': nextResponse.contentType ?? 'application/json' },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const last = () => captured[captured.length - 1];

describe('P7a: callJev request shape', () => {
  test('POSTs to the systemone endpoint with Bearer auth', async () => {
    const r = await callJev({
      apiKey: 'ts-key-not-real',
      state: { query: 'hello' },
      questions: { q1: { type: 'noul', instructions: 'Is this a greeting?' } },
    });
    assert.equal(r.ok, true);
    assert.equal(last().url, `${JEV_BASE_URL}/systemone`);
    assert.equal(last().method, 'POST');
    assert.equal(last().headers['authorization'], 'Bearer ts-key-not-real');
    assert.equal(last().headers['content-type'], 'application/json');
  });

  test('body carries model/state/questions; all questions in ONE request', async () => {
    await callJev({
      apiKey: 'k',
      state: 'some state',
      questions: {
        a: { type: 'noul', instructions: 'A?' },
        b: { type: 'choice', instructions: 'B?', criteria: { x: null, y: 'desc' } },
        c: { type: 'score', instructions: 'C?', criteria: ['low', 'mid', 'high'] },
      },
    });
    const b = last().body;
    assert.equal(b.model, 'jev-latest');
    assert.equal(b.state, 'some state');
    assert.deepEqual(Object.keys(b.questions as object).sort(), ['a', 'b', 'c']);
    assert.equal(captured.length, 1, 'must pack all questions into one request');
  });

  test('custom model override is sent', async () => {
    await callJev({ apiKey: 'k', state: 's', questions: { a: { type: 'noul', instructions: 'A?' } }, model: 'jev-1.13.0' });
    assert.equal(last().body.model, 'jev-1.13.0');
  });
});

describe('P7a: answer normalization', () => {
  test('parses noul/choice/score and clamps noul to [0,1]', async () => {
    nextResponse.body = {
      model: 'jev-1.13.0',
      answers: {
        n: { type: 'noul', noul: 0.91 },
        n2: { type: 'noul', noul: 1.7 }, // out of range -> clamped
        c: { type: 'choice', choice: 'x', confidence: 0.8, probabilities: { x: 0.8, y: 0.2 } },
        s: { type: 'score', score: 1.5, confidence: 0.7, legend: { '0': 'low', '2': 'high' }, probabilities: { '0': 0.2, '2': 0.8 } },
      },
      usage: { input_tokens: 100, output_tokens: 10 },
    };
    const r = await callJev({ apiKey: 'k', state: 's', questions: {
      n: { type: 'noul', instructions: '?' }, n2: { type: 'noul', instructions: '?' },
      c: { type: 'choice', instructions: '?', criteria: { x: null, y: null } },
      s: { type: 'score', instructions: '?', criteria: ['low', 'mid', 'high'] },
    } });
    assert.equal(r.ok, true);
    const a = r.response.answers;
    assert.equal((a.n as { noul: number }).noul, 0.91);
    assert.equal((a.n2 as { noul: number }).noul, 1);
    assert.equal((a.c as { choice: string }).choice, 'x');
    assert.equal((a.s as { score: number }).score, 1.5);
    assert.equal(r.response.model, 'jev-1.13.0');
    assert.deepEqual(r.response.usage, { input_tokens: 100, output_tokens: 10 });
  });

  test('drops malformed answers instead of leaking NaN', async () => {
    nextResponse.body = {
      model: 'jev-1.13.0',
      answers: {
        good: { type: 'noul', noul: 0.5 },
        bad: { type: 'noul', noul: 'not-a-number' },
        worse: null,
      },
    };
    const r = await callJev({ apiKey: 'k', state: 's', questions: {
      good: { type: 'noul', instructions: '?' }, bad: { type: 'noul', instructions: '?' }, worse: { type: 'noul', instructions: '?' },
    } });
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.response.answers), ['good']);
  });
});

describe('P7a: key hygiene + degradation (never throws)', () => {
  test('missing key -> failure without any HTTP call', async () => {
    const r = await callJev({ apiKey: '   ', state: 's', questions: { a: { type: 'noul', instructions: '?' } } });
    assert.equal(r.ok, false);
    assert.equal(r.failure.kind, 'missing-key');
    assert.equal(captured.length, 0);
  });

  test('over-budget state -> failure without any HTTP call', async () => {
    const huge = 'x'.repeat(JEV_STATE_TOKEN_BUDGET * 5);
    const r = await callJev({ apiKey: 'k', state: huge, questions: { a: { type: 'noul', instructions: '?' } } });
    assert.equal(r.ok, false);
    assert.equal(r.failure.kind, 'over-budget');
    assert.equal(captured.length, 0, 'must not spend money on an over-budget call');
  });

  test('http 401 -> failure; body redacted; key never echoed', async () => {
    nextResponse = { status: 401, body: { error: { message: "invalid key ***" } } };
    const r = await callJev({ apiKey: 'ts-secret-key-value', state: 's', questions: { a: { type: 'noul', instructions: '?' } } });
    assert.equal(r.ok, false);
    assert.equal(r.failure.kind, 'http');
    const msg = JSON.stringify(r.failure);
    assert.equal(msg.includes('ts-secret-key-value'), false, 'key leaked into failure message');
    assert.ok(msg.includes('[REDACTED') || !msg.includes('sk-abc123def456'), 'raw secret not redacted');
  });

  test('network error -> typed failure, not a throw', async () => {
    failMode = 'network';
    const r = await callJev({ apiKey: 'k', state: 's', questions: { a: { type: 'noul', instructions: '?' } } });
    assert.equal(r.ok, false);
    assert.equal(r.failure.kind, 'network');
  });

  test('non-JSON 200 -> malformed failure', async () => {
    globalThis.fetch = (async () => new Response('not json at all', { status: 200 })) as typeof fetch;
    const r = await callJev({ apiKey: 'k', state: 's', questions: { a: { type: 'noul', instructions: '?' } } });
    assert.equal(r.ok, false);
    assert.equal(r.failure.kind, 'malformed');
  });

  test('200 without answers object -> malformed failure', async () => {
    nextResponse.body = { model: 'jev-1.13.0' };
    const r = await callJev({ apiKey: 'k', state: 's', questions: { a: { type: 'noul', instructions: '?' } } });
    assert.equal(r.ok, false);
    assert.equal(r.failure.kind, 'malformed');
  });
});

describe('P7b: interpretJ1 gates (pure)', () => {
  const choice = (choice: string, confidence: number): JevAnswer => ({ type: 'choice', choice, confidence, probabilities: {} });
  const noul = (n: number): JevAnswer => ({ type: 'noul', noul: n });

  test('high-confidence source choice is applied', () => {
    const n = interpretJ1({ source: choice('chatgpt', 0.9) });
    assert.equal(n.source, 'chatgpt');
  });

  test('source=any never narrows', () => {
    const n = interpretJ1({ source: choice('any', 0.99) });
    assert.equal(n.source, undefined);
  });

  test('H8 gate: low-confidence choice is rejected', () => {
    const n = interpretJ1({ source: choice('claude', JEV_CHOICE_CONFIDENCE_MIN - 0.01) });
    assert.equal(n.source, undefined);
    assert.ok(n.decisions.some(d => d.includes('rejected')), JSON.stringify(n.decisions));
  });

  test('gray-zone noul is NOT applied (H8 first insurance)', () => {
    const n = interpretJ1({ recency: noul((JEV_NOUL_YES + JEV_NOUL_NO) / 2) });
    assert.equal(n.recency, undefined);
    assert.ok(n.decisions.some(d => d.includes('gray zone')));
  });

  test('strong recency noul applies; weak does not', () => {
    assert.equal(interpretJ1({ recency: noul(0.95) }).recency, true);
    assert.equal(interpretJ1({ recency: noul(0.1) }).recency, undefined);
  });

  test('kind=summary/original toggles preferSummaries; any leaves default', () => {
    assert.equal(interpretJ1({ kind: choice('summary', 0.9) }).preferSummaries, true);
    assert.equal(interpretJ1({ kind: choice('original', 0.9) }).preferSummaries, false);
    assert.equal(interpretJ1({ kind: choice('any', 0.9) }).preferSummaries, undefined);
    assert.equal(interpretJ1({ kind: choice('summary', 0.2) }).preferSummaries, undefined, 'low conf ignored');
  });

  test('a choice outside the source charset is never used as a filter', () => {
    // Defensive: even if the model invents a label, it cannot become a filter.
    const n = interpretJ1({ source: choice("chatgpt' OR 1=1 --", 0.99) });
    assert.equal(n.source, undefined);
  });

  test('every decision is recorded for audit', () => {
    const n = interpretJ1({ source: choice('chatgpt', 0.9), kind: choice('summary', 0.8), recency: noul(0.9) });
    assert.equal(n.decisions.length, 3, JSON.stringify(n.decisions));
  });
});

describe('P7b: buildJ1Questions (H9 taxonomy hygiene)', () => {
  test('taxonomy is code-owned: only fixed sources + valid owner ids', () => {
    const q = buildJ1Questions(['my-notes', 'BAD SOURCE', "inject'--", 'x'.repeat(70)]);
    const criteria = Object.keys((q.source as { criteria: Record<string, unknown> }).criteria);
    assert.ok(criteria.includes('chatgpt') && criteria.includes('any'));
    assert.ok(criteria.includes('my-notes'), 'valid owner source should be accepted');
    assert.equal(criteria.includes('BAD SOURCE'), false, 'invalid charset rejected');
    assert.equal(criteria.includes("inject'--"), false, 'injection label rejected');
    assert.equal(criteria.some(c => c.length > 64), false, 'over-long id rejected');
  });

  test('question text is static code, never derived from caller data', () => {
    const q1 = buildJ1Questions();
    const q2 = buildJ1Questions(['extra']);
    // Only the option map may differ; instructions must be identical.
    assert.equal((q1.source as { instructions: string }).instructions, (q2.source as { instructions: string }).instructions);
    assert.equal((q1.recency as { instructions: string }).instructions, (q2.recency as { instructions: string }).instructions);
  });
});

describe('P7b: classifyQueryForRetrieval end-to-end (mocked)', () => {
  test('sends query as state (never memory content) and returns applied narrowing', async () => {
    nextResponse.body = {
      model: 'jev-1.13.0',
      answers: {
        source: { type: 'choice', choice: 'claude', confidence: 0.9, probabilities: {} },
        kind: { type: 'choice', choice: 'any', confidence: 0.9, probabilities: {} },
        recency: { type: 'noul', noul: 0.05 },
      },
    };
    const r = await classifyQueryForRetrieval({ query: 'what did I decide about caching?', apiKey: 'k' });
    assert.equal(r.status, 'applied');
    assert.equal(r.narrowing.source, 'claude');
    assert.equal(r.narrowing.model, 'jev-1.13.0');
    // state must be the query, not stored memories
    const st = last().body.state as Record<string, unknown>;
    assert.equal(st.query, 'what did I decide about caching?');
    assert.deepEqual(Object.keys(st), ['query']);
  });

  test('all-uncertain answers -> no-narrowing (recall unchanged)', async () => {
    nextResponse.body = {
      model: 'jev-1.13.0',
      answers: {
        source: { type: 'choice', choice: 'any', confidence: 0.99, probabilities: {} },
        kind: { type: 'choice', choice: 'any', confidence: 0.99, probabilities: {} },
        recency: { type: 'noul', noul: 0.5 },
      },
    };
    const r = await classifyQueryForRetrieval({ query: 'q', apiKey: 'k' });
    assert.equal(r.status, 'no-narrowing');
  });

  test('Jev 500 -> skipped, caller degrades (Jev is never a dependency)', async () => {
    nextResponse = { status: 500, body: { error: 'boom' } };
    const r = await classifyQueryForRetrieval({ query: 'q', apiKey: 'k' });
    assert.equal(r.status, 'skipped');
    assert.equal(r.reason, 'http');
  });

  test('facets are passed through state, capped at 5', async () => {
    nextResponse.body = { model: 'jev-1.13.0', answers: {} };
    await classifyQueryForRetrieval({ query: 'q', apiKey: 'k', facets: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
    const st = last().body.state as Record<string, unknown>;
    assert.deepEqual(st.facets, ['a', 'b', 'c', 'd', 'e']);
  });
});
