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
import { AgentFramework, PRIVATE_PASS_HOLD_MAX_TIMEOUT_MS } from '../src/index.js';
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

  async function boot(agents: Array<{ name: string; primaryWaitsForAuxiliary?: boolean }> = [{ name: 'scout' }], extra: Module[] = []): Promise<AgentFramework> {
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'test.chronicle'),
      membrane: membrane.asMembrane(),
      agents: agents.map((a) => ({ model: 'test-model', systemPrompt: `You are ${a.name}.`, ...a })),
      modules: [ingress, ...extra],
      syncIntervalMs: 0,
    });
    framework.start();
    return framework;
  }
  const ordinaryCalls = (): NormalizedRequest[] => membrane.calls.filter((r) => !isPrivate(r));
  const privateCalls = (): NormalizedRequest[] => membrane.calls.filter(isPrivate);

  it('opens with an injection that changed since the last request left out, and stores none', async () => {
    let lesson = 'LESSON one';
    const lessons = { ...ingress, name: 'lessons', onProcess: async () => ({}),
      gatherContext: async () => [{ namespace: 'lessons', position: 'afterUser', content: [{ type: 'text', text: lesson }] }] } as unknown as Module;
    membrane.pushResponse(createMockResponse([{ type: 'text', text: 'hi' }]));
    const f = await boot(undefined, [lessons]);
    f.pushEvent({ type: 'external-message', source: 'test', content: [{ type: 'text', text: 'hello' }], metadata: {}, triggerInference: true } as unknown as ProcessEvent);
    await until(() => f.getHostModeStatus().activeTurns === 0 && texts(membrane.calls[0] ?? {} as NormalizedRequest)?.includes('LESSON one'), 'the first turn');
    lesson = 'LESSON two';
    const stored = f.getAgent('scout')!.getContextManager().getMessageCount();
    const pass = await f.openPrivateMainRound('scout');
    assert.ok(pass.ok, pass.ok ? '' : pass.declined);
    await pass.send(tail(1), drain);
    const sent = texts(privateCalls()[0]!);
    assert.ok(sent.includes('LESSON one') && !sent.includes('LESSON two'), sent);
    assert.equal(f.getAgent('scout')!.getContextManager().getMessageCount(), stored);
  });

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

  for (const cancelThrows of [false, true]) {
    it(`a hold that ends synchronously inside the opener withdraws the send: the stream is cancelled once${cancelThrows ? ' (a throwing cancel contained)' : ''}, the consumer is never entered, and admission is released`, async () => {
      const f = await boot();
      const i = f as unknown as Internals & { providerGate(name: string): { auxiliaryInFlight: number } };
      const errors: string[] = [];
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
      const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
      assert.ok(pass.ok && pass.hold);
      membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'toolu_x', name: 'noop', input: {} }], 'tool_use'));
      let cancels = 0;
      let realCancel: (() => void) | undefined;
      const streamYielding = membrane.streamYielding.bind(membrane);
      membrane.streamYielding = (request, options) => {
        const stream = streamYielding(request, options);
        if (!isPrivate(request)) return stream;
        const cancel = stream.cancel.bind(stream);
        realCancel = cancel;
        stream.cancel = () => {
          cancels++;
          if (cancelThrows) throw new Error('adapter cancel failed');
          cancel();
        };
        // The hold ends synchronously inside the opener, before the stream is handed out.
        pass.hold!.release();
        return stream;
      };
      // A consumer that returns at once (it would otherwise read a stream nobody cancelled).
      let entered: { aborted: boolean; cancelsBefore: number } | undefined;
      await assert.rejects(
        pass.send(tail(1), async () => { entered = { aborted: pass.hold!.signal.aborted, cancelsBefore: cancels }; return 0; }),
        (error: Error) => error.name === 'MaintenanceWithdrawnError' && /hold ended \(released\)/.test(error.message),
      );
      assert.ok(realCancel, 'the opener ran');
      assert.equal(entered, undefined, 'the consumer was not entered with a stream whose hold had ended');
      assert.equal(cancels, 1, 'the stream was cancelled once (no double cancel)');
      assert.equal(pass.hold.signal.aborted, true);
      assert.equal(i.providerGate('scout').auxiliaryInFlight, 0, 'auxiliary admission was released');
      if (cancelThrows) {
        assert.ok(errors.some((e) => /private-pass.*cancel threw/.test(e) && /adapter cancel failed/.test(e)), 'the cancel failure was logged');
        realCancel!(); // the stream the failed cancel left running
      }
      await assert.rejects(pass.send(tail(2), drain), /hold ended \(released\)/, 'later sends are fenced');
      assert.equal(privateCalls().length, 1);
    });
  }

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

  it('rejects an unbounded hold, or a timeout outside Node\'s timer range, before taking it', async () => {
    const f = await boot();
    for (const timeoutMs of [Infinity, 0, -1, NaN, 1.5, 2_147_483_648, '100' as unknown as number]) {
      await assert.rejects(f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs } }), RangeError, `timeoutMs ${String(timeoutMs)}`);
    }
    // Nothing was taken: the largest supported timeout opens a hold at once.
    const warnings: string[] = [];
    const onWarning = (w: Error): void => { warnings.push(w.name); };
    process.on('warning', onWarning);
    try {
      assert.equal(PRIVATE_PASS_HOLD_MAX_TIMEOUT_MS, 2_147_483_647);
      const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: PRIVATE_PASS_HOLD_MAX_TIMEOUT_MS } });
      assert.ok(pass.ok && pass.hold, pass.ok ? '' : pass.declined);
      await sleep(20);
      assert.equal(pass.hold.signal.aborted, false, 'the largest timeout is honoured, not clamped to 1ms');
      pass.hold.release();
      const shortest = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 1 } });
      assert.ok(shortest.ok && shortest.hold);
      await until(() => shortest.hold!.signal.aborted, 'the 1ms hold to time out');
    } finally {
      process.off('warning', onWarning);
    }
    assert.ok(!warnings.includes('TimeoutOverflowWarning'), 'no timer overflow');
  });

  it('a timeout whose stream cancel throws is contained: the hold ends, later sends are fenced, other work goes on, and the consumer is not claimed stopped', async () => {
    const f = await boot([{ name: 'scout' }, { name: 'other' }]);
    const i = f as unknown as Internals;
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => { uncaught.push(error); };
    process.on('uncaughtException', onUncaught);
    const errors: string[] = [];
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    try {
      const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 100 } });
      assert.ok(pass.ok && pass.hold);
      membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'toolu_x', name: 'noop', input: {} }], 'tool_use'));
      let cancels = 0;
      let live: YieldingStream | undefined;
      const streamYielding = membrane.streamYielding.bind(membrane);
      membrane.streamYielding = (request, options) => {
        const stream = streamYielding(request, options);
        if (!isPrivate(request)) return stream;
        live = stream;
        const cancel = stream.cancel.bind(stream);
        stream.cancel = () => {
          cancels++;
          if (cancels === 1) throw new Error('adapter cancel failed');
          cancel();
        };
        return stream;
      };
      let entered!: () => void;
      const reading = new Promise<void>((r) => { entered = r; });
      let settled = false;
      const sent = pass.send(tail(1), async (stream) => {
        for await (const event of stream) if (event.type === 'tool-calls') entered();
        return 'consumer settled';
      }).finally(() => { settled = true; });
      await reading;

      await until(() => pass.hold!.signal.aborted, 'the hold to time out');
      await sleep(20);
      assert.equal(cancels, 1, 'the cancel was tried once, and threw');
      assert.deepEqual(uncaught, [], 'the adapter error did not escape the timer');
      assert.ok(errors.some((e) => /private-pass.*cancel threw/.test(e) && /adapter cancel failed/.test(e)), 'the failure was logged');
      await assert.rejects(pass.send(tail(2), drain), /hold ended \(timed out after 100ms\)/, 'later sends are fenced');
      assert.equal(privateCalls().length, 1);

      // The process and unrelated work go on.
      membrane.pushResponse(createMockResponse([{ type: 'text', text: 'other answers' }]));
      i.pendingRequests.push({ agentName: 'other', reason: 'mcpl:channel-incoming', source: 'test', timestamp: Date.now() });
      await until(() => ordinaryCalls().some((r) => JSON.stringify(r).includes('You are other.')), 'the unrelated resident to start');

      // Ending the hold did not stop or join the consumer: its stream went on.
      assert.equal(settled, false, 'the consumer is still reading the stream whose cancel failed');
      live!.cancel();
      assert.equal(await sent, 'consumer settled');
      assert.deepEqual(uncaught, []);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('release() with a stream whose cancel throws does not throw: the hold ends and later sends are fenced', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(pass.ok && pass.hold);
    membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'toolu_x', name: 'noop', input: {} }], 'tool_use'));
    let live: YieldingStream | undefined;
    const streamYielding = membrane.streamYielding.bind(membrane);
    membrane.streamYielding = (request, options) => {
      const stream = streamYielding(request, options);
      live = stream;
      const cancel = stream.cancel.bind(stream);
      let thrown = false;
      stream.cancel = () => { if (!thrown) { thrown = true; throw new Error('adapter cancel failed'); } cancel(); };
      return stream;
    };
    let entered!: () => void;
    const reading = new Promise<void>((r) => { entered = r; });
    const sent = pass.send(tail(1), async (stream) => {
      for await (const event of stream) if (event.type === 'tool-calls') entered();
      return 'done';
    });
    await reading;
    assert.doesNotThrow(() => pass.hold!.release());
    assert.equal(pass.hold.signal.aborted, true);
    await assert.rejects(pass.send(tail(2), drain), /hold ended \(released\)/);
    live!.cancel();
    assert.equal(await sent, 'done');
  });

  it('a held pass sends one round at a time: a send while an earlier one is unsettled is refused before the transport', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(pass.ok && pass.hold);
    membrane.pushResponse(createMockResponse([{ type: 'tool_use', id: 'toolu_x', name: 'noop', input: {} }], 'tool_use'));
    let entered!: () => void;
    const reading = new Promise<void>((r) => { entered = r; });
    let finish!: () => void;
    const finishing = new Promise<void>((r) => { finish = r; });
    const first = pass.send(tail(1), async (stream) => {
      for await (const event of stream) {
        if (event.type === 'tool-calls') { entered(); break; }
      }
      await finishing;
      return 'first';
    });
    // In the gap while the first is admitted and opened…
    await assert.rejects(pass.send(tail(2), drain), /one round at a time/);
    await reading;
    // …and while its consumer runs.
    await assert.rejects(pass.send(tail(3), drain), /one round at a time/);
    assert.equal(privateCalls().length, 1, 'only the first reached the transport');
    finish();
    assert.equal(await first, 'first');
    // Once settled, the next goes; a consumer that fails frees the slot too.
    await assert.rejects(pass.send(tail(4), async () => { throw new Error('consumer failed'); }), /consumer failed/);
    await pass.send(tail(5), drain);
    assert.equal(privateCalls().length, 3);
    pass.hold.release();
  });

  it('a throw while the held pass is prepared, after the hold is taken, ends it', async () => {
    let schema: Record<string, unknown> = { type: 'object', properties: {} };
    const tooling: Module = {
      name: 'tooling',
      async start() {},
      async stop() {},
      getTools() { return [{ name: 'probe', description: 'inert', inputSchema: schema }]; },
      async handleToolCall() { return { success: false, isError: true, error: 'none' }; },
      async onProcess() { return {}; },
    } as unknown as Module;
    const f = await boot([{ name: 'scout' }], [tooling]);
    // A schema JSON can't carry: the tools fingerprint throws after the hold is taken.
    schema = { type: 'object', properties: { n: { type: 'integer', default: 1n } } };
    await assert.rejects(f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } }), TypeError);
    schema = { type: 'object', properties: {} };
    const next = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 10_000 } });
    assert.ok(next.ok && next.hold, next.ok ? '' : `the failed open left its hold behind: ${next.declined}`);
    next.hold.release();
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

  it('without the option overlapping sends are not refused (unchanged)', async () => {
    const f = await boot();
    const pass = await f.openPrivateMainRound('scout');
    assert.ok(pass.ok);
    await Promise.all([pass.send(tail(1), drain), pass.send(tail(2), drain)]);
    assert.equal(privateCalls().length, 2);
  });
});
