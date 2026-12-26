import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Membrane, MockAdapter } from '@animalabs/membrane';
import { AgentFramework } from '../src/framework.js';

/** The tools of a framework with no MCPL server. */
async function toolsWith(config: { mcplServers?: []; channelTools?: boolean }): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'channel-tools-'));
  try {
    const framework = await AgentFramework.create({
      storePath: join(dir, 'store'), membrane: new Membrane(new MockAdapter()), modules: [],
      agents: [{ name: 'a', model: 'mock', systemPrompt: '' }], ...config,
    });
    try {
      return framework.getAllTools().map((tool) => tool.name);
    } finally {
      await framework.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('channelTools keeps the tools that come with channels where no server is configured', async () => {
  const names = ['channel_list', 'think', 'journal', 'skip_reply', 'drafts'];
  for (const mcplServers of [undefined, []] as const) {
    const without = await toolsWith({ mcplServers: mcplServers as [] | undefined });
    assert.deepEqual(names.filter((name) => without.includes(name)), []);
    const tools = await toolsWith({ mcplServers: mcplServers as [] | undefined, channelTools: true });
    assert.deepEqual(names.filter((name) => tools.includes(name)), names);
    assert.ok(tools.includes('toolsets--look'));
  }
});
