/**
 * Compaction of a private pass's tail (compactPrivateTail) and the pass's
 * side request (`complete`) its summary calls go through.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { NormalizedMessage, NormalizedRequest, NormalizedResponse } from '@animalabs/membrane';
import { MembraneError } from '@animalabs/membrane';
import {
  AgentFramework,
  compactPrivateTail,
  isContextLengthRefusal,
  type CompactablePrivatePass,
  type CompactionChain,
} from '../src/index.js';
import { MockMembrane, createMockResponse } from './helpers/mock-membrane.js';

const msg = (participant: string, text: string): NormalizedMessage => ({ participant, content: [{ type: 'text', text }] });

/** Opening prompt, then `rounds` rounds of a reply and the Host's answer to it. */
function tailOf(rounds: number): NormalizedMessage[] {
  const out = [msg('Host', 'opening prompt')];
  for (let i = 1; i <= rounds; i++) out.push(msg('Claude', `reply ${i}`), msg('Host', `results ${i}`));
  return out;
}

const fakePass = (calls: NormalizedRequest[] = []): CompactablePrivatePass => ({
  base: { messages: [], config: { model: 'base-model', maxTokens: 1000 }, assistantParticipant: 'Claude' } as unknown as NormalizedRequest,
  complete: async (request) => {
    calls.push(request);
    return createMockResponse([{ type: 'text', text: 'summary text' }]) as NormalizedResponse;
  },
});

function recordingChain(summary = 'S'): { chain: CompactionChain; spans: string[][]; previous: Array<string | undefined>; models: Array<string | undefined> } {
  const spans: string[][] = [];
  const previous: Array<string | undefined> = [];
  const models: Array<string | undefined> = [];
  const chain: CompactionChain = async (span, prev, options) => {
    spans.push(span.map((m) => (m.content[0] as { text: string }).text));
    previous.push(prev);
    models.push(options.model);
    assert.equal(options.isAgent({ participant: 'Claude', content: [] }), true);
    assert.equal(options.isAgent({ participant: 'Host', content: [] }), false);
    return { summary: `${summary}${spans.length}`, method: 'summarized', model: options.model ?? null };
  };
  return { chain, spans, previous, models };
}

