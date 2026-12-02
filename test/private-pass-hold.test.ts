/**
 * A Host-owned private pass that opts in to hold ordinary starts
 * (openPrivateMainRound's `holdOrdinaryStarts`): an ordinary wake that
 * arrives while the hold stands waits at the scheduler's busy test, as for a
 * turn alive, and starts once the hold ends, with no further inbound; the
 * pass's own sends and the gaps between them run undisturbed. An ordinary
 * start that acquired admission first wins (the pass declines). Without the
 * option nothing changes: a wake in a gap starts, and the next send is
 * withdrawn.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { NormalizedMessage, NormalizedRequest, YieldingStream } from '@animalabs/membrane';
import { AgentFramework } from '../src/index.js';
import type { InferenceRequest, Module, ProcessEvent } from '../src/index.js';
import { HeldStream, MockMembrane, createMockResponse } from './helpers/mock-membrane.js';

type Internals = {
  pendingRequests: InferenceRequest[];
  withAuxiliaryAdmission<T>(name: string, run: () => Promise<T>): Promise<T>;
  getHostModeStatus(): { parkedAdmissions: number };
};

const TAIL = 'PRIVATE-TAIL';
const tail = (n: number): NormalizedMessage[] => [
  { participant: 'User', content: [{ type: 'text', text: `${TAIL} ${n}` }] } as NormalizedMessage,
];
const isPrivate = (r: NormalizedRequest): boolean => JSON.stringify(r.messages ?? []).includes(TAIL);
const texts = (r: NormalizedRequest): string => JSON.stringify(r.messages);

async function until(cond: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Drain a private round's stream; resolves with the number of events read. */
async function drain(stream: YieldingStream): Promise<number> {
  let n = 0;
  for await (const _event of stream) n++;
  return n;
}

/** Ingress as a channel module makes it: the message is stored, and a wake requested. */
const ingress: Module = {
  name: 'ingress',
  async start() {},
  async stop() {},
  getTools() { return []; },
  async handleToolCall() { return { success: false, isError: true, error: 'none' }; },
  async onProcess(event: ProcessEvent) {
    return event.type === 'external-message'
      ? { addMessages: [{ participant: 'User', content: (event as { content: unknown }).content }], requestInference: true }
      : {};
  },
} as unknown as Module;

