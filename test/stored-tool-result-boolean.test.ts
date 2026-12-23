/**
 * A tool result's stored `isError` is the boolean its live copy is sent with, whether the tool set the flag or
 * left it out. The live continuation and the request later recompiled from history, here also after a restart,
 * then carry the same tool_result bytes on Anthropic's wire. Rows stored before without the flag are not
 * rewritten. Offline: membrane's real request builders, with every reply scripted and nothing sent.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicAdapter, Membrane, NativeFormatter, OpenAIResponsesAPIAdapter, OpenAIResponsesFormatter } from '@animalabs/membrane';
import type { ContentBlock } from '@animalabs/membrane';
import { AgentFramework } from '../src/index.js';
import type { EventResponse, Module, ProcessEvent, ToolDefinition, ToolResult } from '../src/index.js';

const CALL = 'call_fetch';
const usage = { inputTokens: 10, outputTokens: 2 };
type Item = Record<string, unknown>;

/** Keeps each request body the real builder makes, and answers from a script: one tool call, then text. */
class WireAnthropic extends AnthropicAdapter {
  readonly sent: string[] = [];
  constructor(private callFirst = true) { super({ apiKey: 'test', cacheKeepalive: { enabled: false } } as never); }
  override async stream(...[request, callbacks]: Parameters<AnthropicAdapter['stream']>): ReturnType<AnthropicAdapter['stream']> {
    const wire = (this as unknown as { buildRequest(r: unknown): unknown }).buildRequest(request);
    this.sent.push(JSON.stringify(wire));
    const calls = this.callFirst && this.sent.length === 1;
    if (!calls) callbacks.onChunk('done');
    const content = calls ? [{ type: 'tool_use', id: CALL, name: 'canned--fetch', input: {} }] : [{ type: 'text', text: 'done' }];
    return { content, stopReason: calls ? 'tool_use' : 'end_turn', usage, model: request.model, rawRequest: wire, raw: {} } as never;
  }
}

