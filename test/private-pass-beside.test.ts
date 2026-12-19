/**
 * A Host-owned private pass that opts in to send its rounds beside an
 * ordinary turn (openPrivateMainRound's `besideOrdinaryTurn`). The pass opens
 * as any other, with no turn alive. A send beside a turn alive then reaches
 * the provider and is answered while the turn's own request is still open,
 * and the turn does not wait for it. Each send is admitted or refused in one
 * synchronous step: refused, before the round's opener is called, while a
 * provider wait binds the model, a held turn's retry is pending, a cooldown
 * or host hold parks the agent, or any auxiliary call of the agent is in
 * flight; otherwise counted in flight in that same step. The refusal is a
 * PrivateRoundDeferredError with a fixed reason, and no other failure of a
 * send has that class. Without the option nothing changes.
 *
 * One fact is pinned on purpose: with `primaryWaitsForAuxiliary: true` an
 * ordinary start parks behind any auxiliary call in flight, so it waits for
 * such a round too. A resident whose turns must not wait for a private pass
 * leaves that option off (its default).
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MembraneError } from '@animalabs/membrane';
import type { NormalizedMessage, NormalizedRequest, StreamEvent, YieldingStream } from '@animalabs/membrane';
import { AgentFramework, PrivateRoundDeferredError } from '../src/index.js';
import type { InferenceRequest, Module, PrivateRoundDeferralReason, ProcessEvent } from '../src/index.js';
import { HeldStream, MockMembrane, createMockResponse } from './helpers/mock-membrane.js';

type Internals = {
  pendingRequests: InferenceRequest[];
  withAuxiliaryAdmission<T>(name: string, run: () => Promise<T>): Promise<T>;
  providerGate(name: string): { primaryDepth: number; primaryPending: boolean; auxiliaryInFlight: number };
  providerAccelerationCooldowns: Map<string, unknown>;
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
/** How a send was refused: the error, and the fixed reason when it is the typed refusal before transport. */
async function refused(send: Promise<unknown>): Promise<{ error: Error; reason: PrivateRoundDeferralReason | null }> {
  const error = await send.then(() => { throw new Error('the send was not refused'); }, (e: unknown) => e as Error);
  return { error, reason: error instanceof PrivateRoundDeferredError ? error.privateRoundDeferred : null };
}

/** A stream that fails at once, as a provider's error does. */
class ErrorStream implements YieldingStream {
  isWaitingForTools = false;
  pendingToolCallIds: string[] = [];
  toolDepth = 0;
  isCancelled = false;
  constructor(private readonly error: Error) {}
  provideToolResults(): void { throw new Error('not waiting'); }
  cancel(): void { this.isCancelled = true; }
  async *[Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
    yield { type: 'error', error: this.error } as StreamEvent;
  }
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

describe('private pass beside an ordinary turn (openPrivateMainRound besideOrdinaryTurn)', () => {
  let tempDir: string;
  let membrane: MockMembrane;
  let framework: AgentFramework | undefined;
  const quiet = { log: console.log, error: console.error, warn: console.warn };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'private-pass-beside-'));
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

