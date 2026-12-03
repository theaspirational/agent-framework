/**
 * A context strategy's opt-in admission of an ordinary turn's assembled
 * request (assembled-admission.ts): asked after assembly and before the
 * stream is opened. A refusal parks the turn in the existing budget hold
 * (no error policy, no retry, no exhaustion), its wake kept; once the hold
 * releases, the turn starts again and is asked again. Without the hook, and
 * for a Host's private rounds, nothing changes. Offline: a fake transport
 * (MockMembrane) records every stream opened.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { PassthroughStrategy } from '@animalabs/context-manager';
import type { ContentBlock, NormalizedMessage, NormalizedRequest, YieldingStream } from '@animalabs/membrane';
import { AgentFramework, AssembledRequestRefusedError } from '../src/index.js';
import type { AssembledRequestAdmission, AssembledRequestAdmitter, HeartbeatWake, Module, ProcessEvent, TraceEvent } from '../src/index.js';
import { createMockResponse, MockMembrane } from './helpers/mock-membrane.js';

const text = (t: string): ContentBlock => ({ type: 'text', text: t } as ContentBlock);
const TAIL = 'PRIVATE-TAIL';
const isPrivate = (r: NormalizedRequest): boolean => JSON.stringify(r.messages ?? []).includes(TAIL);

async function until(cond: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

/** The strategy's side: its verdict, what it was asked, and whether its
 *  context reports compression pending (the pressure it refuses for). */
interface Admission {
  verdict: (request: Readonly<NormalizedRequest>) => AssembledRequestAdmission;
  asked: NormalizedRequest[];
  pressure: boolean;
}

