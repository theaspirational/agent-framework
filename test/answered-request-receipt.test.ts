/**
 * A context strategy's opt-in receipt of an answered ordinary request
 * (answered-request.ts): told once, when an ordinary turn's stream completes
 * naturally, of the stored bodies its compile carried (with a digest of each
 * as the compile read them). No stored-output claims. Nothing for an undo,
 * a redo, a puppet call, an
 * edit, a refused or failed start, an aborted stream or a refusal. Offline: a
 * fake transport answers each stream from its own script.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassthroughStrategy, type ContextStrategy } from '@animalabs/context-manager';
import type { ContentBlock, NormalizedRequest, NormalizedResponse, YieldingStream } from '@animalabs/membrane';
import { AgentFramework, storedBodyDigest } from '../src/index.js';
import type { AnsweredRequestReceipt, EventResponse, Module, ModuleContext, ProcessEvent, ToolDefinition, ToolResult, TraceEvent } from '../src/index.js';
import { createMockResponse, HeldStream, MockMembrane, MockYieldingStream } from './helpers/mock-membrane.js';

const text = (t: string): ContentBlock => ({ type: 'text', text: t } as ContentBlock);
const toolUse = (id: string, name: string): ContentBlock => ({ type: 'tool_use', id, name, input: {} } as ContentBlock);

async function until(cond: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Each stream opened takes the next script: its responses, and a gate it waits on, if any. */
class ScriptedMembrane extends MockMembrane {
  scripts: Array<{ responses: NormalizedResponse[]; held?: Promise<void> }> = [];
  override streamYielding(request: NormalizedRequest, _options?: unknown): YieldingStream {
    this.calls.push(request);
    const script = this.scripts.shift() ?? { responses: [createMockResponse([text('Default response')])] };
    const stream = script.held ? new HeldStream(script.held, script.responses) : new MockYieldingStream(script.responses);
    this.lastStream = stream;
    return stream;
  }
}

/** Takes inbound text as a User row and wakes; keeps its context for edits; has a ping tool, and a slow one. */
class Desk implements Module {
  readonly name = 'desk';
  ctx?: ModuleContext;
  slow?: Promise<void>;
  async start(ctx: ModuleContext): Promise<void> { this.ctx = ctx; }
  async stop(): Promise<void> {}
  getTools(): ToolDefinition[] {
    return [
      { name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } },
      { name: 'slow', description: 'slow', inputSchema: { type: 'object', properties: {} } },
    ];
  }
  async handleToolCall(call: { name: string }): Promise<ToolResult> {
    if (call.name === 'slow') await this.slow;
    return { success: true, data: 'pong' };
  }
  async onProcess(event: ProcessEvent): Promise<EventResponse> {
    if (event.type !== 'external-message') return {};
    return { addMessages: [{ participant: 'User', content: (event as { content: unknown }).content as never }], requestInference: true };
  }
}

type Row = { id: string; participant: string; content: ContentBlock[] };

