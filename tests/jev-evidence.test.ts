/**
 * J2 evidence-gating tests (design v5 §17, P7c) — wire-level with mocked fetch.
 * Not committed to CI beyond `npm test`; no network.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { judgeEvidence, interpretJ2, J2_KEEP_YES, J2_KEEP_NO, J2_ANSWERABLE_MIN, J2_ENTRY_CHAR_CAP, J2_MAX_CANDIDATES } from '../src/lib/rag/jev-evidence';
import type { JevAnswer } from '../src/lib/providers/jev';

const realFetch = globalThis.fetch;
let lastBody: Record<string, unknown> = {};
let lastHeaders: Record<string, string> = {};
let nextAnswers: Record<string, unknown> = {};
let nextStatus = 200;

beforeEach(() => {
  lastBody = {};
  lastHeaders = {};
  nextAnswers = {};
  nextStatus = 200;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    lastHeaders = {};
    new Headers(init?.headers).forEach((v, k) => { lastHeaders[k.toLowerCase()] = v; });
    if (typeof init?.body === 'string') { try { lastBody = JSON.parse(init.body); } catch { lastBody = {}; } }
    return new Response(JSON.stringify({ model: 'jev-1.13.0', answers: nextAnswers, usage: { input_tokens: 50 } }), {
      status: nextStatus, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

const noul = (n: number): JevAnswer => ({ type: 'noul', noul: n });

describe('P7c: interpretJ2 (pure)', () => {
  test('thresholds: keep >= 0.7, drop <= 0.3, gray between', () => {
    const r = interpretJ2(
      {
        c0: noul(J2_KEEP_YES + 0.25),
        c1: noul(J2_KEEP_NO - 0.2),
        c2: noul((J2_KEEP_YES + J2_KEEP_NO) / 2),
        answerable: noul(0.8),
      },
      ['c0', 'c1', 'c2']
    );
    assert.deepEqual(r.kept.map(k => k.id), ['c0']);
    assert.deepEqual(r.dropped.map(k => k.id), ['c1']);
    assert.deepEqual(r.gray.map(k => k.id), ['c2']);
    assert.equal(r.answerable, 0.8);
  });

  test('missing answer -> excluded from keep set (fail-safe)', () => {
    const r = interpretJ2({ c0: noul(0.9), answerable: noul(0.9) }, ['c0', 'c1']);
    assert.equal(r.kept.length, 1);
    assert.equal(r.kept[0].id, 'c0');
  });

  test('missing answerable -> 0 (insufficient, fail-safe)', () => {
    const r = interpretJ2({ c0: noul(0.9) }, ['c0']);
    assert.equal(r.answerable, 0);
  });
});

describe('P7c: judgeEvidence (wire)', () => {
  const cands = [
    { id: 'c0', text: 'The deployment target is Vercel.' },
    { id: 'c1', text: 'Unrelated cooking recipe.' },
  ];

  test('ONE packed request with one noul per candidate + answerable', async () => {
    nextAnswers = { c0: { type: 'noul', noul: 0.93 }, c1: { type: 'noul', noul: 0.05 }, answerable: { type: 'noul', noul: 0.8 } };
    const r = await judgeEvidence({ query: 'where do I deploy?', candidates: cands, apiKey: 'k' });
    assert.equal(r.ok, true);
    const qs = lastBody.questions as Record<string, { type: string }>;
    assert.deepEqual(Object.keys(qs).sort(), ['answerable', 'c0', 'c1']);
    assert.equal(qs.c0.type, 'noul');
    assert.equal(qs.answerable.type, 'noul');
  });

  test('candidate texts truncated to the entry cap', async () => {
    nextAnswers = { c0: { type: 'noul', noul: 0.9 }, answerable: { type: 'noul', noul: 0.9 } };
    const big = [{ id: 'c0', text: 'x'.repeat(J2_ENTRY_CHAR_CAP * 3) }];
    await judgeEvidence({ query: 'q', candidates: big, apiKey: 'k' });
    const st = lastBody.state as { candidates: Array<{ text: string }> };
    assert.equal(st.candidates[0].text.length, J2_ENTRY_CHAR_CAP);
  });

  test('candidate list capped at J2_MAX_CANDIDATES', async () => {
    nextAnswers = { answerable: { type: 'noul', noul: 0.9 } };
    const many = Array.from({ length: J2_MAX_CANDIDATES + 10 }, (_, i) => ({ id: `c${i}`, text: 't' }));
    await judgeEvidence({ query: 'q', candidates: many, apiKey: 'k' });
    const st = lastBody.state as { candidates: unknown[] };
    assert.equal(st.candidates.length, J2_MAX_CANDIDATES);
  });

  test('sufficient=true when answerable >= threshold', async () => {
    nextAnswers = { c0: { type: 'noul', noul: 0.9 }, c1: { type: 'noul', noul: 0.1 }, answerable: { type: 'noul', noul: J2_ANSWERABLE_MIN + 0.1 } };
    const r = await judgeEvidence({ query: 'q', candidates: cands, apiKey: 'k' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.sufficient, true);
    assert.equal(r.result.kept.length, 1);
    assert.equal(r.result.dropped.length, 1);
  });

  test('sufficient=false when answerable below threshold -> caller short-circuits', async () => {
    nextAnswers = { c0: { type: 'noul', noul: 0.4 }, c1: { type: 'noul', noul: 0.2 }, answerable: { type: 'noul', noul: 0.05 } };
    const r = await judgeEvidence({ query: 'q', candidates: cands, apiKey: 'k' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.sufficient, false);
    assert.ok(r.result.answerable < J2_ANSWERABLE_MIN);
  });

  test('empty candidates -> failure without HTTP call', async () => {
    const r = await judgeEvidence({ query: 'q', candidates: [], apiKey: 'k' });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.failure.kind, 'no-candidates');
    assert.deepEqual(lastBody, {});
  });

  test('http 500 -> failure (degradation path), key not echoed', async () => {
    nextStatus = 500;
    const r = await judgeEvidence({ query: 'q', candidates: cands, apiKey: 'ts-secret-key' });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.failure.kind, 'http');
    assert.equal(JSON.stringify(r.failure).includes('ts-secret-key'), false);
  });

  test('question text is static; only state carries the (untrusted) data', async () => {
    nextAnswers = { answerable: { type: 'noul', noul: 0.9 } };
    await judgeEvidence({ query: 'q1', candidates: cands, apiKey: 'k' });
    const q1 = JSON.stringify(lastBody.questions);
    await judgeEvidence({ query: 'totally different query', candidates: [{ id: 'zz', text: 'other' }], apiKey: 'k' });
    const q2 = JSON.stringify(lastBody.questions);
    // ids differ (candidate ids) but instruction TEXT is identical modulo id
    const instr1 = ((lastBody.questions as Record<string, { instructions?: string }>)['answerable']?.instructions);
    assert.equal(q1.includes('totally different query'), false);
    assert.equal(q2.includes('q1'), false);
    assert.ok(instr1 && instr1.includes('ONLY the candidates'));
  });
});
