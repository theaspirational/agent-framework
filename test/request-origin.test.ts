/** A provider request says whose it is, so a host's beforeRequest hook can tell the agents and the framework's side calls apart. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
import { AgentFramework, markRequestOrigin, requestOriginOf, type RequestOrigin } from '../src/index.js';

describe('the origin of a provider request', () => {
  it('is on the object alone: in no copy, no key and no serialized body', () => {
    const request = { messages: [], config: { model: 'm', maxTokens: 1 } };
    assert.equal(requestOriginOf(request), undefined);
    assert.equal(requestOriginOf(undefined), undefined);
    assert.equal(markRequestOrigin(request, { kind: 'agent', agent: 'a' }), request);
    assert.deepEqual(requestOriginOf(request), { kind: 'agent', agent: 'a' });
    assert.deepEqual(Object.keys(request), ['messages', 'config']);
    assert.equal(JSON.stringify(request), JSON.stringify({ messages: [], config: { model: 'm', maxTokens: 1 } }));
    assert.equal(requestOriginOf({ ...request }), undefined);
    markRequestOrigin(request, { kind: 'side', by: 'x' });
    assert.deepEqual(requestOriginOf(request), { kind: 'side', by: 'x' });
    const frozen = Object.freeze({ messages: [] });
    assert.equal(requestOriginOf(markRequestOrigin(frozen, { kind: 'side', by: 'x' })), undefined);
  });

  it("names the agent of each round, a subagent's own name too, and what makes a side call and for whom", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'af-origin-'));
    const seen: (RequestOrigin | undefined)[] = [];
    const membrane = new Membrane(new MockAdapter({ defaultResponse: 'ok' }), { formatter: new NativeFormatter(),
      hooks: { beforeRequest: (request, raw) => { seen.push(requestOriginOf(request)); return raw; } } });
    const framework = await AgentFramework.create({ storePath: join(dir, 'store'), membrane, agents: [{ name: 'agent', model: 'mock', systemPrompt: 'x' }], modules: [] });
    try {
      framework.start();
      const { agent, contextManager, cleanup } = await framework.createEphemeralAgent({ name: 'helper-1', model: 'mock', systemPrompt: 'help' });
      contextManager.addMessage('user', [{ type: 'text', text: 'hi' }]);
      await framework.runEphemeralToCompletion(agent, contextManager);
      cleanup();
      framework.getAgent('agent')!.getContextManager().addMessage('user', [{ type: 'text', text: 'hello' }]);
      (framework as unknown as { pendingRequests: unknown[] }).pendingRequests.push({ agentName: 'agent', reason: 'test', source: 'test', timestamp: Date.now() });
      await framework.runUntilIdle();
      const internals = framework as unknown as Record<'auxiliaryMembraneFor', (name: string) => Membrane>;
      const request = () => ({ messages: [{ participant: 'user', content: [{ type: 'text' as const, text: 'sum up' }] }], config: { model: 'mock', maxTokens: 10 } });
      await internals.auxiliaryMembraneFor('agent').complete(request());
      // A caller that says what it is keeps its own word.
      await internals.auxiliaryMembraneFor('agent').complete(markRequestOrigin(request(), { kind: 'side', by: 'mine' }));
    } finally {
      await framework.stop();
      rmSync(dir, { recursive: true, force: true });
    }
    const named = seen.map((origin) => JSON.stringify(origin));
    assert.ok(named.includes('{"kind":"agent","agent":"helper-1"}'), named.join());
    assert.ok(named.includes('{"kind":"agent","agent":"agent"}'), named.join());
    assert.deepEqual(named.slice(-2), ['{"kind":"side","by":"context","agent":"agent"}', '{"kind":"side","by":"mine"}']);
  });
});