describe('assembled ordinary request admission (strategy admitAssembledRequest)', () => {
  let tempDir: string;
  let membrane: MockMembrane;
  let framework: AgentFramework | undefined;
  let policyErrors: Error[];
  let traces: TraceEvent[];
  const quiet = { log: console.log, error: console.error, warn: console.warn };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'assembled-admission-'));
    membrane = new MockMembrane();
    policyErrors = [];
    traces = [];
    console.log = () => {}; console.error = () => {}; console.warn = () => {};
  });
  afterEach(async () => {
    try { await framework?.stop(); } finally {
      framework = undefined;
      Object.assign(console, quiet);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  /** One resident whose strategy has the hook when `admission` is given. */
  async function boot(admission?: Admission, policyRetries = 0): Promise<AgentFramework> {
    const strategy = new PassthroughStrategy();
    if (admission) {
      (strategy as unknown as { admitAssembledRequest: unknown }).admitAssembledRequest =
        (request: NormalizedRequest, context: { agentName: string }) => {
          assert.equal(context.agentName, 'scout');
          admission.asked.push(structuredClone(request));
          return admission.verdict(request);
        };
    }
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'store'),
      membrane: membrane.asMembrane(),
      agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', strategy }],
      modules: [ingress],
      syncIntervalMs: 0,
      maintenanceIntervalMs: 50,
      errorPolicy: {
        maxRetries: policyRetries,
        onInferenceError: (error: Error, _agent: string, attempt: number) => {
          policyErrors.push(error);
          return attempt < policyRetries ? { retry: true, delayMs: 0 } : { retry: false };
        },
      },
    });
    framework.onTrace((e) => traces.push(e));
    if (admission) {
      // The pressure a strategy refuses for reads as compression pending,
      // which is what lets the budget hold take the refusal and keep it.
      const cm = framework.getAgent('scout')!.getContextManager() as unknown as { isReady(): boolean };
      cm.isReady = () => !admission.pressure;
    }
    framework.start();
    return framework;
  }
  const send = (f: AgentFramework, body: string) => f.pushEvent({
    type: 'external-message', source: 'test', content: [text(body)], metadata: {}, triggerInference: true,
  } as unknown as ProcessEvent);
  // Invoke the framework's actual delivery callback offline, without a clock,
  // connector or manufactured scheduler marks.
  const deliver = (f: AgentFramework, body: string, silent = false) => {
    (f as unknown as { deliverHeartbeat(wake: HeartbeatWake): void }).deliverHeartbeat({
      kind: 'heartbeat', reason: 'manual', text: body, eventId: body, silent,
    });
  };
  const idOf = (f: AgentFramework, body: string) => {
    const row = f.getAgent('scout')!.getContextManager().getAllMessages().find((row) =>
      row.content.some((block) => block.type === 'text' && block.text === body));
    assert.ok(row, 'fixture row exists');
    return row.id;
  };
  const of = (type: string) => traces.filter((e) => e.type === type) as unknown as Array<Record<string, unknown>>;
  const ordinaryCalls = (): NormalizedRequest[] => membrane.calls.filter((r) => !isPrivate(r));
  const stored = (f: AgentFramework) => JSON.stringify(f.getAgent('scout')!.getContextManager().getAllMessages());
  const holdOf = (f: AgentFramework) => (f.healthSnapshot() as { agents: Array<{ name: string; budgetHold: Record<string, unknown> | null }> })
    .agents.find((a) => a.name === 'scout')?.budgetHold ?? null;

  it('sends an admitted request as asked: the hook sees the assembled system, tools and messages the transport gets', async () => {
    const admission: Admission = { verdict: () => ({ admitted: true }), asked: [], pressure: false };
    const f = await boot(admission);
    membrane.pushResponse(createMockResponse([text('admitted reply')]));
    send(f, 'hello admitted');
    await until(() => of('inference:completed').length === 1, 'the admitted turn to complete');
    assert.equal(admission.asked.length, 1, 'asked once, for the one start');
    assert.equal(ordinaryCalls().length, 1, 'one request reached the transport');
    const sent = ordinaryCalls()[0]!;
    assert.deepEqual(admission.asked[0]!.messages, sent.messages, 'the hook saw the messages that were sent');
    assert.deepEqual(admission.asked[0]!.system, sent.system, 'and the system prompt');
    assert.deepEqual(admission.asked[0]!.tools, sent.tools, 'and the tools');
    assert.ok(JSON.stringify(admission.asked[0]!.messages).includes('hello admitted'));
    assert.deepEqual(of('inference:held'), []);
    assert.deepEqual(policyErrors, []);
  });

  it('refuses before the initial transport: the turn is budget-held once, its wake kept, with no error policy, retry or exhaustion', async () => {
    const admission: Admission = {
      verdict: () => ({ admitted: false, reason: 'zz 76,341 tokens over the 70,000 admission cap', budget: 70_000, actual: 76_341 }),
      asked: [], pressure: true,
    };
    const f = await boot(admission, 3);
    send(f, 'hello refused');
    await until(() => of('inference:held').length === 1, 'the refused turn to be held');
    await sleep(200); // several maintenance ticks and hold rechecks under pressure
    assert.equal(membrane.calls.length, 0, 'nothing reached the transport');
    assert.equal(admission.asked.length, 1, 'asked once: the held turn does not start again while held');
    assert.ok(JSON.stringify(admission.asked[0]!.messages).includes('hello refused'), 'the refused request carried the wake');
    const held = of('inference:held')[0]!;
    assert.equal(held.errorType, 'over_budget');
    assert.equal(held.budget, 70_000);
    assert.equal(held.actual, 76_341);
    assert.match(String(held.error), /refused by its context strategy's admission: zz 76,341 tokens/);
    assert.equal(of('inference:held').length, 1, 'held exactly once');
    assert.deepEqual(policyErrors, [], 'the error policy never saw the refusal');
    assert.deepEqual(of('inference:exhausted'), [], 'no exhaustion');
    assert.deepEqual(of('inference:hold_ended'), [], 'the hold stands');
    assert.ok(holdOf(f), 'the hold is reported');
    assert.ok(stored(f).includes('hello refused'), 'the inbound row is stored');
  });

  it('resumes the retained wake once pressure is relieved: one start, asked again, carrying the original inbound text, no retry', async () => {
    let refusing = true;
    const admission: Admission = {
      verdict: () => refusing
        ? { admitted: false, reason: 'zz over the admission cap', budget: 70_000, actual: 76_341 }
        : { admitted: true },
      asked: [], pressure: true,
    };
    const f = await boot(admission, 3);
    send(f, 'hello waiting');
    await until(() => of('inference:held').length === 1, 'the refused turn to be held');
    assert.equal(membrane.calls.length, 0);

    membrane.pushResponse(createMockResponse([text('answered after relief')]));
    refusing = false;
    admission.pressure = false; // the strategy made room
    await until(() => of('inference:completed').length === 1, 'the held turn to run after relief');
    assert.deepEqual(of('inference:hold_ended').map((e) => e.outcome), ['released']);
    assert.equal(ordinaryCalls().length, 1, 'one request reached the transport');
    assert.ok(JSON.stringify(ordinaryCalls()[0]!.messages).includes('hello waiting'), 'the resumed request carries the original wake text');
    assert.equal(admission.asked.length, 2, 'the refused start and the resumed one');
    assert.ok(stored(f).includes('answered after relief'));
    await sleep(150);
    assert.equal(ordinaryCalls().length, 1, 'no second start');
    assert.deepEqual(policyErrors, [], 'no error policy, so no retry');
    assert.deepEqual(of('inference:exhausted'), []);
    assert.equal(of('inference:held').length, 1);
  });

  it('observes standing and queued rows without making unmarked history eligible for omission', async () => {
    const admission: Admission = { verdict: () => ({ admitted: true }), asked: [], pressure: false };
    const f = await boot(admission);
    const cm = f.getAgent('scout')!.getContextManager();
    const markedWake = (body: string) => {
      deliver(f, body);
      return idOf(f, body);
    };

    assert.equal(f.getBudgetHoldWitness('scout'), undefined);
    membrane.pushResponse(createMockResponse([text('history reply')]));
    send(f, 'answered history');
    await until(() => of('inference:completed').length === 1, 'history to complete');
    const history = idOf(f, 'answered history');
    const noWake = cm.addMessage('User', [text('unanswered without wake')]);
    assert.ok(history);

    admission.pressure = true;
    admission.verdict = () => ({ admitted: false, reason: 'private refusal text' });
    const original = markedWake('original wake');
    await until(() => of('inference:held').length === 1, 'ordinary budget hold');
    assert.equal(f.getActiveTurnTrigger('scout'), undefined);
    const first = f.getBudgetHoldWitness('scout')!;
    assert.deepEqual(first.standingRows, [original]);
    assert.deepEqual(first.continuedOwnRows, []);
    assert.deepEqual(first.queuedWakeRows, []);
    assert.deepEqual(first.initialAssembledWakeRows, [{ readRows: [original], batchLineRows: [] }]);
    assert.equal(first.isSameHold(), true);

    const late = markedWake('accepted later');
    const second = f.getBudgetHoldWitness('scout')!;
    assert.ok(second.head > first.head);
    assert.deepEqual(second.branch, first.branch);
    assert.deepEqual(second.standingRows, [original]);
    assert.deepEqual(second.queuedWakeRows, [[late]]);
    assert.deepEqual(second.initialAssembledWakeRows, first.initialAssembledWakeRows, 'late ingress is not original');
    assert.deepEqual(first.queuedWakeRows, [], 'an observation is detached from the queue');
    assert.equal(first.isSameHold(), true, 'identity is not freshness');
    const holds = (f as unknown as { budgetHolds: Map<string, { wakes: unknown[] }> }).budgetHolds;
    await until(() => holds.get('scout')?.wakes.length === 1, 'scheduler to take the late wake into the hold');
    const afterPass = f.getBudgetHoldWitness('scout')!;
    assert.deepEqual(afterPass.queuedWakeRows, [[late]]);
    assert.deepEqual(afterPass.initialAssembledWakeRows, first.initialAssembledWakeRows);
    assert.ok(![...second.standingRows, ...second.queuedWakeRows.flat()].includes(history));
    assert.ok(![...second.standingRows, ...second.queuedWakeRows.flat()].includes(noWake));
    assert.ok(JSON.stringify(admission.asked[1]!.messages).includes('unanswered without wake'));
    assert.doesNotMatch(JSON.stringify(second), /private refusal text|unanswered without wake|original wake|accepted later/);
    assert.doesNotMatch(JSON.stringify(f.healthSnapshot()), /standingRows|queuedWakeRows|initialAssembledWakeRows/);
    assert.doesNotMatch(JSON.stringify(traces), /initialAssembledWakeRows/);
    assert.equal(ordinaryCalls().length, 1, 'observation does not release or send the held turn');

    assert.equal(f.abortInference('scout'), true);
    assert.equal(first.isSameHold(), false);
    assert.equal(second.isSameHold(), false);
    assert.equal(f.getBudgetHoldWitness('scout'), undefined);
  });

  it('captures distinct merged constituent marks and an unmarked constituent before clearing the active trigger', async () => {
    const admission: Admission = { verdict: () => ({ admitted: false, reason: 'over cap' }), asked: [], pressure: true };
    const f = await boot(admission);
    deliver(f, 'first marked');
    deliver(f, 'unmarked silent tick', true);
    deliver(f, 'second marked');
    const expected = [
      { readRows: [idOf(f, 'first marked')], batchLineRows: [] },
      { readRows: [], batchLineRows: [] },
      { readRows: [idOf(f, 'second marked')], batchLineRows: [] },
    ];
    await until(() => of('inference:held').length === 1, 'merged start to park');
    const witness = f.getBudgetHoldWitness('scout')!;
    assert.equal(f.getActiveTurnTrigger('scout'), undefined);
    assert.deepEqual(witness.standingRows, [], 'the merge kept no shared read mark');
    assert.deepEqual(witness.initialAssembledWakeRows, expected);
    assert.deepEqual(witness.queuedWakeRows, []);
    (witness.initialAssembledWakeRows![0]!.readRows as string[]).pop();
    assert.deepEqual(f.getBudgetHoldWitness('scout')?.initialAssembledWakeRows, expected, 'no alias to parked evidence');
    assert.equal(admission.asked.length, 1);
    assert.equal(ordinaryCalls().length, 0);
    assert.deepEqual(policyErrors, []);
  });

  it('a fresh recompile includes the rearm note and can refuse again before any transport', async () => {
    const admission: Admission = {
      verdict: () => {
        admission.pressure = true;
        return { admitted: false, reason: 'still over cap' };
      },
      asked: [], pressure: true,
    };
    const f = await boot(admission, 3);
    send(f, 'wake for next compile');
    await until(() => of('inference:held').length === 1, 'initial hold');
    const first = f.getBudgetHoldWitness('scout')!;
    assert.deepEqual(first.standingRows, [], 'an actual module wake need not have an ID mark');
    assert.deepEqual(first.initialAssembledWakeRows, [{ readRows: [], batchLineRows: [] }]);
    send(f, 'wake accepted while held');
    await until(() => !!f.getBudgetHoldWitness('scout')?.queuedWakeRows.length, 'second wake to be queued');
    assert.deepEqual(f.getBudgetHoldWitness('scout')?.queuedWakeRows, [[]], 'unmarked is not no input');

    admission.pressure = false; // readiness evidence, not proof of fit
    await until(() => of('inference:held').length === 2, 'the fresh compile to refuse and rehold');
    assert.equal(first.isSameHold(), false, 'a new hold, not the first hold reused');
    assert.equal(f.getBudgetHoldWitness('scout')?.isSameHold(), true);
    assert.equal('initialAssembledWakeRows' in f.getBudgetHoldWitness('scout')!, false, 'a rehold is not initial');
    const recompiled = JSON.stringify(admission.asked[1]!.messages);
    assert.match(recompiled, /wake for next compile/);
    assert.match(recompiled, /wake accepted while held/);
    assert.match(recompiled, /\[budget-hold\]/);
    assert.equal(ordinaryCalls().length, 0);
    assert.deepEqual(policyErrors, []);
  });

  it('does not label a no-hook raw compile hold as an assembled refusal, even with the typed error class', async () => {
    const f = await boot();
    const cm = f.getAgent('scout')!.getContextManager();
    cm.isReady = () => false;
    cm.compile = async () => { throw new AssembledRequestRefusedError('scout', 'thrown by compile'); };
    deliver(f, 'raw compile wake');
    await until(() => of('inference:held').length === 1, 'raw refusal to park');
    const witness = f.getBudgetHoldWitness('scout')!;
    assert.deepEqual(witness.standingRows, [idOf(f, 'raw compile wake')]);
    assert.equal('initialAssembledWakeRows' in witness, false);
    assert.equal(ordinaryCalls().length, 0);
    assert.deepEqual(policyErrors, []);
  });

  it('does not label a raw compile hold forwarding another start\'s actual admission refusal', async () => {
    const admission: Admission = {
      verdict: () => ({ admitted: false, reason: 'refused by an earlier direct start' }),
      asked: [], pressure: true,
    };
    const f = await boot(admission);
    const agent = f.getAgent('scout')!;
    const cm = agent.getContextManager();
    const oldError = await agent.startStreamWithInjections([], undefined, undefined, [], { assembledAdmission: true })
      .catch((error: unknown) => error);
    assert.ok(oldError instanceof AssembledRequestRefusedError);
    assert.equal(admission.asked.length, 1, 'the direct start reached admission');
    assert.equal(f.getBudgetHoldWitness('scout'), undefined, 'the direct start did not park');

    delete (cm.getStrategy() as AssembledRequestAdmitter).admitAssembledRequest;
    let rawCompiles = 0;
    cm.compile = async () => { rawCompiles++; throw oldError; };
    send(f, 'unrelated module wake');
    await until(() => of('inference:held').length === 1, 'forwarded raw refusal to park');
    const witness = f.getBudgetHoldWitness('scout');
    assert.ok(witness);
    assert.equal(of('inference:held')[0]!.errorType, 'over_budget');
    assert.equal(rawCompiles, 1);
    assert.equal(admission.asked.length, 1, 'the later start did not reach admission');
    assert.equal(membrane.calls.length, 0);
    assert.deepEqual(policyErrors, []);
    assert.equal('initialAssembledWakeRows' in witness, false,
      'the raw hold must not borrow a previous start’s admission evidence');
  });

  it('a default strategy without the admission hook sends as before', async () => {
    const f = await boot();
    membrane.pushResponse(createMockResponse([text('plain reply')]));
    send(f, 'hello plain');
    await until(() => of('inference:completed').length === 1, 'the plain turn to complete');
    assert.equal(ordinaryCalls().length, 1);
    assert.deepEqual(of('inference:held'), []);
    assert.equal(f.getBudgetHoldWitness('scout'), undefined);
  });

  it('a private round is never asked', async () => {
    // A refusing hook under pressure: the Host's private round still sends.
    const admission: Admission = { verdict: () => ({ admitted: false, reason: 'zz refuse all' }), asked: [], pressure: true };
    const g = await boot(admission);
    const pass = await g.openPrivateMainRound('scout');
    assert.ok(pass.ok, pass.ok ? '' : pass.declined);
    const drain = async (stream: YieldingStream) => { for await (const _ of stream) { /* read */ } };
    await pass.send([{ participant: 'User', content: [text(`${TAIL} 1`)] } as NormalizedMessage], drain);
    pass.hold?.release();
    assert.equal(membrane.calls.filter(isPrivate).length, 1, 'the private round reached the transport');
    assert.equal(admission.asked.length, 0, 'the private round is not asked');
    assert.deepEqual(of('inference:held'), []);
  });

  it('never parks what the hook throws, even an error named OverBudgetError: that is the error policy\'s', async () => {
    const admission: Admission = {
      verdict: () => { throw Object.assign(new Error('zz hook broke'), { name: 'OverBudgetError' }); },
      asked: [], pressure: true,
    };
    const f = await boot(admission, 0);
    send(f, 'hello broken hook');
    await until(() => of('inference:exhausted').length === 1, 'the start to fail');
    assert.deepEqual(of('inference:held'), [], 'not held');
    assert.equal(policyErrors.length, 1);
    assert.ok(!(policyErrors[0] instanceof AssembledRequestRefusedError));
    assert.notEqual(policyErrors[0]!.name, 'OverBudgetError');
    assert.match(String((policyErrors[0]!.cause as Error).message), /zz hook broke/);
    assert.equal(membrane.calls.length, 0, 'nothing was sent');
  });

  it('fails a start whose hook answers no verdict, unparked', async () => {
    const admission: Admission = { verdict: () => ({ admitted: 'no' } as unknown as AssembledRequestAdmission), asked: [], pressure: true };
    const f = await boot(admission, 0);
    send(f, 'hello malformed');
    await until(() => of('inference:exhausted').length === 1, 'the start to fail');
    assert.deepEqual(of('inference:held'), []);
    assert.ok(policyErrors[0] instanceof TypeError);
    assert.equal(membrane.calls.length, 0);
  });

  it('never parks what reading the verdict throws, even a getter\'s error named OverBudgetError: that is the error policy\'s', async () => {
    const admission: Admission = {
      verdict: () => ({
        get admitted(): boolean { throw Object.assign(new Error('zz getter broke'), { name: 'OverBudgetError' }); },
        reason: 'unread',
      } as unknown as AssembledRequestAdmission),
      asked: [], pressure: true,
    };
    const f = await boot(admission, 0);
    send(f, 'hello getter');
    await until(() => of('inference:exhausted').length === 1, 'the start to fail');
    assert.deepEqual(of('inference:held'), [], 'not held');
    assert.equal(holdOf(f), null);
    assert.equal(policyErrors.length, 1);
    assert.ok(!(policyErrors[0] instanceof AssembledRequestRefusedError));
    assert.notEqual(policyErrors[0]!.name, 'OverBudgetError');
    assert.match(String((policyErrors[0]!.cause as Error).message), /zz getter broke/);
    assert.equal(membrane.calls.length, 0, 'nothing was sent');
  });

  it('never parks what looking up the hook throws: that is the error policy\'s', async () => {
    const strategy = new PassthroughStrategy();
    Object.defineProperty(strategy, 'admitAssembledRequest', {
      get() { throw Object.assign(new Error('zz lookup broke'), { name: 'OverBudgetError' }); },
    });
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'store'),
      membrane: membrane.asMembrane(),
      agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', strategy }],
      modules: [ingress],
      syncIntervalMs: 0,
      maintenanceIntervalMs: 50,
      errorPolicy: { maxRetries: 0, onInferenceError: (error: Error) => { policyErrors.push(error); return { retry: false }; } },
    });
    framework.onTrace((e) => traces.push(e));
    (framework.getAgent('scout')!.getContextManager() as unknown as { isReady(): boolean }).isReady = () => false;
    framework.start();
    send(framework, 'hello lookup');
    await until(() => of('inference:exhausted').length === 1, 'the start to fail');
    assert.deepEqual(of('inference:held'), [], 'not held');
    assert.equal(policyErrors.length, 1);
    assert.ok(!(policyErrors[0] instanceof AssembledRequestRefusedError));
    assert.match(String((policyErrors[0]!.cause as Error).message), /zz lookup broke/);
    assert.equal(membrane.calls.length, 0);
  });

  it('fails a start whose hook answers a rejecting promise as no verdict, unparked, observing the rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const admission: Admission = {
        verdict: () => (async () => { throw Object.assign(new Error('zz async hook rejection'), { name: 'OverBudgetError' }); })() as unknown as AssembledRequestAdmission,
        asked: [], pressure: true,
      };
      const f = await boot(admission, 0);
      send(f, 'hello async');
      await until(() => of('inference:exhausted').length === 1, 'the start to fail');
      await sleep(50); // past the microtasks an unhandled rejection would be reported in
      assert.deepEqual(of('inference:held'), [], 'not held');
      assert.ok(policyErrors[0] instanceof TypeError, 'a thenable is not a verdict');
      assert.match(policyErrors[0]!.message, /thenable/);
      assert.equal(membrane.calls.length, 0);
      assert.deepEqual(unhandled, [], 'the rejection was observed');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('fails a start whose hook answers a resolving promise of an admission as no verdict, unparked', async () => {
    const admission: Admission = {
      verdict: () => Promise.resolve({ admitted: true }) as unknown as AssembledRequestAdmission,
      asked: [], pressure: true,
    };
    const f = await boot(admission, 0);
    send(f, 'hello promise');
    await until(() => of('inference:exhausted').length === 1, 'the start to fail');
    assert.deepEqual(of('inference:held'), []);
    assert.ok(policyErrors[0] instanceof TypeError);
    assert.equal(membrane.calls.length, 0);
  });

  // A thenable that isn't a native promise: `await` accepts it, and an async
  // `then` rejects its own promise if it is handed no callable sink.
  async function failsAsNoVerdict(answer: unknown, body: string, expected: RegExp, type: ErrorConstructor = TypeError) {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const admission: Admission = { verdict: () => answer as AssembledRequestAdmission, asked: [], pressure: true };
      const f = await boot(admission, 0);
      send(f, body);
      await until(() => of('inference:exhausted').length === 1, 'the start to fail');
      await sleep(50); // past the microtasks an unhandled rejection would be reported in
      assert.deepEqual(of('inference:held'), [], 'not held');
      assert.equal(holdOf(f), null);
      assert.equal(policyErrors.length, 1);
      assert.equal(policyErrors[0]!.constructor, type);
      assert.ok(!(policyErrors[0] instanceof AssembledRequestRefusedError));
      assert.match(policyErrors[0]!.message, expected);
      assert.equal(membrane.calls.length, 0, 'nothing was sent');
      assert.deepEqual(unhandled, [], 'no unhandled rejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }

  it('fails a start whose hook answers a non-promise awaitable (an async then calling resolve) as no verdict, its then called once with callable sinks', async () => {
    let calls = 0;
    const sinks: string[] = [];
    const answer = {
      async then(resolve: (v: unknown) => void, reject: (e: unknown) => void) {
        calls++;
        sinks.push(typeof resolve, typeof reject);
        resolve({ admitted: true });
      },
    };
    assert.deepEqual(await { async then(resolve: (v: unknown) => void) { resolve({ admitted: true }); } }, { admitted: true },
      'control: await accepts such an awaitable');
    await failsAsNoVerdict(answer, 'hello awaitable', /thenable/);
    assert.equal(calls, 1, 'its then was called once');
    assert.deepEqual(sinks, ['function', 'function']);
  });

  it('fails a start whose hook answers an awaitable that rejects, or whose async then throws, as no verdict, observing both', async () => {
    let calls = 0;
    const answer = {
      async then(_resolve: unknown, reject: (e: unknown) => void) {
        calls++;
        reject(Object.assign(new Error('zz awaitable rejection'), { name: 'OverBudgetError' }));
        throw Object.assign(new Error('zz async then threw'), { name: 'OverBudgetError' });
      },
    };
    await failsAsNoVerdict(answer, 'hello rejecting awaitable', /thenable/);
    assert.equal(calls, 1);
  });

  it('fails a start whose hook answers another realm\'s awaitable whose async then rejects and throws as no verdict, observing that realm\'s promise', async () => {
    const seen: string[] = [];
    const answer = vm.runInNewContext(`({
      async then(resolve, reject) {
        seen.push(typeof resolve, typeof reject);
        reject('zz foreign rejection');
        throw new Error('zz foreign async then threw');
      },
    })`, { seen });
    assert.ok(!(answer.then.call(answer, () => {}, () => {}).catch(() => {}) instanceof Promise),
      'control: its async then answers a promise this realm\'s instanceof misses');
    seen.length = 0;
    await failsAsNoVerdict(answer, 'hello foreign awaitable', /thenable/);
    assert.deepEqual(seen, ['function', 'function'], 'its then was called once, with callable sinks');
  });

  it('fails a start whose hook answers an object with a throwing then getter as the hook\'s throw, unparked', async () => {
    const answer = { get then() { throw Object.assign(new Error('zz then getter broke'), { name: 'OverBudgetError' }); } };
    await failsAsNoVerdict(answer, 'hello then getter', /admitAssembledRequest threw/, Error);
    assert.match(String((policyErrors[0]!.cause as Error).message), /zz then getter broke/);
  });

  it('parks a refusal read through getters, with its figures', async () => {
    const admission: Admission = {
      verdict: () => ({
        get admitted() { return false as const; },
        get reason() { return 'zz via getters'; },
        get budget() { return 10; },
        get actual() { return 12; },
      }),
      asked: [], pressure: true,
    };
    const f = await boot(admission, 0);
    send(f, 'hello getters');
    await until(() => of('inference:held').length === 1, 'the refused turn to be held');
    const held = of('inference:held')[0]!;
    assert.equal(held.budget, 10);
    assert.equal(held.actual, 12);
    assert.match(String(held.error), /zz via getters/);
    assert.deepEqual(policyErrors, []);
    assert.equal(membrane.calls.length, 0);
  });

  it('leaves a refusal while the strategy reports ready to the error policy, as an over-budget compile is (the hold could not release on evidence)', async () => {
    const admission: Admission = { verdict: () => ({ admitted: false, reason: 'zz refused while ready' }), asked: [], pressure: false };
    const f = await boot(admission, 0);
    send(f, 'hello ready');
    await until(() => of('inference:exhausted').length === 1, 'the start to fail');
    assert.deepEqual(of('inference:held'), []);
    assert.ok(policyErrors[0] instanceof AssembledRequestRefusedError);
    assert.equal(of('inference:exhausted')[0]!.errorType, 'over_budget');
    assert.equal(membrane.calls.length, 0);
  });
});
