/**
 * The answered-request receipt (answered-request.ts) for a stream whose own confirmed send opened a closed
 * channel. The framework then writes an `opened-by-reply` notice for the agent, which the stream's next tool
 * boundary hears and hands to its continuation. That notice, and only that one, is no arrival for the
 * `skip_reply_after_delivery` receipt, and the receipt names it (`openedByReply`), apart from what the opening
 * request carried, for a natural end too. Anything else heard (a human message, a row shaped like the notice
 * that the framework didn't write for this send, a changed notice, one for another channel) still leaves the
 * stream in doubt, and a notice no continuation carried is never named. Offline: the speech-route fixture, with
 * one channel registered closed, and a scripted membrane.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassthroughStrategy } from '@animalabs/context-manager';
import type { ContentBlock, NormalizedRequest, NormalizedResponse, YieldingStream } from '@animalabs/membrane';
import { AgentFramework } from '../src/index.js';
import type { AnsweredRequestReceipt, EventResponse, Module, ModuleContext, ToolCall, ToolDefinition, ToolResult } from '../src/index.js';
import { createMockResponse, MockMembrane, MockYieldingStream } from './helpers/mock-membrane.js';

const ROOM = 'discord:g1:room';
const CLOSED = 'discord:g1:general';
const ASK = 'what is 2 + 4? post it in general';
const OPENED = 'Now open:';
const text = (t: string) => ({ type: 'text', text: t }) as ContentBlock;
const call = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use', id, name, input }) as ContentBlock;
const round = (...blocks: ContentBlock[]) => createMockResponse(blocks, 'tool_use');
/** The send into the closed channel, beside a slow tool the test holds until the open's notice is stored. */
const SEND_AND_WAIT = (to = CLOSED) => round(call('s1', 'discord--send_message', { channelId: to, text: '6' }), call('w1', 'desk--wait'));
const SKIP = (id = 'k1') => round(call(id, 'skip_reply', { reason: 'answered by the send' }));
const NATURAL = createMockResponse([text('Done.')]);

/** desk--wait: a slow tool the test opens. Its context writes rows the way a module does. */
class Desk implements Module {
  readonly name = 'desk';
  waiting = false;
  ctx?: ModuleContext;
  private opened: Promise<void> = Promise.resolve();
  private open: () => void = () => {};
  close(): void { this.opened = new Promise((resolve) => { this.open = resolve; }); }
  release(): void { this.open(); }
  async start(ctx: ModuleContext): Promise<void> { this.ctx = ctx; }
  async stop(): Promise<void> { this.open(); }
  getTools(): ToolDefinition[] {
    return [{ name: 'wait', description: 'wait', inputSchema: { type: 'object', properties: {} } }];
  }
  async onProcess(): Promise<EventResponse> { return {}; }
  async handleToolCall(_c: ToolCall): Promise<ToolResult> {
    this.waiting = true;
    await this.opened;
    this.waiting = false;
    return { success: true, data: 'opened' };
  }
}

type Row = { id: string; sequence: number; participant: string; content: ContentBlock[]; metadata?: Record<string, unknown> };
interface Run {
  receipts: AnsweredRequestReceipt[];
  rows: Row[];
  notice: Row | undefined;
  askId: string | undefined;
  /** What each stream was handed as injected messages at its boundaries, in order. */
  injected: Array<Array<{ participant?: string; content: unknown[] }>>;
  streams: number;
  turnEnded: number;
}

interface Waiting {
  framework: AgentFramework;
  desk: Desk;
  notice: () => Row | undefined;
  rows: () => Row[];
  incoming: (id: string, body: string) => void;
  until: (c: () => boolean, w: string) => Promise<void>;
}