describe('private pass hold on ordinary starts (openPrivateMainRound holdOrdinaryStarts)', () => {
  let tempDir: string;
  let membrane: MockMembrane;
  let framework: AgentFramework | undefined;
  const quiet = { log: console.log, error: console.error, warn: console.warn };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'private-pass-hold-'));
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

  async function boot(agents: Array<{ name: string; primaryWaitsForAuxiliary?: boolean }> = [{ name: 'scout' }]): Promise<AgentFramework> {
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'test.chronicle'),
      membrane: membrane.asMembrane(),
      agents: agents.map((a) => ({ model: 'test-model', systemPrompt: `You are ${a.name}.`, ...a })),
      modules: [ingress],
      syncIntervalMs: 0,
    });
    framework.start();
    return framework;
  }
  const ordinaryCalls = (): NormalizedRequest[] => membrane.calls.filter((r) => !isPrivate(r));
  const privateCalls = (): NormalizedRequest[] => membrane.calls.filter(isPrivate);

  it('holds a wake that arrives during the pass (sends and the gap between them run), then starts it once released, with no further inbound', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(pass.ok, pass.ok ? '' : pass.declined);
    assert.ok(pass.hold, 'the opt-in hands out a hold');
    assert.equal(pass.hold.signal.aborted, false);

    // A message arrives: it is stored as ever, and its wake is requested.
    f.pushEvent({ type: 'external-message', source: 'test', content: [{ type: 'text', text: 'hello while held' }], metadata: {}, triggerInference: true } as unknown as ProcessEvent);
    await until(() => JSON.stringify(f.getAgent('scout')!.getContextManager().getAllMessages()).includes('hello while held'), 'the inbound message to be stored');
    await sleep(80); // many scheduler passes
    assert.equal(ordinaryCalls().length, 0, 'no ordinary start while the pass holds the resident');

    assert.equal(await pass.send(tail(1), drain), 0);
    await sleep(60); // the gap between the pass's own rounds
    assert.equal(ordinaryCalls().length, 0, 'nor in the gap between its rounds');
    await pass.send(tail(2), drain);
    assert.equal(privateCalls().length, 2, 'both private rounds were sent');
    assert.ok(!texts(privateCalls()[1]!).includes('hello while held'), 'the frozen base is unchanged by the held wake');

    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'answered after the pass' }]));
    pass.hold.release();
    assert.equal(pass.hold.signal.aborted, true);
    await until(() => ordinaryCalls().length === 1, 'the held wake to start once released');
    assert.ok(texts(ordinaryCalls()[0]!).includes('hello while held'), 'the ordinary round carries the stored inbound text');
    await sleep(80);
    assert.equal(ordinaryCalls().length, 1, 'one ordinary start: no second wake');
    await assert.rejects(pass.send(tail(3), drain), /hold ended \(released\)/, 'a send after release is fenced');
    assert.equal(privateCalls().length, 2);
  });

  it('a timeout ends the hold: the held wake starts once, with no retry or second wake, and a later send is fenced', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 150 } });
    assert.ok(pass.ok && pass.hold);
    (f as unknown as Internals).pendingRequests.push({ agentName: 'scout', reason: 'mcpl:channel-incoming', source: 'test', timestamp: Date.now() });
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'after the timeout' }]));

    await pass.send(tail(1), drain);
    await sleep(40);
    assert.equal(ordinaryCalls().length, 0, 'held until the timeout');
    await until(() => pass.hold!.signal.aborted, 'the hold to time out');
    assert.match(String((pass.hold.signal.reason as Error).message), /timed out after 150ms/);
    await until(() => ordinaryCalls().length === 1, 'the held wake to start after the timeout');
    await sleep(80);
    assert.equal(ordinaryCalls().length, 1, 'started once, not twice');
    await assert.rejects(pass.send(tail(2), drain), /hold ended \(timed out after 150ms\)/);
  });

  it('a round in flight when the hold ends has its stream cancelled; its consumer settles on its own', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(pass.ok && pass.hold);
    // One response with a tool call keeps the mock stream waiting (for
    // tool results) after its first events, as a long provider read would.
    membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'toolu_x', name: 'noop', input: {} }], 'tool_use'));
    let entered!: () => void;
    const reading = new Promise<void>((r) => { entered = r; });
    const sent = pass.send(tail(1), async (stream) => {
      const seen: string[] = [];
      for await (const event of stream) {
        seen.push(event.type);
        if (event.type === 'tool-calls') entered();
      }
      return { seen, abortedAtEnd: pass.hold!.signal.aborted };
    });
    await reading;
    pass.hold.release();
    const result = await sent;
    assert.equal(result.seen.at(-1), 'aborted', 'the in-flight stream was cancelled by the hold ending');
    assert.equal(result.abortedAtEnd, true, 'the consumer can see the fence before any late effect');
  });

  it('an ordinary start that acquired admission first wins: the hold is declined, and the start runs', async () => {
    const f = await boot([{ name: 'scout', primaryWaitsForAuxiliary: true }]);
    const i = f as unknown as Internals;
    let releaseAux!: () => void;
    const aux = i.withAuxiliaryAdmission('scout', () => new Promise<void>((r) => { releaseAux = r; }));
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'the earlier wake' }]));
    i.pendingRequests.push({ agentName: 'scout', reason: 'mcpl:channel-incoming', source: 'test', timestamp: Date.now() });
    await until(() => i.getHostModeStatus().parkedAdmissions === 1, 'the wake to acquire admission and park behind the auxiliary call');

    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.equal(pass.ok, false);
    assert.match((pass as { declined: string }).declined, /ordinary start or a provider hold owns provider admission/);

    releaseAux();
    await aux;
    await until(() => ordinaryCalls().length === 1, 'the earlier wake to run');
    // No hold was left behind: a new pass can be held once the turn is done.
    await until(() => f.getAgent('scout')!.state.status === 'idle' && !f.getHostModeStatus().activeTurnAgents.includes('scout'), 'the turn to end');
    const later = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(later.ok && later.hold, later.ok ? '' : later.declined);
    later.hold.release();
  });

  it('an unrelated resident is not held', async () => {
    const f = await boot([{ name: 'scout' }, { name: 'other' }]);
    const i = f as unknown as Internals;
    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(pass.ok && pass.hold);
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'other answers' }]));
    i.pendingRequests.push({ agentName: 'scout', reason: 'mcpl:channel-incoming', source: 'test', timestamp: Date.now() });
    i.pendingRequests.push({ agentName: 'other', reason: 'mcpl:channel-incoming', source: 'test', timestamp: Date.now() });
    await until(() => ordinaryCalls().length === 1, 'the unrelated resident to start');
    assert.ok(JSON.stringify(ordinaryCalls()[0]!).includes('You are other.'), 'the start is the unrelated resident’s');
    assert.ok(i.pendingRequests.some((r) => r.agentName === 'scout'), 'the held resident’s wake is still queued');
    pass.hold.release();
  });

  it('stop() ends the hold and fences later sends', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(pass.ok && pass.hold);
    await f.stop();
    framework = undefined;
    assert.equal(pass.hold.signal.aborted, true);
    await assert.rejects(pass.send(tail(1), drain), /hold ended \(the framework is stopping\)/);
  });

  it('a second held pass on the same resident is declined while the first holds', async () => {
    const f = await boot();
    const first = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(first.ok && first.hold);
    const second = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.equal(second.ok, false);
    assert.match((second as { declined: string }).declined, /another private pass holds the agent/);
    first.hold.release();
  });

  it('rejects an unbounded hold', async () => {
    const f = await boot();
    await assert.rejects(f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: Infinity } }), RangeError);
    await assert.rejects(f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 0 } }), RangeError);
  });

  it('without the option nothing changes: a wake in the gap starts, and the next send is withdrawn', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout');
    assert.ok(pass.ok);
    assert.equal(pass.hold, undefined, 'no hold without the opt-in');
    await pass.send(tail(1), drain);
    // The ordinary round's stream is held open, so its turn stays alive.
    let releaseOrdinary!: () => void;
    const released = new Promise<void>((r) => { releaseOrdinary = r; });
    const streamYielding = membrane.streamYielding.bind(membrane);
    membrane.streamYielding = (request, options) => {
      if (isPrivate(request)) return streamYielding(request, options);
      membrane.calls.push(request);
      return new HeldStream(released, [createMockResponse([{ type: 'text', text: 'ordinary in the gap' }])]);
    };
    (f as unknown as Internals).pendingRequests.push({ agentName: 'scout', reason: 'mcpl:channel-incoming', source: 'test', timestamp: Date.now() });
    try {
      await until(() => ordinaryCalls().length === 1, 'the wake to start in the gap');
      // The ordinary start holds primary admission: the next send is
      // withdrawn (the reported failure, unchanged by default).
      await assert.rejects(pass.send(tail(2), drain), /private round withdrawn: provider admission would wait/);
    } finally {
      releaseOrdinary();
    }
    assert.equal(privateCalls().length, 1);
  });
});
