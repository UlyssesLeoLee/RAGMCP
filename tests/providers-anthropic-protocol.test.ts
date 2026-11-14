/**
 * Wire-level tests for the Anthropic-protocol providers.
 *
 * These guard invariants that types cannot express and that a dependency
 * bump can silently break — most importantly MiniMax CN's auth headers.
 * `@anthropic-ai/sdk` sends `Authorization: Bearer` by default, while
 * api.minimax.cn/anthropic ONLY accepts `x-api-key` (verified live). The
 * override depends on the SDK's internal header-merge order, so package.json
 * pins `~1.5.0` and this test fails loudly if that ever changes.
 *
 * No network: globalThis.fetch is replaced with a recorder that returns canned
 * Anthropic-shaped responses.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { createAIProvider, ProviderCallError } from '../src/lib/providers/ai';
import { config } from '../src/lib/config';

interface Cap {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const captured: Cap[] = [];
const realFetch = globalThis.fetch;

/** M3.1-Flash forces thinking on: the thinking block comes FIRST. */
function cannedMessage() {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'MiniMax-M3.1-Flash',
    content: [
      { type: 'thinking', thinking: 'INTERNAL REASONING must not leak', signature: 'sig' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: 'VISIBLE part1' },
      { type: 'text', text: ' part2' },
    ],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 11, output_tokens: 7 },
  };
}

/** SSE with interleaved thinking_delta and text_delta. */
function cannedSse(): string {
  const events = [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'MiniMax-M3.1-Flash', content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'HIDDEN THINKING' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'STREAM part1' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' part2' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

type Mode = 'ok' | 'sse' | 'unauthorized401';
let mode: Mode = 'ok';

beforeEach(() => {
  captured.length = 0;
  mode = 'ok';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = {};
      }
    }
    captured.push({ url, method: init?.method ?? 'GET', headers, body });

    if (mode === 'unauthorized401') {
      return new Response(
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: "login fail: Please carry the API secret key in the 'X-Api-Key' field" },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      );
    }
    if (mode === 'sse') {
      return new Response(cannedSse(), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(JSON.stringify(cannedMessage()), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const last = () => captured[captured.length - 1];

describe('config resolution', () => {
  test('MiniMax defaults to the China Anthropic protocol', () => {
    assert.equal(config.ai.minimax.protocol, 'anthropic');
    assert.equal(config.ai.minimax.baseUrl, 'https://api.minimax.cn/anthropic');
    assert.equal(config.ai.minimax.chatModel, 'MiniMax-M3.1-Flash');
    assert.equal(config.ai.minimax.maxTokensFloor, 8192);
    assert.equal(config.ai.minimax.effort, 'medium');
  });
});

describe('MiniMax (Anthropic protocol) request shape', () => {
  test('targets api.minimax.cn/anthropic/v1/messages', async () => {
    await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(last().url, 'https://api.minimax.cn/anthropic/v1/messages');
    assert.equal(last().method, 'POST');
  });

  test('authenticates with x-api-key and NO Authorization header', async () => {
    // Regression guard: a future SDK could re-add Authorization and MiniMax
    // would reject every request with "carry the key in X-Api-Key".
    await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(last().headers['x-api-key'], 'test-key-not-real');
    assert.equal('authorization' in last().headers, false, `unexpected headers: ${Object.keys(last().headers)}`);
    assert.ok(last().headers['anthropic-version'], 'anthropic-version must be sent');
  });

  test('sends output_config.effort for M3.1-Flash only', async () => {
    await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.deepEqual(last().body.output_config, { effort: 'medium' });

    // M3's acceptance of output_config is undocumented -> must not be sent.
    await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
      model: 'MiniMax-M3',
    });
    assert.equal(last().body.model, 'MiniMax-M3');
    assert.equal('output_config' in last().body, false, 'effort must not be sent to M3');
  });

  test('floors max_tokens at 8192 but keeps larger explicit values', async () => {
    await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 500,
    });
    assert.equal(last().body.max_tokens, 8192);

    await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 16000,
    });
    assert.equal(last().body.max_tokens, 16000);
  });

  test('never sends temperature (ignored by MiniMax, fixed at 1)', async () => {
    await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.2,
    });
    assert.equal('temperature' in last().body, false);
  });

  test('rejects models the endpoint cannot serve, without an upstream call', async () => {
    const before = captured.length;
    await assert.rejects(
      () => createAIProvider('minimax', 'test-key-not-real').chat({
        messages: [{ role: 'user', content: 'hi' }],
        model: 'MiniMax-Text-01',
      }),
      (err: unknown) => err instanceof ProviderCallError && err.provider === 'minimax'
    );
    assert.equal(captured.length, before, 'must fail fast, no HTTP request');
  });

  test('hoists system messages and keeps the rest in order', async () => {
    await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [
        { role: 'system', content: 'sys prompt' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'prev' },
      ],
    });
    assert.equal(last().body.system, 'sys prompt');
    assert.deepEqual(last().body.messages, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'prev' },
    ]);
  });
});