  type Hold = (error: Error, agentName: string) => { holdMs: number; reason: string } | undefined;
  async function boot(agent: { primaryWaitsForAuxiliary?: boolean } = {}, providerHold?: Hold): Promise<AgentFramework> {
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'test.chronicle'),
      membrane: membrane.asMembrane(),
      agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', ...agent }],
      modules: [ingress],
      syncIntervalMs: 0,
      ...(providerHold ? { providerHold } : {}),
    });
    framework.start();
    return framework;
  }
  const ordinaryCalls = (): NormalizedRequest[] => membrane.calls.filter((r) => !isPrivate(r));
  const privateCalls = (): NormalizedRequest[] => membrane.calls.filter(isPrivate);
  const wake = (f: AgentFramework): void => {
    (f as unknown as Internals).pendingRequests.push({ agentName: 'scout', reason: 'mcpl:channel-incoming', source: 'test', timestamp: Date.now() });
  };
  const alive = (f: AgentFramework): boolean => f.getHostModeStatus().activeTurnAgents.includes('scout');
  const ended = (f: AgentFramework): boolean => f.getAgent('scout')!.state.status === 'idle' && !alive(f);
  /** The next ordinary round stays open at the provider until released: its turn is alive meanwhile. */
  async function liveTurn(f: AgentFramework, start: () => void = () => wake(f)): Promise<() => void> {
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    const before = ordinaryCalls().length;
    const streamYielding = membrane.streamYielding.bind(membrane);
    membrane.streamYielding = (request, options) => {
      if (isPrivate(request)) return streamYielding(request, options);
      membrane.calls.push(request);
      membrane.streamYielding = streamYielding;
      return new HeldStream(released, [createMockResponse([{ type: 'text', text: 'the ordinary answer' }])]);
    };
    start();
    await until(() => ordinaryCalls().length === before + 1, 'the ordinary round to reach the provider');
    assert.ok(alive(f), 'the turn is alive');
    return release;
  }
  /** The next private round stays open at the provider until released. */
  function heldPrivateRound(): () => void {
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    const streamYielding = membrane.streamYielding.bind(membrane);
    membrane.streamYielding = (request, options) => {
      if (!isPrivate(request)) return streamYielding(request, options);
      membrane.calls.push(request);
      membrane.streamYielding = streamYielding;
      return new HeldStream(released, [createMockResponse([{ type: 'text', text: 'the private answer' }])]);
    };
    return release;
  }

  it('the option is a boolean, never together with the hold, and said back only when asked for; the opening itself still declines with a turn alive', async () => {
    const f = await boot();
    await assert.rejects(f.openPrivateMainRound('scout', { besideOrdinaryTurn: true, holdOrdinaryStarts: { timeoutMs: 1_000 } }),
      (error: Error) => error instanceof TypeError && /besideOrdinaryTurn cannot be combined with holdOrdinaryStarts/.test(error.message));
    await assert.rejects(f.openPrivateMainRound('scout', { besideOrdinaryTurn: 'yes' as unknown as boolean }),
      (error: Error) => error instanceof TypeError && /besideOrdinaryTurn must be a boolean/.test(error.message));
    // The refused openings took no hold: a held pass can still be taken.
    const held = await f.openPrivateMainRound('scout', { holdOrdinaryStarts: { timeoutMs: 5_000 } });
    assert.ok(held.ok && held.hold);
    assert.equal(held.beside, undefined);
    held.hold.release();
    const asked = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: true });
    assert.ok(asked.ok);
    assert.equal(asked.beside, true);
    assert.equal(asked.hold, undefined);
    const off = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: false });
    assert.ok(off.ok);
    assert.equal(off.beside, undefined);
    const plain = await f.openPrivateMainRound('scout');
    assert.ok(plain.ok);
    assert.equal(plain.beside, undefined);

    const release = await liveTurn(f);
    try {
      for (const options of [{ besideOrdinaryTurn: true }, {}]) {
        const pass = await f.openPrivateMainRound('scout', options);
        assert.deepEqual(pass, { ok: false, declined: 'an ordinary turn is active' });
      }
    } finally {
      release();
    }
    await until(() => ended(f), 'the turn to end');
  });

  it('beside a turn alive: a send of a plain pass is withdrawn as before; a send of a pass with the option reaches the provider and is answered while the ordinary round is still open', async () => {
    const f = await boot();
    const gate = (): ReturnType<Internals['providerGate']> => (f as unknown as Internals).providerGate('scout');
    const plain = await f.openPrivateMainRound('scout');
    const beside = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: true });
    assert.ok(plain.ok && beside.ok);
    // A message arrives after both passes opened: it is stored, and its turn's round stays open at the provider.
    const release = await liveTurn(f, () => f.pushEvent({ type: 'external-message', source: 'test',
      content: [{ type: 'text', text: 'hello beside the pass' }], metadata: {}, triggerInference: true } as unknown as ProcessEvent));
    assert.ok(texts(ordinaryCalls()[0]!).includes('hello beside the pass'), 'the ordinary round carries the new message');
    try {
      assert.ok(gate().primaryDepth > 0, 'the turn owns primary admission');
      const old = await refused(plain.send(tail(1), drain));
      assert.match(old.error.message, /private round withdrawn: provider admission would wait/);
      assert.equal(old.reason, null, 'the old withdrawal is not the typed refusal');
      assert.equal(privateCalls().length, 0);

      membrane.pushResponse(createMockResponse([{ type: 'text', text: 'the private answer' }]));
      assert.ok(await beside.send(tail(2), drain) > 0, 'the round beside the turn was answered');
      assert.equal(privateCalls().length, 1);
      assert.ok(!texts(privateCalls()[0]!).includes('hello beside the pass'), 'the base is the one frozen when the pass opened');
      assert.ok(alive(f), 'the ordinary turn is still alive');
      assert.equal(ordinaryCalls().length, 1, 'and has sent nothing more');
      assert.equal(gate().auxiliaryInFlight, 0, 'the round gave its slot back');
    } finally {
      release();
    }
    await until(() => ended(f), 'the turn to end');
    assert.ok(JSON.stringify(f.getAgent('scout')!.getContextManager().getAllMessages()).includes('the ordinary answer'));
  });

  it('the turn does not wait for a round in flight (primaryWaitsForAuxiliary off, the default); with primaryWaitsForAuxiliary on it parks until the round ends', async () => {
    for (const waits of [false, true]) {
      membrane = new MockMembrane();
      const f = await boot(waits ? { primaryWaitsForAuxiliary: true } : {});
      const pass = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: true });
      assert.ok(pass.ok && pass.beside);
      const releaseRound = heldPrivateRound();
      const sent = pass.send(tail(1), drain);
      await until(() => privateCalls().length === 1, 'the private round to reach the provider');
      membrane.pushResponse(createMockResponse([{ type: 'text', text: 'the ordinary answer' }]));
      wake(f);
      if (waits) {
        await until(() => f.getHostModeStatus().parkedAdmissions === 1, 'the ordinary start to park behind the round');
        await sleep(80);
        assert.equal(ordinaryCalls().length, 0, 'with primaryWaitsForAuxiliary the ordinary turn waits for the round');
      } else {
        await until(() => ordinaryCalls().length === 1, 'the ordinary round to start beside the private one');
        await until(() => ended(f), 'the turn to end while the round is still open');
        assert.equal(f.getHostModeStatus().parkedAdmissions, 0);
      }
      releaseRound();
      assert.ok(await sent > 0);
      await until(() => ordinaryCalls().length === 1 && ended(f), 'the ordinary turn to run');
      await f.stop();
      framework = undefined;
      rmSync(join(tempDir, 'test.chronicle'), { recursive: true, force: true });
    }
  });

  it('two contenders for one slot: of sends asked for in the same step one is counted and sent, the others are refused before their transport; the slot is given back after an answer, a failure and a cancel', async () => {
    const f = await boot();
    const i = f as unknown as Internals;
    const first = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: true });
    const second = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: true });
    assert.ok(first.ok && second.ok);
    const release = await liveTurn(f);
    try {
      const releaseRound = heldPrivateRound();
      // One synchronous step: nothing is awaited between these calls.
      const a = first.send(tail(1), drain);
      const b = second.send(tail(2), drain);
      const c = first.send(tail(3), drain);
      assert.equal(i.providerGate('scout').auxiliaryInFlight, 1, 'one round is counted in flight');
      for (const lost of [await refused(b), await refused(c)]) {
        assert.equal(lost.reason, 'auxiliary-slot-busy');
        assert.equal(lost.error.message, 'maintenance call withdrawn: private round deferred before transport (auxiliary-slot-busy)');
      }
      await until(() => privateCalls().length === 1, 'the admitted round to reach the provider');
      assert.equal((await refused(second.send(tail(4), drain))).reason, 'auxiliary-slot-busy', 'refused while the round is in flight');
      assert.equal(privateCalls().length, 1, 'no refused round reached the provider');
      releaseRound();
      assert.ok(await a > 0);
      assert.equal(i.providerGate('scout').auxiliaryInFlight, 0);

      // A round that fails gives the slot back (a plain error: no wait is recorded for it).
      await assert.rejects(second.send(tail(5), async () => { throw new Error('the consumer failed'); }), /the consumer failed/);
      assert.equal(i.providerGate('scout').auxiliaryInFlight, 0);
      // So does one whose consumer cancels its stream and leaves.
      assert.equal(await second.send(tail(6), async (stream) => { stream.cancel(); return 'left'; }), 'left');
      assert.equal(i.providerGate('scout').auxiliaryInFlight, 0);
      assert.equal(privateCalls().length, 3);
      await first.send(tail(7), drain);
      assert.equal(privateCalls().length, 4, 'the freed slot admits the next round beside the same turn');
      assert.ok(alive(f));
    } finally {
      release();
    }
    await until(() => ended(f), 'the turn to end');

    // Any other auxiliary call of the agent in flight takes the slot as well. (It is started here with no
    // turn alive: beside a turn alive such a call parks at the gate, and a parked call is not in flight.)
    let releaseAux!: () => void;
    const aux = i.withAuxiliaryAdmission('scout', () => new Promise<void>((r) => { releaseAux = r; }));
    assert.equal(i.providerGate('scout').auxiliaryInFlight, 1);
    assert.equal((await refused(first.send(tail(8), drain))).reason, 'auxiliary-slot-busy');
    assert.equal(privateCalls().length, 4);
    releaseAux();
    await aux;
    await first.send(tail(9), drain);
    assert.equal(privateCalls().length, 5);
  });

  it('a provider wait refuses the round before its transport; once the wait is released the round is admitted', async () => {
    const f = await boot();
    const i = f as unknown as Internals;
    const beside = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: true });
    const plain = await f.openPrivateMainRound('scout');
    assert.ok(beside.ok && plain.ok);
    // A round of the pass meets a rate limit with a stated wait: the framework records it for the model.
    const limit = new MembraneError({ type: 'rate_limit', retryable: true, httpStatus: 429, retryAfterMs: 60 * 60_000, message: 'rate limited', rawError: undefined });
    const met = await refused(beside.send(tail(1), async () => { throw limit; }));
    assert.equal(met.error, limit);
    assert.equal(met.reason, null, 'a failure of a round that was sent is not the typed refusal');
    assert.equal(f.providerWaitSnapshot('scout').length, 1);
    assert.equal(privateCalls().length, 1);

    assert.equal((await refused(beside.send(tail(2), drain))).reason, 'provider-wait');
    assert.equal(privateCalls().length, 1, 'nothing was sent');
    assert.equal(i.providerGate('scout').auxiliaryInFlight, 0, 'and nothing was counted');
    // A plain pass under the same wait: the framework's own refusal, as before.
    const old = await refused(plain.send(tail(3), drain));
    assert.equal(old.reason, null);
    assert.equal((old.error as Error & { providerAdmission?: string }).providerAdmission, 'deferred');
    assert.equal(privateCalls().length, 1);

    f.releaseProviderWait('scout');
    assert.equal(f.providerWaitSnapshot('scout').length, 0);
    await beside.send(tail(4), drain);
    assert.equal(privateCalls().length, 2);
  });

  it('a host hold that a failed round of the pass armed refuses the next round as a cooldown; when the hold runs out the round is admitted', async () => {
    let holds = 0;
    const f = await boot({}, (error) => ((error as MembraneError).type === 'server' && holds++ === 0 ? { holdMs: 1_000, reason: 'synthetic host hold' } : undefined));
    const i = f as unknown as Internals;
    const beside = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: true });
    assert.ok(beside.ok);
    const overload = new MembraneError({ type: 'server', retryable: true, httpStatus: 503, message: 'overloaded', rawError: undefined });
    assert.equal((await refused(beside.send(tail(1), async () => { throw overload; }))).reason, null);
    assert.equal(i.providerAccelerationCooldowns.size, 1);
    assert.equal(i.providerGate('scout').primaryPending, false, 'a hold armed by an auxiliary call leaves no turn pending');

    assert.equal((await refused(beside.send(tail(2), drain))).reason, 'provider-cooldown');
    assert.equal(privateCalls().length, 1, 'nothing was sent');
    assert.equal(i.providerGate('scout').auxiliaryInFlight, 0);

    await until(() => i.providerAccelerationCooldowns.size === 0, 'the hold to run out', 4_000);
    await beside.send(tail(3), drain);
    assert.equal(privateCalls().length, 2);
  });

  it('a turn that failed into a host hold leaves its retry pending: the round is refused before its transport for as long, and admitted beside the retried turn', async () => {
    let holds = 0;
    const f = await boot({}, (error) => ((error as MembraneError).type === 'server' && holds++ === 0 ? { holdMs: 1_000, reason: 'synthetic host hold' } : undefined));
    const i = f as unknown as Internals;
    const beside = await f.openPrivateMainRound('scout', { besideOrdinaryTurn: true });
    assert.ok(beside.ok);
    // The ordinary turn's first round fails; the Host's hold policy takes it; the turn's retry is kept.
    const streamYielding = membrane.streamYielding.bind(membrane);
    let failed = false;
    let releaseRetry!: () => void;
    const retryReleased = new Promise<void>((r) => { releaseRetry = r; });
    membrane.streamYielding = (request, options) => {
      if (isPrivate(request)) return streamYielding(request, options);
      membrane.calls.push(request);
      if (!failed) {
        failed = true;
        return new ErrorStream(new MembraneError({ type: 'server', retryable: true, httpStatus: 503, message: 'overloaded', rawError: undefined }));
      }
      return new HeldStream(retryReleased, [createMockResponse([{ type: 'text', text: 'the retried answer' }])]);
    };
    wake(f);
    try {
      await until(() => i.providerGate('scout').primaryPending, 'the failed turn to leave its retry pending');
      assert.equal(ordinaryCalls().length, 1);
      assert.equal(i.providerGate('scout').primaryDepth, 0, 'no turn owns admission while the hold stands');
      assert.equal((await refused(beside.send(tail(1), drain))).reason, 'primary-pending');
      assert.equal(privateCalls().length, 0, 'nothing was sent');
      assert.equal(i.providerGate('scout').auxiliaryInFlight, 0);

      // The hold runs out and the kept retry starts: the turn is alive again, and nothing is pending.
      await until(() => ordinaryCalls().length === 2, 'the retried turn to reach the provider', 4_000);
      assert.equal(i.providerGate('scout').primaryPending, false);
      assert.ok(alive(f));
      await beside.send(tail(2), drain);
      assert.equal(privateCalls().length, 1, 'the round is admitted beside the retried turn');
    } finally {
      releaseRetry();
    }
    await until(() => ended(f), 'the retried turn to end');
    assert.ok(JSON.stringify(f.getAgent('scout')!.getContextManager().getAllMessages()).includes('the retried answer'));
  });
});
