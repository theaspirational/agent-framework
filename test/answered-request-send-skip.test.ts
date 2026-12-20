/**
 * The answered-request receipt (answered-request.ts) for a stream that ends on
 * a settled skip_reply after an explicit send. Given, as
 * `skip_reply_after_delivery`, only when the same physical stream's sends were
 * each confirmed delivered by the framework's own channel path: here, a legacy
 * stdio MCPL send whose result names a channel the registry resolves. A send
 * whose answer names no channel (a legacy stream send's `{result, msg, id}`),
 * a failed, unresolved or refused send, a skip alone, a mid-stream arrival, an
 * abort, an unsettled or non-skip ending give nothing, and a natural end is
 * unchanged. Offline: the speech-route fixture and a scripted membrane.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassthroughStrategy } from '@animalabs/context-manager';
import type { ContentBlock, NormalizedRequest, NormalizedResponse, YieldingStream } from '@animalabs/membrane';
import { AgentFramework } from '../src/index.js';
import type { AnsweredRequestReceipt, EventResponse, Module, ProcessEvent, ToolCall, ToolDefinition, ToolResult, TraceEvent } from '../src/index.js';
import { createMockResponse, MockMembrane, MockYieldingStream } from './helpers/mock-membrane.js';

const ROOM = 'discord:g1:room';
const ASK = 'what is 2 + 4?';
const text = (t: string) => ({ type: 'text', text: t }) as ContentBlock;
const call = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use', id, name, input }) as ContentBlock;
const round = (...blocks: ContentBlock[]) => createMockResponse(blocks, 'tool_use');
const SEND = (id = 's1') => round(text('Posting.'), call(id, 'discord--send_message', { channelId: ROOM, text: '6' }));
const SKIP = (id = 'k1') => round(call(id, 'skip_reply', { reason: 'answered by the send' }));
const SEND_AND_SKIP = round(call('s1', 'discord--send_message', { channelId: ROOM, text: '6' }), call('k1', 'skip_reply', { reason: 'sent' }));
const NATURAL = createMockResponse([text('Done.')]);

/** A slow tool (desk--wait) the test opens, and one that ends the turn itself (desk--finish), and one that fails. */
class Desk implements Module {
  readonly name = 'desk';
  waiting = false;
  private opened: Promise<void> = Promise.resolve();
  private open: () => void = () => {};
  close(): void { this.opened = new Promise((resolve) => { this.open = resolve; }); }
  release(): void { this.open(); }
  async start(): Promise<void> {}
  async stop(): Promise<void> { this.open(); }
  getTools(): ToolDefinition[] {
    return ['wait', 'finish', 'fail'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
  }
  async onProcess(): Promise<EventResponse> { return {}; }
  async handleToolCall(c: ToolCall): Promise<ToolResult> {
    if (c.name === 'finish') return { success: true, data: 'finished', endTurn: true };
    if (c.name === 'fail') return { success: false, isError: true, error: 'synthetic failure' };
    this.waiting = true;
    await this.opened;
    this.waiting = false;
    return { success: true, data: 'opened' };
  }
}

interface Run {
  receipts: AnsweredRequestReceipt[];
  traces: TraceEvent[];
  sends: number;
  askId: string | undefined;
  rows: Array<{ id: string; content: ContentBlock[] }>;
  streams: number;
}

async function scenario(options: {
  /** One response list per stream the agent opens, in order. */
  streams: NormalizedResponse[][];
  sendMode?: { mode: string; answers?: string };
  proseRouting?: 'disabled' | 'locus';
  /** Runs while the first stream's round waits on desk--wait (the desk is closed for it). */
  whileWaiting?: (h: {
    incoming: (id: string, body: string) => void; until: (c: () => boolean, w: string) => Promise<void>; framework: AgentFramework;
    command: (c: Record<string, unknown>) => void; events: () => string[];
  }) => Promise<void>;
  /** After the first turn ends, before the run is read. */
  after?: (h: { incoming: (id: string, body: string) => void; until: (c: () => boolean, w: string) => Promise<void>; receipts: AnsweredRequestReceipt[] }) => Promise<void>;
  expectStreams?: number;
}): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'af-send-skip-receipt-'));
  const commandPath = join(dir, 'commands.jsonl');
  const statusPath = join(dir, 'status.jsonl');
  writeFileSync(commandPath, '');
  const membrane = new MockMembrane();
  let streams = 0;
  membrane.streamYielding = (request: NormalizedRequest): YieldingStream => {
    membrane.calls.push(request);
    const responses = options.streams[streams] ?? [NATURAL];
    streams += 1;
    return new MockYieldingStream(responses, true);
  };
  const receipts: AnsweredRequestReceipt[] = [];
  const strategy = new PassthroughStrategy();
  (strategy as unknown as { noteAnsweredRequest: unknown }).noteAnsweredRequest = (r: AnsweredRequestReceipt) => { receipts.push(r); };
  const desk = new Desk();
  if (options.whileWaiting) desk.close();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: membrane.asMembrane(),
    agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', strategy, allowedTools: 'all', proseRouting: options.proseRouting ?? 'disabled' }],
    mcplServers: [{
      id: 'discord', command: process.execPath, args: [join(import.meta.dirname, 'fixtures/speech-route-mcpl-server.mjs')],
      env: { STATUS_PATH: statusPath, COMMAND_PATH: commandPath, SEND_TOOL: '1' }, toolPrefix: 'discord',
    }],
    modules: [desk],
    syncIntervalMs: 0,
    errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
  } as Parameters<typeof AgentFramework.create>[0]);
  const traces: TraceEvent[] = [];
  framework.onTrace((e) => traces.push(e));
  const internals = framework as unknown as { channelRegistry: { listChannelsRaw(): unknown[] }; activeTurnTokens: Map<string, unknown>; pendingRequests: unknown[] };
  const until = async (cond: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 15_000;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const lines = () => existsSync(statusPath)
    ? readFileSync(statusPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string })
    : [];
  const command = (c: Record<string, unknown>) => appendFileSync(commandPath, JSON.stringify(c) + '\n');
  const incoming = (messageId: string, body: string) => command({ op: 'incoming', channelId: ROOM, messageId, mode: 'addressed', text: body });
  const idle = () => !internals.activeTurnTokens.has('scout') && internals.pendingRequests.length === 0;
  const original = console.error;
  console.error = () => {};
  try {
    await framework.start();
    await until(() => internals.channelRegistry.listChannelsRaw().length >= 2, 'the channels');
    if (options.sendMode) {
      command({ op: 'send-mode', ...options.sendMode });
      await until(() => lines().some((l) => l.event === 'send-mode'), 'the send mode');
    }
    incoming('in-1', ASK);
    if (options.whileWaiting) {
      await until(() => desk.waiting, 'the slow tool');
      await options.whileWaiting({ incoming, until, framework, command, events: () => lines().map((l) => l.event) });
      desk.release();
    }
    await until(() => streams >= 1 && idle(), 'the turn to end');
    await framework.runUntilIdle();
    if (options.after) {
      await options.after({ incoming, until, receipts });
      await until(() => idle(), 'the later turn to end');
      await framework.runUntilIdle();
    }
    // A receipt is delivered without being awaited: give it a moment either way.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const rows = framework.getAgent('scout')!.getContextManager().getAllMessages() as unknown as Run['rows'];
    return {
      receipts: [...receipts],
      traces,
      sends: lines().filter((l) => l.event === 'send').length,
      askId: rows.find((r) => JSON.stringify(r.content).includes(ASK))?.id,
      rows,
      streams,
    };
  } finally {
    console.error = original;
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const turnEnded = (run: Run) => run.traces.filter((t) => t.type === 'inference:turn_ended').length;
const skipResults = (run: Run) => run.rows.flatMap((r) => r.content)
  .filter((b) => b.type === 'tool_result' && (b as { toolUseId?: string }).toolUseId?.startsWith('k'))
  .map((b) => !!(b as { isError?: boolean }).isError);

function assertSkipCredit(run: Run): void {
  assert.equal(run.sends, 1, 'the send reached the connector once');
  assert.equal(turnEnded(run), 1, 'skip_reply ended the turn at its tool boundary');
  assert.equal(run.receipts.length, 1, 'one receipt for the answered request');
  const receipt = run.receipts[0]!;
  assert.equal(receipt.stopReason, 'skip_reply_after_delivery', 'labelled as a delivery then a skip, never as end_turn');
  assert.equal(receipt.agentName, 'scout');
  assert.ok(run.askId && receipt.carried.some((b) => b.messageId === run.askId), 'the opening request carried the inbound row');
  assert.deepEqual(receipt.output, []);
  assert.ok(Object.isFrozen(receipt));
}

function assertNoCredit(run: Run, why: string): void {
  assert.deepEqual(run.receipts.map((r) => r.stopReason), [], `no receipt: ${why}`);
}

describe('answered-request receipt after a confirmed send then a terminal skip_reply', () => {
  it('pilot shape: a send answered {result, msg, id} with no channel, then skip_reply, gives no receipt', async () => {
    const run = await scenario({ streams: [[SEND(), SKIP()]], sendMode: { mode: 'pilot' } });
    assert.equal(run.sends, 1);
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'nothing confirms where the send went');
  });

  it('paired control: the same answer with only a registered channelId added, then skip_reply, gives one receipt', async () => {
    assertSkipCredit(await scenario({ streams: [[SEND(), SKIP()]], sendMode: { mode: 'pilot', answers: ROOM } }));
  });

  it('a delivered send that names its channel, then skip_reply in a later round, gives one receipt', async () => {
    assertSkipCredit(await scenario({ streams: [[SEND(), SKIP()]] }));
  });

  it('a delivered send and skip_reply in the same round give one receipt (locus routing waits on the send)', async () => {
    assertSkipCredit(await scenario({ streams: [[SEND_AND_SKIP]], proseRouting: 'locus' }));
  });

  it('natural control: a delivered send, then a natural end, still gives one end_turn receipt', async () => {
    const run = await scenario({ streams: [[SEND(), NATURAL]] });
    assert.equal(turnEnded(run), 0);
    assert.deepEqual(run.receipts.map((r) => r.stopReason), ['end_turn']);
  });

  it('skip_reply alone gives no receipt', async () => {
    const run = await scenario({ streams: [[SKIP()]] });
    assert.equal(run.sends, 0);
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'a model that chose silence');
  });

  it('a failed send, then skip_reply, gives no receipt', async () => {
    const run = await scenario({ streams: [[SEND(), SKIP()]], sendMode: { mode: 'error' } });
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'the send failed');
  });

  it('a send whose answer names a channel the registry does not know, then skip_reply, gives no receipt', async () => {
    const run = await scenario({ streams: [[SEND(), SKIP()]], sendMode: { mode: 'delivered', answers: 'unregistered' } });
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'the destination is unresolved');
  });

  it('a send answered with bare text, then skip_reply, gives no receipt', async () => {
    const run = await scenario({ streams: [[SEND(), SKIP()]], sendMode: { mode: 'no-channel' } });
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'no channel in the answer');
  });

  it('a refused skip_reply after a failed same-round send, then skip_reply again, gives no receipt', async () => {
    const run = await scenario({
      streams: [[SEND_AND_SKIP, SKIP('k2')]], sendMode: { mode: 'error' }, proseRouting: 'locus',
    });
    assert.deepEqual(skipResults(run), [true, false], 'the first skip_reply was refused, the second ended the turn');
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'the send failed and the first skip was refused');
  });

  it('one delivered send and a later one whose answer names no channel, then skip_reply, gives no receipt', async () => {
    const first = round(call('s1', 'discord--send_message', { channelId: ROOM, text: '6' }), call('w1', 'desk--wait'));
    const run = await scenario({
      streams: [[first, SEND('s2'), SKIP()]],
      whileWaiting: async ({ command, events, until }) => {
        await until(() => events().includes('send'), 'the first send');
        command({ op: 'send-mode', mode: 'pilot' });
        await until(() => events().includes('send-mode'), 'the pilot mode');
      },
    });
    assert.equal(run.sends, 2);
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'a send the framework cannot vouch for');
  });

  it('an arrival heard mid-stream, between the delivered send and skip_reply, gives no receipt', async () => {
    const control = await scenario({
      streams: [[round(call('s1', 'discord--send_message', { channelId: ROOM, text: '6' }), call('w1', 'desk--wait')), SKIP()]],
      whileWaiting: async () => {},
    });
    assertSkipCredit(control);
    const run = await scenario({
      streams: [[round(call('s1', 'discord--send_message', { channelId: ROOM, text: '6' }), call('w1', 'desk--wait')), SKIP()]],
      whileWaiting: async ({ incoming, until, framework }) => {
        incoming('in-2', 'another question');
        await until(() => JSON.stringify(framework.getAgent('scout')!.getContextManager().getAllMessages()).includes('another question'), 'the arrival');
      },
    });
    assert.equal(turnEnded(run), 1);
    // The arrival wakes a turn of its own, whose natural end is its own receipt; the skip's stream gives none.
    assert.equal(run.streams, 2);
    assert.deepEqual(run.receipts.map((r) => r.stopReason), ['end_turn'], 'no receipt for the stream that heard the arrival');
  });

  it('an abort after the delivered send, before any skip_reply, gives no receipt', async () => {
    const run = await scenario({
      streams: [[round(call('s1', 'discord--send_message', { channelId: ROOM, text: '6' }), call('w1', 'desk--wait')), SKIP()]],
      whileWaiting: async ({ framework }) => { assert.equal(framework.abortInference('scout', 'test abort'), true); },
    });
    assert.equal(turnEnded(run), 0);
    assertNoCredit(run, 'the stream was aborted');
  });

  it('a non-skip tool that ends the turn after a delivered send gives no receipt', async () => {
    const run = await scenario({ streams: [[SEND(), round(call('f1', 'desk--finish'))]] });
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'only the framework skip_reply counts');
  });

  it('skip_reply beside a failing tool in its round gives no receipt', async () => {
    const run = await scenario({ streams: [[SEND(), round(call('x1', 'desk--fail'), call('k1', 'skip_reply', { reason: 'r' }))]] });
    assert.equal(turnEnded(run), 1);
    assertNoCredit(run, 'the last round did not settle cleanly');
  });

  it('gives the receipt once: a later turn\'s natural end gives its own, never a second skip receipt', async () => {
    const run = await scenario({
      streams: [[SEND(), SKIP()], [NATURAL]],
      after: async ({ incoming, until, receipts }) => {
        incoming('in-2', 'and 3 + 3?');
        await until(() => receipts.length >= 2, 'the second receipt');
      },
    });
    assert.deepEqual(run.receipts.map((r) => r.stopReason), ['skip_reply_after_delivery', 'end_turn']);
    assert.notEqual(run.receipts[0]!.compileId, run.receipts[1]!.compileId, 'each names its own stream');
  });
});