async function scenario(options: {
  streams: NormalizedResponse[][];
  closed?: string[];
  sendMode?: { mode: string; answers?: string };
  proseRouting?: 'disabled' | 'locus';
  supportsInjectedMessages?: boolean;
  /** Runs while the send's round waits on desk--wait, once the open's notice is stored (or not, with `noNotice`). */
  whileWaiting?: (h: Waiting) => Promise<void>;
  noNotice?: boolean;
}): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'af-opened-notice-receipt-'));
  const commandPath = join(dir, 'commands.jsonl');
  const statusPath = join(dir, 'status.jsonl');
  writeFileSync(commandPath, '');
  const membrane = new MockMembrane();
  const made: MockYieldingStream[] = [];
  membrane.streamYielding = (request: NormalizedRequest): YieldingStream => {
    membrane.calls.push(request);
    const stream = new MockYieldingStream(options.streams[made.length] ?? [NATURAL], options.supportsInjectedMessages ?? true);
    made.push(stream);
    return stream;
  };
  const receipts: AnsweredRequestReceipt[] = [];
  const strategy = new PassthroughStrategy();
  (strategy as unknown as { noteAnsweredRequest: unknown }).noteAnsweredRequest = (r: AnsweredRequestReceipt) => { receipts.push(r); };
  const desk = new Desk();
  desk.close();
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'),
    membrane: membrane.asMembrane(),
    agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', strategy, allowedTools: 'all', proseRouting: options.proseRouting ?? 'disabled' }],
    mcplServers: [{
      id: 'discord', command: process.execPath, args: [join(import.meta.dirname, 'fixtures/speech-route-mcpl-server.mjs')],
      env: { STATUS_PATH: statusPath, COMMAND_PATH: commandPath, SEND_TOOL: '1', CLOSED_CHANNELS: (options.closed ?? [CLOSED]).join(',') },
      toolPrefix: 'discord',
    }],
    modules: [desk],
    syncIntervalMs: 0,
    errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
  } as Parameters<typeof AgentFramework.create>[0]);
  let turnEnded = 0;
  framework.onTrace((e) => { if (e.type === 'inference:turn_ended') turnEnded++; });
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
  const rows = () => framework.getAgent('scout')!.getContextManager().getAllMessages() as unknown as Row[];
  const notice = () => rows().find((r) => r.metadata?.kind === 'channel-notice' && JSON.stringify(r.content).includes(OPENED));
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
    await until(() => desk.waiting, 'the slow tool');
    if (!options.noNotice) await until(() => notice() !== undefined, 'the opened-by-reply notice');
    await options.whileWaiting?.({ framework, desk, notice, rows, incoming, until });
    desk.release();
    await until(() => made.length >= 1 && idle(), 'the turn to end');
    await framework.runUntilIdle();
    // A receipt is delivered without being awaited: give it a moment.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const all = rows();
    return {
      receipts: [...receipts],
      rows: all,
      notice: notice(),
      askId: all.find((r) => JSON.stringify(r.content).includes(ASK))?.id,
      injected: made.map((s) => s.receivedToolResultOptions.flatMap((o) => o?.injectedMessages ?? [])),
      streams: made.length,
      turnEnded,
    };
  } finally {
    console.error = original;
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const reasons = (run: Run) => run.receipts.map((r) => r.stopReason);
const injectedNotice = (run: Run) => run.injected[0]!.some((m) => JSON.stringify(m.content).includes(OPENED));

/** The receipt names the notice, and only it, apart from the opening request's carried rows. */
function assertNamesNotice(run: Run, receipt: AnsweredRequestReceipt): void {
  const notice = run.notice!;
  assert.ok(notice, 'the open wrote its notice');
  assert.equal(notice.metadata?.ownRowOf, undefined, 'the notice is no own row of the agent');
  assert.ok(injectedNotice(run), 'the boundary handed the notice to the continuation');
  assert.deepEqual(receipt.openedByReply?.map((n) => [n.messageId, n.sequence, n.serverId, n.channelId]),
    [[notice.id, notice.sequence, 'discord', CLOSED]]);
  assert.match(receipt.openedByReply![0]!.digest, /^[0-9a-f]{64}$/);
  assert.ok(!receipt.carried.some((b) => b.messageId === notice.id), 'the opening request did not carry the notice');
  assert.ok(run.askId && receipt.carried.some((b) => b.messageId === run.askId), 'the opening request carried the ask');
  assert.ok(Object.isFrozen(receipt.openedByReply) && Object.isFrozen(receipt.openedByReply![0]));
  assert.ok(run.rows.some((r) => r.id === notice.id), 'the notice stays stored');
}

describe('answered-request receipt and the stream\'s own opened-by-reply notice', () => {
  it('control: a send into an open channel, then skip_reply, writes no notice and names none', async () => {
    const run = await scenario({ streams: [[SEND_AND_WAIT(), SKIP()]], closed: [], noNotice: true });
    assert.equal(run.notice, undefined);
    assert.deepEqual(reasons(run), ['skip_reply_after_delivery']);
    assert.equal('openedByReply' in run.receipts[0]!, false);
  });

  it('a confirmed send that opened the closed channel, then skip_reply, gives one receipt naming the notice', async () => {
    const run = await scenario({ streams: [[SEND_AND_WAIT(), SKIP()]] });
    assert.equal(run.turnEnded, 1);
    assert.deepEqual(reasons(run), ['skip_reply_after_delivery']);
    assertNamesNotice(run, run.receipts[0]!);
  });

  it('a confirmed send that opened the closed channel, then a natural end, gives end_turn naming the notice', async () => {
    const run = await scenario({ streams: [[SEND_AND_WAIT(), NATURAL]] });
    assert.equal(run.turnEnded, 0);
    assert.deepEqual(reasons(run), ['end_turn']);
    assertNamesNotice(run, run.receipts[0]!);
  });

  it('a human message heard beside the notice leaves the skip in doubt: no receipt for that stream', async () => {
    const run = await scenario({
      streams: [[SEND_AND_WAIT(), SKIP()]],
      whileWaiting: async ({ incoming, until, rows }) => {
        incoming('in-2', 'another question');
        await until(() => JSON.stringify(rows()).includes('another question'), 'the arrival');
      },
    });
    assert.ok(injectedNotice(run), 'both were heard and handed on');
    // The arrival wakes a turn of its own, whose natural end is its own receipt; the skip's stream gives none.
    assert.equal(run.streams, 2);
    assert.deepEqual(reasons(run), ['end_turn']);
  });

  it('a human message beside the notice, then a natural end: the receipt names the notice and never the human row', async () => {
    let human: string | undefined;
    const run = await scenario({
      streams: [[SEND_AND_WAIT(), NATURAL]],
      whileWaiting: async ({ incoming, until, rows }) => {
        incoming('in-2', 'another question');
        await until(() => (human = rows().find((r) => JSON.stringify(r.content).includes('another question'))?.id) !== undefined, 'the arrival');
      },
    });
    assert.equal(reasons(run)[0], 'end_turn');
    assertNamesNotice(run, run.receipts[0]!);
    assert.ok(human && !run.receipts[0]!.openedByReply!.some((n) => n.messageId === human));
    assert.ok(!run.receipts[0]!.carried.some((b) => b.messageId === human));
  });

  it('a row shaped exactly like the notice that the framework did not write for this send leaves the skip in doubt', async () => {
    const run = await scenario({
      streams: [[SEND_AND_WAIT(), SKIP()]],
      whileWaiting: async ({ desk, notice, until, rows }) => {
        const real = notice()!;
        const before = rows().length;
        desk.ctx!.addMessage('user', real.content, { ...real.metadata } as never, { forAgent: 'scout' });
        await until(() => rows().length > before, 'the forged row');
      },
    });
    const forged = run.rows.filter((r) => r.metadata?.kind === 'channel-notice' && JSON.stringify(r.content).includes(OPENED));
    assert.equal(forged.length, 2, 'the real notice and the forgery are both stored');
    assert.equal(run.turnEnded, 1);
    assert.deepEqual(reasons(run), [], 'no receipt: a forged notice is an arrival');
  });

  it('a notice changed after it was written leaves the skip in doubt', async () => {
    const run = await scenario({
      streams: [[SEND_AND_WAIT(), SKIP()]],
      whileWaiting: async ({ desk, notice }) => {
        desk.ctx!.editMessage(notice()!.id, [text('[channels] Now open: something else entirely.')]);
      },
    });
    assert.equal(run.turnEnded, 1);
    assert.deepEqual(reasons(run), []);
  });

  it('a changed notice, then a natural end: end_turn names no notice', async () => {
    const run = await scenario({
      streams: [[SEND_AND_WAIT(), NATURAL]],
      whileWaiting: async ({ desk, notice }) => {
        desk.ctx!.editMessage(notice()!.id, [text('[channels] Now open: something else entirely.')]);
      },
    });
    assert.deepEqual(reasons(run), ['end_turn']);
    assert.equal('openedByReply' in run.receipts[0]!, false);
  });

  it('a notice kept for another channel than the send\'s confirmed destination leaves the skip in doubt', async () => {
    const run = await scenario({
      streams: [[SEND_AND_WAIT(), SKIP()]],
      whileWaiting: async ({ framework }) => {
        // White-box: each kept notice, as read, names another channel than the one the send reached.
        const kept = (framework as unknown as { replyOpenNotices: WeakMap<object, Array<Record<string, unknown>>> }).replyOpenNotices;
        const read = kept.get.bind(kept);
        kept.get = (key: object) => read(key)?.map((n) => ({ ...n, to: { serverId: 'discord', channelId: ROOM } }));
      },
    });
    assert.equal(run.turnEnded, 1);
    assert.deepEqual(reasons(run), []);
  });

  it('a send whose delivery is unknown (bare text answer) opens the channel, but no receipt follows the skip', async () => {
    const run = await scenario({ streams: [[SEND_AND_WAIT(), SKIP()]], sendMode: { mode: 'no-channel' } });
    assert.ok(run.notice, 'the open still wrote its notice');
    assert.equal(run.turnEnded, 1);
    assert.deepEqual(reasons(run), []);
  });

  it('a send whose delivery is unknown, then a natural end: end_turn names no notice', async () => {
    const run = await scenario({ streams: [[SEND_AND_WAIT(), NATURAL]], sendMode: { mode: 'no-channel' } });
    assert.ok(run.notice);
    assert.deepEqual(reasons(run), ['end_turn']);
    assert.equal('openedByReply' in run.receipts[0]!, false);
  });

  it('a failed send opens nothing and gives no receipt', async () => {
    const run = await scenario({ streams: [[SEND_AND_WAIT(), SKIP()]], sendMode: { mode: 'error' }, noNotice: true });
    assert.equal(run.notice, undefined);
    assert.deepEqual(reasons(run), []);
  });

  it('a notice heard at the boundary skip_reply ends, carried by no continuation, gives no receipt', async () => {
    const run = await scenario({
      streams: [[round(call('s1', 'discord--send_message', { channelId: CLOSED, text: '6' }), call('w1', 'desk--wait'), call('k1', 'skip_reply', { reason: 'sent' }))]],
      proseRouting: 'locus',
    });
    assert.ok(run.notice);
    assert.equal(run.turnEnded, 1);
    assert.deepEqual(run.injected[0], [], 'nothing was handed to a continuation');
    assert.deepEqual(reasons(run), []);
  });

  it('a stream that carries no injected messages never hears the notice, and its receipt names none', async () => {
    const run = await scenario({ streams: [[SEND_AND_WAIT(), SKIP()]], supportsInjectedMessages: false });
    assert.ok(run.notice);
    assert.ok(!injectedNotice(run));
    assert.deepEqual(reasons(run), ['skip_reply_after_delivery']);
    assert.equal('openedByReply' in run.receipts[0]!, false, 'nothing proves the notice reached a request');
  });
});