describe('answered ordinary request receipt (strategy noteAnsweredRequest)', () => {
  let tempDir: string;
  let membrane: ScriptedMembrane;
  let desk: Desk;
  let framework: AgentFramework | undefined;
  let receipts: AnsweredRequestReceipt[];
  let traces: TraceEvent[];
  let errors: unknown[][];
  const quiet = { log: console.log, error: console.error, warn: console.warn };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'answered-receipt-'));
    membrane = new ScriptedMembrane();
    desk = new Desk();
    receipts = [];
    traces = [];
    errors = [];
    console.log = () => {}; console.warn = () => {};
    console.error = (...args: unknown[]) => { errors.push(args); };
  });
  afterEach(async () => {
    try { await framework?.stop(); } finally {
      framework = undefined;
      Object.assign(console, quiet);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function boot(options: {
    hook?: boolean | ((receipt: AnsweredRequestReceipt) => void | PromiseLike<void>);
    strategy?: ContextStrategy;
    toolWrapperProseGuard?: boolean;
    admit?: (request: NormalizedRequest) => unknown;
  } = {}): Promise<AgentFramework> {
    const strategy = options.strategy ?? new PassthroughStrategy();
    const hook = options.hook ?? true;
    if (hook) {
      (strategy as unknown as { noteAnsweredRequest: unknown }).noteAnsweredRequest = (receipt: AnsweredRequestReceipt) => {
        receipts.push(receipt);
        if (typeof hook === 'function') return hook(receipt);
      };
    }
    if (options.admit) (strategy as unknown as { admitAssembledRequest: unknown }).admitAssembledRequest = options.admit;
    framework = await AgentFramework.create({
      storePath: join(tempDir, 'store'),
      membrane: membrane.asMembrane(),
      agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', strategy, allowedTools: 'all', toolWrapperProseGuard: options.toolWrapperProseGuard }],
      modules: [desk],
      syncIntervalMs: 0,
      maintenanceIntervalMs: 50,
      errorPolicy: { maxRetries: 0, onInferenceError: () => ({ retry: false }) },
    } as Parameters<typeof AgentFramework.create>[0]);
    framework.onTrace((e) => traces.push(e));
    framework.start();
    return framework;
  }
  const agent = () => framework!.getAgent('scout')!;
  const cm = () => agent().getContextManager();
  const send = (body: string | ContentBlock[]) => framework!.pushEvent({
    type: 'external-message', source: 'test', content: typeof body === 'string' ? [text(body)] : body, metadata: {}, triggerInference: true,
  } as unknown as ProcessEvent);
  const of = (type: string) => traces.filter((e) => e.type === type);
  const rows = (): Row[] => framework!.getAgent('scout')!.getContextManager().getAllMessages() as unknown as Row[];
  const rowWith = (needle: string): Row => {
    const row = rows().find((r) => JSON.stringify(r.content).includes(needle));
    assert.ok(row, `a stored row holds ${needle}`);
    return row;
  };
  const digestNow = (id: string): string => {
    const row = framework!.getAgent('scout')!.getContextManager().getMessage(id);
    assert.ok(row, `row ${id} is readable`);
    return storedBodyDigest([row]);
  };
  const carriedOf = (receipt: AnsweredRequestReceipt, id: string) => receipt.carried.find((b) => b.messageId === id);
  const reply = (...blocks: ContentBlock[]) => ({ responses: [createMockResponse(blocks)] });

  it('names an ordinary append with its digest as read, once the stream completes', async () => {
    await boot();
    membrane.scripts.push(reply(text('hi there')));
    send('hello receipt');
    await until(() => receipts.length === 1, 'the receipt');
    await sleep(30);
    assert.equal(receipts.length, 1, 'one receipt for one answered request');
    const receipt = receipts[0]!;
    const input = rowWith('hello receipt');
    const answer = rowWith('hi there');
    assert.equal(receipt.agentName, 'scout');
    assert.equal(receipt.stopReason, 'end_turn');
    assert.equal(typeof receipt.compileId, 'string');
    assert.equal(typeof receipt.branch.id, 'string');
    assert.equal(typeof receipt.branch.name, 'string');
    assert.ok(receipt.namespace.length > 0);
    const carried = carriedOf(receipt, input.id);
    assert.ok(carried, 'the inbound row is carried');
    assert.deepEqual(carried.members, [input.id]);
    assert.equal(carried.digest, digestNow(input.id), 'its digest is the row as it stands, unedited');
    assert.equal(carriedOf(receipt, answer.id), undefined, 'the reply was stored after the request, so it is not carried');
    assert.ok(membrane.calls[0]!.messages.some((m) => m.content.some((b) => b.type === 'text' && b.text === 'hello receipt')));
    assert.deepEqual(receipt.output, [], 'output evidence is intentionally disabled');
    assert.deepEqual(receipt.withheld, []);
    assert.ok([receipt, receipt.carried, receipt.withheld, receipt.output, receipt.branch, carried, carried.members].every(Object.isFrozen));
    // No payload: the receipt holds ids, sequences, digests and the branch, never content.
    assert.ok(!JSON.stringify(receipt).includes('hello receipt') && !JSON.stringify(receipt).includes('hi there'));
    assert.equal(of('inference:completed').length, 1);
  });

  it('binds the revision the answer saw: an edit after it no longer matches, and a later real answer carries the edit', async () => {
    await boot();
    membrane.scripts.push(reply(text('first answer')));
    send('question v1');
    await until(() => receipts.length === 1, 'the first receipt');
    const input = rowWith('question v1');
    const answered = carriedOf(receipts[0]!, input.id)!.digest;
    desk.ctx!.editMessage(input.id as never, [text('question v2')]);
    assert.ok(JSON.stringify(rowWith('question v2').content).includes('v2'), 'the row was edited in place');
    assert.equal(rowWith('question v2').id, input.id, 'same row id');
    assert.notEqual(digestNow(input.id), answered, 'the answered revision no longer stands');
    await sleep(50);
    assert.equal(receipts.length, 1, 'an edit answers nothing');
    membrane.scripts.push(reply(text('second answer')));
    send('follow-up');
    await until(() => receipts.length === 2, 'the second receipt');
    assert.equal(carriedOf(receipts[1]!, input.id)?.digest, digestNow(input.id), 'the next answered request carried the edit');
    // An edit back to the original text is not the answered revision coming back as a fresh answer: the old
    // receipt's digest matches it again (the bytes it names are the bytes stored), and no new receipt is given.
    desk.ctx!.editMessage(input.id as never, [text('question v1')]);
    assert.equal(digestNow(input.id), answered, 'the same bytes, the same digest');
    await sleep(50);
    assert.equal(receipts.length, 2, 'and no receipt for the edit');
  });

  it('keeps the revision the compile read when the row is edited while the request is in flight', async () => {
    await boot();
    let release!: () => void;
    membrane.scripts.push({ responses: [createMockResponse([text('late answer')])], held: new Promise<void>((r) => { release = r; }) });
    send('live question');
    await until(() => membrane.calls.length === 1, 'the request to be opened');
    const input = rowWith('live question');
    const before = digestNow(input.id);
    desk.ctx!.editMessage(input.id as never, [text('live question, edited mid-flight')]);
    release();
    await until(() => receipts.length === 1, 'the receipt');
    assert.equal(carriedOf(receipts[0]!, input.id)?.digest, before, 'the digest is of the revision the request carried');
    assert.notEqual(digestNow(input.id), before, 'so the edit is not credited to the older answer');
  });

  it('gives nothing for an undo or a redo: the rows come back, no answer does', async () => {
    await boot();
    membrane.scripts.push(reply(text('answered once')));
    send('to be undone');
    await until(() => receipts.length === 1, 'the receipt');
    await until(() => framework!.getAgent('scout')!.state.status === 'idle', 'idle');
    await sleep(30);
    const calls = membrane.calls.length;
    assert.equal(framework!.undoLastTurn('scout').undone, true);
    assert.equal(framework!.redo('scout').redone, true);
    assert.equal(framework!.undoLastTurn('scout').undone, true);
    assert.equal(framework!.redo('scout').redone, true);
    await sleep(80);
    assert.equal(receipts.length, 1, 'no receipt for re-presentation');
    assert.equal(membrane.calls.length, calls, 'and no request');
  });

  it('gives no receipt for a puppet call; a later answer can carry it as input', async () => {
    await boot();
    membrane.scripts.push(reply(text('warm')));
    send('warm up');
    await until(() => receipts.length === 1, 'the first receipt');
    await until(() => framework!.getAgent('scout')!.state.status === 'idle', 'idle');
    const puppet = await framework!.puppetToolCall('scout', 'desk--ping', {});
    assert.equal(puppet.result.success, true);
    await sleep(50);
    assert.equal(receipts.length, 1, 'a puppet call answers nothing');
    const puppetRow = rows().find((r) => r.content.some((b) => b.type === 'tool_use' && (b as { id?: string }).id === puppet.toolUseId));
    assert.ok(puppetRow, 'the puppet stored a tool_use row');
    assert.equal(puppetRow.participant, 'scout', 'shaped as the resident\'s own round');
    membrane.scripts.push(reply(text('after the puppet')));
    send('next');
    await until(() => receipts.length === 2, 'the second receipt');
    const second = receipts[1]!;
    assert.ok(carriedOf(second, puppetRow.id), 'the puppet row is carried input');
    assert.deepEqual(second.output, []);
  });

  it('credits opening input after a real tool loop without claiming later rows', async () => {
    await boot();
    membrane.scripts.push({ responses: [
      createMockResponse([text('let me check'), toolUse('call_1', 'desk--ping')], 'tool_use'),
      createMockResponse([text('done checking')]),
    ] });
    send('check please');
    await until(() => receipts.length === 1, 'the receipt');
    assert.ok(rowWith('done checking'));
    assert.deepEqual(receipts[0]!.output, []);
    assert.deepEqual(receipts[0]!.carried.map((body) => body.messageId), [rowWith('check please').id]);
  });

  it('gives nothing for a refusal or an aborted stream', async () => {
    await boot();
    membrane.scripts.push({ responses: [createMockResponse([text('I will not')], 'refusal')] });
    send('refused question');
    await until(() => of('inference:completed').length === 1, 'the refused turn');
    await sleep(30);
    assert.equal(receipts.length, 0, 'a refusal is not an answer');

    let finish!: () => void;
    desk.slow = new Promise<void>((r) => { finish = r; });
    membrane.scripts.push({ responses: [
      createMockResponse([text('working'), toolUse('call_s', 'desk--slow')], 'tool_use'),
      createMockResponse([text('never reached')]),
    ] });
    send('slow question');
    await until(() => framework!.getAgent('scout')!.state.status === 'waiting_for_tools', 'the slow tool');
    assert.equal(framework!.abortInference('scout'), true);
    finish();
    await until(() => framework!.getAgent('scout')!.state.status === 'idle', 'idle after the abort');
    await sleep(50);
    assert.equal(receipts.length, 0, 'an aborted stream is not an answer');
  });

  it('gives nothing for a start whose admission refuses (held) or fails, and nothing reaches the transport', async () => {
    let verdict: unknown = { admitted: false, reason: 'zz full' };
    await boot({ admit: () => verdict });
    // A refusal is held only while the context reports not ready (the pressure it refuses for).
    let pressure = true;
    (framework!.getAgent('scout')!.getContextManager() as unknown as { isReady(): boolean }).isReady = () => !pressure;
    send('held question');
    await until(() => of('inference:held').length === 1, 'the refused start to be held');
    await sleep(50);
    assert.equal(membrane.calls.length, 0, 'a held start sent nothing');
    assert.equal(receipts.length, 0, 'and was answered by nothing');
    verdict = 'not a verdict';
    pressure = false;
    // The hold releases on readiness, and the released start's admission now fails it.
    await until(() => of('inference:failed').length >= 1, 'the released start to fail');
    await sleep(50);
    assert.equal(membrane.calls.length, 0, 'a failed start sent nothing');
    assert.equal(receipts.length, 0);
  });

  it('withholds a body the compile carried incompletely', async () => {
    await boot();
    // Wrap the compile so its provenance reports the inbound body as incomplete (a shard missing), as a
    // strategy that truncated it would.
    const cm = framework!.getAgent('scout')!.getContextManager() as unknown as { compile: (...args: unknown[]) => Promise<{ provenance?: { messages: Array<{ kind: string; bodies?: Array<{ messageId: string; complete: boolean; missing?: string[] }> }> } }> };
    const compile = cm.compile.bind(cm);
    cm.compile = async (...args: unknown[]) => {
      const result = await compile(...args);
      for (const m of result.provenance?.messages ?? []) {
        for (const b of m.bodies ?? []) {
          if (JSON.stringify(rows().find((r) => r.id === b.messageId)?.content ?? '').includes('truncated question')) {
            b.complete = false; b.missing = ['content'];
          }
        }
      }
      return result;
    };
    membrane.scripts.push(reply(text('partial answer')));
    send('truncated question');
    await until(() => receipts.length === 1, 'the receipt');
    const id = rowWith('truncated question').id;
    assert.equal(carriedOf(receipts[0]!, id), undefined, 'not named as carried');
    assert.deepEqual(receipts[0]!.withheld, [{ messageId: id, reason: 'incomplete' }]);
  });

  it('is opt-in: without the hook nothing is kept or told, and the turn is as before', async () => {
    await boot({ hook: false });
    membrane.scripts.push(reply(text('plain')));
    send('no hook');
    await until(() => of('inference:completed').length === 1, 'the turn');
    assert.equal(receipts.length, 0);
    assert.equal(membrane.calls.length, 1);
    assert.ok(rowWith('plain'));
  });

  it('logs what the hook throws and leaves the turn complete', async () => {
    await boot({ hook: () => { throw new Error('zz hook failed'); } });
    membrane.scripts.push(reply(text('still fine')));
    send('throwing hook');
    await until(() => receipts.length === 1, 'the hook to be called');
    await until(() => framework!.getAgent('scout')!.state.status === 'idle', 'idle');
    assert.equal(of('inference:completed').length, 1);
    assert.equal(of('inference:failed').length, 0);
    assert.ok(errors.some((args) => String(args[0]).includes('[answered-request] scout')), 'the throw is logged');
    membrane.scripts.push(reply(text('next fine')));
    send('again');
    await until(() => receipts.length === 2, 'the next turn is unaffected');
  });
  it('withholds the peer thinking row transcribed to [no text], but credits an unchanged wake', async () => {
    await boot();
    agent().setForeignRounds('transcript');
    const peer = cm().addMessage('peer', [{ type: 'thinking', thinking: 'hidden peer thoughts', signature: 'peer-sig' }], {});
    cm().presentRows([peer]);
    send('transcript wake');
    await until(() => receipts.length === 1, 'the receipt');
    const offered = membrane.calls[0]!.messages.find((m) => m.participant === 'peer');
    assert.deepEqual(offered?.content, [text('[no text]')]);
    assert.equal(carriedOf(receipts[0]!, peer), undefined);
    assert.deepEqual(receipts[0]!.withheld, [{ messageId: peer, reason: 'transformed' }]);
    assert.ok(carriedOf(receipts[0]!, rowWith('transcript wake').id));
  });

  it('withholds an own mixed body when the sanitizer drops its blank native-item block', async () => {
    await boot();
    agent().setForeignRounds('raw');
    const native = { type: 'text', text: '', rawItem: { type: 'server_tool_use', id: 'native_1', name: 'web_search' } } as ContentBlock;
    const mixed = agent().addAssistantResponse([text('surviving text'), native])!;
    assert.equal(cm().getMessage(mixed)?.content.length, 2);
    send('sanitize wake');
    await until(() => receipts.length === 1, 'the receipt');
    const offered = membrane.calls[0]!.messages.find((m) => m.participant === 'scout');
    assert.deepEqual(offered?.content, [text('surviving text')]);
    assert.equal(carriedOf(receipts[0]!, mixed), undefined);
    assert.deepEqual(receipts[0]!.withheld, [{ messageId: mixed, reason: 'transformed' }]);
    assert.ok(carriedOf(receipts[0]!, rowWith('sanitize wake').id));
  });

  it('does not use a surviving part as proof of a split compiled carrier', async () => {
    await boot();
    const mixed = agent().addAssistantResponse([
      text('split preamble'), toolUse('call_split', 'desk--ping'),
      { type: 'tool_result', toolUseId: 'call_split', content: 'split result' }, text('split tail'),
    ])!;
    send('split wake');
    await until(() => receipts.length === 1, 'the receipt');
    const offered = membrane.calls[0]!.messages;
    assert.ok(offered.some((m) => m.participant === 'user' && m.content.some((b) => b.type === 'tool_result')));
    assert.ok(offered.some((m) => m.participant === 'scout' && m.content.some((b) => b.type === 'text' && b.text === 'split tail')));
    assert.equal(carriedOf(receipts[0]!, mixed), undefined);
    assert.equal(receipts[0]!.withheld.find((b) => b.messageId === mixed)?.reason, 'ambiguous');
    assert.ok(carriedOf(receipts[0]!, rowWith('split wake').id));
  });

  it('withholds a raw source when CM attributes its relocated result elsewhere', async () => {
    class RelocateResult extends PassthroughStrategy {
      override select(...args: Parameters<PassthroughStrategy['select']>) {
        const entries = super.select(...args);
        const source = entries.find((entry) => entry.content.some((b) => b.type === 'tool_result'));
        if (!source) return entries;
        const moved = source.content.find((b) => b.type === 'tool_result')!;
        if (moved.type !== 'tool_result') return entries;
        const at = entries.indexOf(source);
        return [
          ...entries.slice(0, at),
          { ...source, content: source.content.filter((b) => b !== moved), relocatedResults: [moved.toolUseId] },
          { index: source.index, participant: 'user', content: [moved], relocatedBlocks: [moved] },
          ...entries.slice(at + 1),
        ];
      }
    }
    await boot({ strategy: new RelocateResult() });
    const moved = agent().addAssistantResponse([
      text('relocation preamble'), toolUse('call_move', 'desk--ping'),
      { type: 'tool_result', toolUseId: 'call_move', content: 'relocated result' },
    ])!;
    send('relocation wake');
    await until(() => receipts.length === 1, 'the receipt');
    const offered = membrane.calls[0]!.messages;
    assert.ok(offered.some((m) => m.participant === 'user' && m.content.some((b) => b.type === 'tool_result')));
    assert.ok(offered.some((m) => m.participant === 'scout' && !m.content.some((b) => b.type === 'tool_result')));
    assert.equal(carriedOf(receipts[0]!, moved), undefined);
    assert.deepEqual(receipts[0]!.withheld, [{ messageId: moved, reason: 'transformed' }]);
    assert.ok(carriedOf(receipts[0]!, rowWith('relocation wake').id));
  });

  it('does not vouch for a carrier replaced with an equal copy during admission', async () => {
    await boot({ admit: (request) => {
      // The admission contract forbids mutation; evidence nonetheless fails
      // closed when an observer replaces an offered carrier.
      request.messages[0] = structuredClone(request.messages[0]!);
      return { admitted: true };
    } });
    send('equal replacement');
    await until(() => receipts.length === 1, 'the receipt');
    const input = rowWith('equal replacement');
    assert.deepEqual(membrane.calls[0]!.messages[0]?.content, input.content);
    assert.equal(carriedOf(receipts[0]!, input.id), undefined);
    assert.deepEqual(receipts[0]!.withheld, [{ messageId: input.id, reason: 'transformed' }]);
  });

  it('does not credit an unselected row even when equal text is offered', async () => {
    class OmitOne extends PassthroughStrategy {
      omit?: string;
      override select(...args: Parameters<PassthroughStrategy['select']>) {
        return super.select(...args).filter((entry) => entry.sourceMessageId !== this.omit);
      }
    }
    const strategy = new OmitOne();
    await boot({ strategy });
    const omitted = cm().addMessage('User', [text('duplicate question')]);
    cm().presentRows([omitted]);
    strategy.omit = omitted;
    send('duplicate question');
    await until(() => receipts.length === 1, 'the receipt');
    const offered = membrane.calls[0]!.messages.filter((m) => m.content.some((b) => b.type === 'text' && b.text === 'duplicate question'));
    assert.equal(offered.length, 1);
    const matching = rows().filter((r) => r.content.some((b) => b.type === 'text' && b.text === 'duplicate question'));
    assert.equal(matching.length, 2);
    assert.deepEqual(receipts[0]!.carried.map((b) => b.messageId), [matching.find((r) => r.id !== omitted)!.id]);
    assert.ok(!receipts[0]!.withheld.some((b) => b.messageId === omitted));
  });

  it('never attributes the edited stored reply to the model', async () => {
    await boot();
    let atAdd: string | undefined;
    cm().onMessage((event) => {
      if (event.type !== 'add' || event.message.participant !== 'scout') return;
      if (!event.message.content.some((b) => b.type === 'text' && b.text === 'MODEL-ANSWER')) return;
      atAdd = storedBodyDigest([event.message]);
      desk.ctx!.editMessage(event.message.id as never, [text('NOT-MODEL-ANSWER')]);
    });
    membrane.scripts.push(reply(text('MODEL-ANSWER')));
    send('output edit wake');
    await until(() => receipts.length === 1, 'the receipt');
    assert.ok(atAdd, 'listener saw the actual model answer at add time');
    assert.notEqual(digestNow(rowWith('NOT-MODEL-ANSWER').id), atAdd);
    assert.deepEqual(receipts[0]!.output, []);
    assert.ok(carriedOf(receipts[0]!, rowWith('output edit wake').id));
  });

  it('does not credit sharded inputs or claim any part of a sharded model reply', async () => {
    class Shard extends PassthroughStrategy {
      chunkIngressMessage(participant: string, content: ContentBlock[]) {
        if (content.length !== 2) return null;
        return { bodyGroupId: `test-body-${participant}`, shards: content.map((block, shardIndex) => ({ content: [block], shardIndex })) };
      }
    }
    await boot({ strategy: new Shard() });
    membrane.scripts.push(reply(text('FIRST'), text('SECOND')));
    send([text('input first'), text('input second')]);
    await until(() => receipts.length === 1, 'the receipt');
    const head = rowWith('input first');
    assert.notEqual(head.id, rowWith('input second').id);
    assert.notEqual(rowWith('FIRST').id, rowWith('SECOND').id, 'both output shards landed');
    assert.match(JSON.stringify(membrane.calls[0]!.messages), /input first.*input second/);
    assert.deepEqual(receipts[0]!.carried, []);
    assert.deepEqual(receipts[0]!.withheld, [{ messageId: head.id, reason: 'ambiguous' }]);
    assert.deepEqual(receipts[0]!.output, []);
  });

  for (const reason of ['no_progress', 'round_limit', 'max_tokens', 'abort'] as const) {
    it(`does not credit a complete event with stop reason ${reason}`, async () => {
      await boot();
      membrane.scripts.push({ responses: [createMockResponse([], reason)] });
      send('contained wake');
      await until(() => of('inference:completed').length === 1, 'the terminal trace');
      assert.equal(membrane.calls.length, 1);
      assert.equal(receipts.length, 0);
    });
  }

  it('does not credit whole-wrapper prose containment', async () => {
    await boot({ toolWrapperProseGuard: true });
    membrane.scripts.push(reply(text('<desk--ping/>')));
    send('wrapper wake');
    await until(() => of('inference:completed').length === 1, 'the terminal trace');
    assert.ok(rowWith('No tool was called.'));
    assert.equal(receipts.length, 0);
  });

  it('does not tell the replacement when select queues a strategy switch before assembly returns', async () => {
    class SwitchOnSelect extends PassthroughStrategy {
      switch?: () => void;
      override select(...args: Parameters<PassthroughStrategy['select']>) {
        const entries = super.select(...args);
        if (this.switch) queueMicrotask(this.switch);
        return entries;
      }
    }
    const old = new SwitchOnSelect();
    await boot({ strategy: old });
    const next = Object.assign(new PassthroughStrategy(), {
      noteAnsweredRequest: (receipt: AnsweredRequestReceipt) => receipts.push(receipt),
    });
    let switched: Promise<void> | undefined;
    old.switch = () => { switched = cm().setStrategy(next); };
    send('selection switch');
    await until(() => of('inference:completed').length === 1, 'the turn');
    await switched;
    assert.equal(cm().getStrategy(), next);
    assert.equal(membrane.calls.length, 1);
    assert.equal(receipts.length, 0, 'neither old nor replacement is told');
  });

  it('withholds a receipt when the strategy is replaced in flight', async () => {
    await boot();
    let release!: () => void;
    membrane.scripts.push({ responses: [createMockResponse([text('late answer')])], held: new Promise<void>((r) => { release = r; }) });
    send('in-flight switch');
    await until(() => membrane.calls.length === 1, 'the request');
    const next = Object.assign(new PassthroughStrategy(), {
      noteAnsweredRequest: (receipt: AnsweredRequestReceipt) => receipts.push(receipt),
    });
    await cm().setStrategy(next);
    release();
    await until(() => of('inference:completed').length === 1, 'the turn');
    assert.equal(receipts.length, 0);
  });

  it('does not await an async observation hook and contains its rejection', async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, r) => { reject = r; });
    await boot({ hook: async () => { if (receipts.length === 1) await pending; } });
    send('async hook wake');
    await until(() => receipts.length === 1 && agent().state.status === 'idle', 'completion before hook settles');
    assert.equal(of('inference:completed').length, 1);
    send('next wake before rejection');
    await until(() => receipts.length === 2, 'next answer before the first hook settles');
    reject(new Error('async observation rejected'));
    await until(() => errors.some((args) => String(args[1]).includes('async observation rejected')), 'logged rejection');
    assert.equal(of('inference:failed').length, 0);
  });
});