/** The same script behind the real Responses adapter, with only its HTTP call replaced. */
class WireResponses extends OpenAIResponsesAPIAdapter {
  readonly sent: string[] = [];
  constructor() {
    super({ apiKey: 'test' });
    (this as unknown as { fetchResponse(body: unknown): Promise<Response> }).fetchResponse = async (body) => {
      const n = this.sent.push(JSON.stringify(body));
      const output = n === 1
        ? [{ type: 'function_call', id: 'fc_1', call_id: CALL, name: 'canned--fetch', arguments: '{}', status: 'completed' }]
        : [{ type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done' }] }];
      const response = { id: `resp_${n}`, status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1 } };
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`, {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    };
  }
}

class Canned implements Module {
  readonly name = 'canned';
  constructor(private result: ToolResult) {}
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  getTools(): ToolDefinition[] {
    return [{ name: 'fetch', description: 'Returns the canned payload.', inputSchema: { type: 'object', properties: {} } }];
  }
  async handleToolCall(): Promise<ToolResult> { return this.result; }
  async onProcess(event: ProcessEvent): Promise<EventResponse> {
    if (event.type !== 'external-message') return {};
    return { addMessages: [{ participant: 'User', content: [{ type: 'text', text: String(event.content) }] }], requestInference: true };
  }
}

const open = (dir: string, membrane: Membrane, result: ToolResult) => AgentFramework.create({
  storePath: join(dir, 'store'),
  membrane,
  agents: [{ name: 'prime', model: 'test-model', systemPrompt: 'You are prime.', allowedTools: 'all' }],
  modules: [new Canned(result)],
  syncIntervalMs: 0,
});

async function say(framework: AgentFramework, content: string): Promise<void> {
  framework.pushEvent({ type: 'external-message', source: 'test', content, metadata: {} } as unknown as ProcessEvent);
  await framework.runUntilIdle();
}

function storedResult(framework: AgentFramework): Extract<ContentBlock, { type: 'tool_result' }> {
  const found = framework.getAgent('prime')!.getContextManager().getAllMessages()
    .flatMap((m) => m.content as ContentBlock[]).filter((b) => b.type === 'tool_result');
  assert.equal(found.length, 1, 'one stored result');
  return found[0] as never;
}

/** The request's one tool_result as it stands on the wire, but for the cache marker, which moves with the tail. */
function anthropicResult(body: string | undefined): string {
  assert.ok(body, 'a request was built');
  const found = (JSON.parse(body) as { messages: Array<{ content: Item[] | string }> }).messages
    .flatMap((m) => (typeof m.content === 'string' ? [] : m.content)).filter((b) => b.type === 'tool_result');
  assert.equal(found.length, 1, 'one tool_result on the wire');
  const { cache_control: _moves, ...block } = found[0]!;
  return JSON.stringify(block);
}

function responsesResult(body: string | undefined): string {
  assert.ok(body, 'a request was built');
  const found = (JSON.parse(body) as { input: Item[] }).input.filter((i) => i.type === 'function_call_output');
  assert.equal(found.length, 1, 'one function_call_output on the wire');
  return JSON.stringify(found[0]);
}

const CASES: Array<{ name: string; result: ToolResult; isError: boolean }> = [
  { name: 'omitted', result: { success: true, data: 'payload' }, isError: false },
  { name: 'false', result: { success: true, data: 'payload', isError: false }, isError: false },
  { name: 'true', result: { success: false, error: 'it broke', isError: true }, isError: true },
];

async function inTemp(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'stored-result-boolean-'));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe("a stored tool result's isError is the live copy's boolean", () => {
  for (const c of CASES) {
    it(`Anthropic, isError ${c.name}: live and recompiled tool_result match exactly`, () => inTemp(async (dir) => {
      const adapter = new WireAnthropic();
      const framework = await open(dir, new Membrane(adapter, { formatter: new NativeFormatter() }), c.result);
      try {
        await say(framework, 'fetch it');
        await say(framework, 'again');
        assert.equal(adapter.sent.length, 3);
        const live = anthropicResult(adapter.sent[1]);
        assert.equal((JSON.parse(live) as Item).is_error, c.isError);
        assert.equal(anthropicResult(adapter.sent[2]), live, 'recompiled in the same process');
        assert.strictEqual(storedResult(framework).isError, c.isError);
      } finally {
        await framework.stop();
      }
      const later = new WireAnthropic(false);
      const reopened = await open(dir, new Membrane(later, { formatter: new NativeFormatter() }), c.result);
      try {
        await say(reopened, 'after a restart');
        assert.equal(anthropicResult(later.sent[0]), anthropicResult(adapter.sent[1]), 'recompiled after a restart');
      } finally {
        await reopened.stop();
      }
    }));

    it(`OpenAI Responses, isError ${c.name}: the output item is the same live and recompiled`, () => inTemp(async (dir) => {
      const adapter = new WireResponses();
      const framework = await open(dir, new Membrane(adapter, { formatter: new OpenAIResponsesFormatter() }), c.result);
      try {
        await say(framework, 'fetch it');
        await say(framework, 'again');
        assert.equal(adapter.sent.length, 3);
        const live = responsesResult(adapter.sent[1]);
        assert.equal(responsesResult(adapter.sent[2]), live);
        const item = JSON.parse(live) as Item;
        assert.deepEqual(Object.keys(item).sort(), ['call_id', 'output', 'type'], 'no error flag on this wire');
        if (c.isError) assert.match(String(item.output), /it broke/);
        else assert.equal(item.output, 'payload');
      } finally {
        await framework.stop();
      }
    }));
  }

  it('a row stored before without the flag stays without it', () => inTemp(async (dir) => {
    const adapter = new WireAnthropic(false);
    const framework = await open(dir, new Membrane(adapter, { formatter: new NativeFormatter() }), CASES[0]!.result);
    try {
      const context = framework.getAgent('prime')!.getContextManager();
      context.addMessage('User', [{ type: 'text', text: 'fetch it' }]);
      context.addMessage('prime', [{ type: 'tool_use', id: CALL, name: 'canned--fetch', input: {} }]);
      context.addMessage('User', [{ type: 'tool_result', toolUseId: CALL, toolName: 'canned--fetch', content: 'payload' }] as never);
      await say(framework, 'again');
      assert.ok(!('is_error' in (JSON.parse(anthropicResult(adapter.sent[0])) as Item)), 'sent as it always was');
      assert.strictEqual(storedResult(framework).isError, undefined, 'not rewritten');
    } finally {
      await framework.stop();
    }
  }));
});