describe('compactPrivateTail', () => {
  it('keeps the head and the last rounds, and replaces the rounds between with one note', async () => {
    const { chain, spans, models } = recordingChain();
    const tail = tailOf(5);
    const result = await compactPrivateTail(fakePass(), tail, { compact: chain, keepRecentRounds: 2 });
    assert.ok(result);
    assert.deepEqual(spans[0], ['reply 1', 'results 1', 'reply 2', 'results 2', 'reply 3', 'results 3']);
    assert.deepEqual(models, ['base-model']);
    assert.deepEqual(result.tail.map((m) => (m.content[0] as { text: string }).text.split('\n\n').at(-1)),
      ['opening prompt', 'S1', 'reply 4', 'results 4', 'reply 5', 'results 5']);
    assert.equal(result.tail[1]!.participant, 'Context Manager');
    assert.deepEqual(result.replaced, { from: 1, to: 7 });
    assert.equal(tail.length, 11, 'the tail given is not changed');
  });

  it('folds the previous note in: its summary is updated, not summarized again', async () => {
    const { chain, spans, previous } = recordingChain();
    const first = await compactPrivateTail(fakePass(), tailOf(4), { compact: chain, keepRecentRounds: 1 });
    assert.ok(first);
    const grown = [...first.tail, msg('Claude', 'reply 5'), msg('Host', 'results 5'), msg('Claude', 'reply 6'), msg('Host', 'results 6')];
    const second = await compactPrivateTail(fakePass(), grown, { compact: chain, keepRecentRounds: 1, previous: first.compaction });
    assert.ok(second);
    assert.deepEqual(previous, [undefined, 'S1']);
    assert.deepEqual(spans[1], ['reply 4', 'results 4', 'reply 5', 'results 5']);
    assert.equal(second.tail.filter((m) => m.participant === 'Context Manager').length, 1, 'one note only');
    assert.equal(second.tail.length, 4);
  });

  it('returns null when every round after the head is kept', async () => {
    const { chain, spans } = recordingChain();
    assert.equal(await compactPrivateTail(fakePass(), tailOf(2), { compact: chain, keepRecentRounds: 2 }), null);
    assert.equal(spans.length, 0);
  });

  it('sends the chain\'s summary calls through the pass, and hands it the deterministic hook', async () => {
    const calls: NormalizedRequest[] = [];
    let hookSeen = false;
    const chain: CompactionChain = async (span, prev, options) => {
      const response = await options.membrane.complete({ messages: [msg('Context Manager', 'summarize')], config: { model: options.model!, maxTokens: 10 } } as NormalizedRequest);
      hookSeen = options.deterministicSummary?.(span, prev) === 'ledger';
      return { summary: (response.content[0] as { text: string }).text, method: 'summarized', model: options.model ?? null };
    };
    const result = await compactPrivateTail(fakePass(calls), tailOf(3), { compact: chain, keepRecentRounds: 1, model: 'cheap', deterministicSummary: () => 'ledger' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.config?.model, 'cheap');
    assert.equal(hookSeen, true);
    assert.match((result!.tail[1]!.content[0] as { text: string }).text, /summary text$/);
  });
});

describe('isContextLengthRefusal', () => {
  it('knows membrane\'s context_length, a 413 and the usual provider words, also as a cause', () => {
    assert.equal(isContextLengthRefusal(new MembraneError({ type: 'context_length', message: 'x', retryable: false } as never)), true);
    assert.equal(isContextLengthRefusal(Object.assign(new Error('nope'), { httpStatus: 413 })), true);
    assert.equal(isContextLengthRefusal(new Error('prompt is too long: 210000 tokens > 200000 maximum')), true);
    assert.equal(isContextLengthRefusal(new Error('wrapped', { cause: { type: 'context_length' } })), true);
    assert.equal(isContextLengthRefusal(new Error('rate limited')), false);
    assert.equal(isContextLengthRefusal(undefined), false);
  });
});

describe('a private pass\'s side request (complete)', () => {
  let tempDir: string;
  let membrane: MockMembrane;
  let framework: AgentFramework | undefined;
  const quiet = { log: console.log, error: console.error, warn: console.warn };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'private-round-compaction-'));
    membrane = new MockMembrane();
    console.log = () => {}; console.error = () => {}; console.warn = () => {};
  });
  afterEach(async () => {
    try { await framework?.stop(); } finally {
      framework = undefined;
      Object.assign(console, quiet);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function boot(): Promise<AgentFramework> {
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'test.chronicle'),
      membrane: membrane.asMembrane(),
      agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.' }],
      modules: [],
      syncIntervalMs: 0,
    });
    framework.start();
    return framework;
  }

  it('sends the request as given through the resident\'s transport', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout');
    assert.ok(pass.ok, pass.ok ? '' : pass.declined);
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'side answer' }]));
    const request = { messages: [msg('Context Manager', 'SIDE-REQUEST')], system: 'summarizer', config: { model: 'cheap', maxTokens: 50 } } as NormalizedRequest;
    const response = await pass.complete(request);
    assert.equal((response.content[0] as { text: string }).text, 'side answer');
    assert.equal(membrane.calls.length, 1);
    assert.equal(membrane.calls[0]!.system, 'summarizer');
    assert.ok(!JSON.stringify(membrane.calls[0]!.messages).includes('You are scout'), 'the base is not added');
  });

  it('is withdrawn once the pass\'s hold has ended', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(pass.ok && pass.hold);
    pass.hold.release();
    await assert.rejects(pass.complete({ messages: [msg('Context Manager', 'x')], config: { model: 'cheap', maxTokens: 5 } } as NormalizedRequest), /withdrawn/);
    assert.equal(membrane.calls.length, 0);
  });

  it('runs under the pass with compactPrivateTail', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout');
    assert.ok(pass.ok);
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'model summary' }]));
    const chain: CompactionChain = async (_span, _prev, options) => {
      const response = await options.membrane.complete({ messages: [msg('Context Manager', 'summarize')], config: { model: options.model!, maxTokens: 10 } } as NormalizedRequest);
      return { summary: (response.content[0] as { text: string }).text, method: 'summarized', model: options.model ?? null };
    };
    const result = await compactPrivateTail(pass, tailOf(3), { compact: chain, keepRecentRounds: 1, roundParticipant: 'Claude' });
    assert.ok(result);
    assert.equal(membrane.calls.length, 1);
    assert.equal(membrane.calls[0]!.config?.model, 'test-model', 'the base\'s model by default');
    assert.match((result.tail[1]!.content[0] as { text: string }).text, /model summary$/);
  });
});
