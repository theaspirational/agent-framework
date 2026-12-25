import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentFramework } from '../src/index.js';
import type { EventResponse, Module, ProcessEvent, ToolResult } from '../src/index.js';
import { createMockResponse, MockMembrane } from './helpers/mock-membrane.js';

/** Turns console input, and a timer's line, into a message and a wake, as connectome-host's TuiModule does. */
class ConsoleModule implements Module {
  readonly name = 'console';
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  getTools() { return []; }
  async handleToolCall(): Promise<ToolResult> { return { success: false, error: 'none' }; }
  async onProcess(event: ProcessEvent): Promise<EventResponse> {
    if (event.type !== 'external-message' && event.type !== 'timer-fired') return {};
    const text = event.type === 'external-message' ? String((event as { content: unknown }).content) : 'a timer went off';
    return { addMessages: [{ participant: 'user', content: [{ type: 'text', text }] }], requestInference: true };
  }
}

describe('FrameworkConfig.speechSurfaces', () => {
  const dirs: string[] = [];
  const open: AgentFramework[] = [];
  after(async () => {
    for (const fw of open) await fw.stop();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  async function host(speechSurfaces?: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'speech-surfaces-'));
    dirs.push(dir);
    const membrane = new MockMembrane();
    const fw = await AgentFramework.create({
      storePath: join(dir, 'test.chronicle'), membrane: membrane.asMembrane(),
      agents: [{ name: 'resident', model: 'test-model', systemPrompt: 'Resident.' }],
      modules: [new ConsoleModule()],
      ...(speechSurfaces ? { speechSurfaces } : {}),
    });
    open.push(fw);
    await (fw as unknown as { initializeMcpl(servers: []): Promise<void> }).initializeMcpl([]);
    const failed: string[] = [];
    fw.onTrace((event) => { if (event.type === 'mcpl:speech-route-failed') failed.push(event.reason); });
    const turn = async (event: ProcessEvent, reply: string) => {
      membrane.pushResponse(createMockResponse([{ type: 'text', text: reply }]));
      fw.pushEvent(event);
      await fw.runUntilIdle();
    };
    const texts = () => fw.getAgent('resident')!.getContextManager().getAllMessages().map((m) => JSON.stringify(m.content));
    return { turn, failed, notices: () => texts().filter((t) => t.includes('[send-undeliverable]')).length, texts };
  }
  const from = (source: string, content: string) => ({ type: 'external-message', source, content, metadata: {} }) as unknown as ProcessEvent;
  const timer = { type: 'timer-fired', timerId: 't1', reason: 'test' } as unknown as ProcessEvent;

  it('leaves no notice for a reply its console showed, and still logs that no channel took it', async () => {
    const h = await host(['tui']);
    await h.turn(from('tui', 'hello'), 'Hi there.');
    await h.turn(from('tui', 'who are you'), 'Your agent.');
    assert.ok(h.texts().some((t) => t.includes('Your agent.')), 'the replies are kept');
    assert.equal(h.notices(), 0);
    assert.equal(h.failed.length, 2, 'operators still see it');
  });

  it('keeps the notice where nothing says the surface shows speech', async () => {
    const h = await host();
    await h.turn(from('tui', 'hello'), 'Hi there.');
    assert.equal(h.notices(), 1);
  });

  it('keeps the notice for another surface, and for a timer after the console spoke', async () => {
    const h = await host(['tui']);
    await h.turn(from('headless', 'hello'), 'Hi there.');
    assert.equal(h.notices(), 1);
    await h.turn(from('tui', 'hello'), 'Hi again.');
    assert.equal(h.notices(), 1);
    await h.turn(timer, 'The timer rang.');
    assert.equal(h.notices(), 2);
  });
});