describe('MiniMax response handling', () => {
  test('joins text blocks and skips thinking blocks', async () => {
    const r = await createAIProvider('minimax', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
    });
    // M3.1-Flash returns a thinking block first: indexing content[0] yields ''.
    assert.equal(r.content, 'VISIBLE part1 part2');
    assert.equal(r.content.includes('INTERNAL REASONING'), false);
    assert.deepEqual(r.usage, { promptTokens: 11, completionTokens: 7, totalTokens: 18 });
  });

  test('streams text deltas only', async () => {
    mode = 'sse';
    const chunks: string[] = [];
    for await (const c of createAIProvider('minimax', 'test-key-not-real').chatStream({
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chunks.push(c);
    }
    assert.equal(chunks.join(''), 'STREAM part1 part2');
    assert.equal(chunks.join('').includes('HIDDEN THINKING'), false);
    assert.equal(last().body.stream, true);
    assert.equal(last().headers['x-api-key'], 'test-key-not-real');
    assert.equal('authorization' in last().headers, false);
  });

  test('wraps upstream 401 as ProviderCallError carrying the status', async () => {
    mode = 'unauthorized401';
    await assert.rejects(
      () => createAIProvider('minimax', 'bad-key').chat({ messages: [{ role: 'user', content: 'hi' }] }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderCallError);
        assert.equal(err.provider, 'minimax');
        assert.equal((err.cause as { status?: number }).status, 401);
        return true;
      }
    );
  });
});

describe('other providers are unaffected', () => {
  test('real Anthropic keeps api.anthropic.com, no floor, no effort', async () => {
    const r = await createAIProvider('anthropic', 'test-key-not-real').chat({
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(last().url, 'https://api.anthropic.com/v1/messages');
    assert.equal(last().body.max_tokens, config.app.maxTokens);
    assert.equal('output_config' in last().body, false);
    // The thinking-skip fix also protects real Anthropic extended thinking.
    assert.equal(r.content, 'VISIBLE part1 part2');
    // Anthropic's own auth header must NOT be stripped by the MiniMax override.
    assert.ok(
      'authorization' in last().headers || 'x-api-key' in last().headers,
      `anthropic lost its auth header: ${Object.keys(last().headers)}`
    );
  });

  test('OpenAI still uses chat/completions and sends temperature', async () => {
    await createAIProvider('openai', 'test-key-not-real')
      .chat({ messages: [{ role: 'user', content: 'hi' }] })
      .catch(() => {
        /* canned body is Anthropic-shaped; only the request is asserted */
      });
    assert.equal(last().url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(last().body.temperature, config.app.temperature);
  });

  test('Nous portal still uses its OpenAI-compatible base URL', async () => {
    await createAIProvider('nous', 'test-key-not-real')
      .chat({ messages: [{ role: 'user', content: 'hi' }] })
      .catch(() => {});
    assert.equal(last().url, `${config.ai.nous.baseUrl}/chat/completions`);
  });
});
