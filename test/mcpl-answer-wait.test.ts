/**
 * A server tool that takes a timeout of its own says in its description how
 * long this host waits for the answer, from the server's requestTimeoutMs, so
 * the resident knows it before the call. A tool that takes none says nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentFramework } from '../src/index.js';
import { describeAnswerWait } from '../src/mcpl/answer-wait.js';
import { MockMembrane } from './helpers/mock-membrane.js';

const TOOLS = [
  { name: 'run', description: 'Run a command.', inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number', description: 'Command timeout in ms (default: 30000).' } } } },
  { name: 'list', description: 'List sessions.', inputSchema: { type: 'object', properties: {} } },
];

const SERVER = `
let buf = '';
process.stdin.on('data', (c) => {
  buf += c.toString('utf8');
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
    if (m.method === 'initialize') reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} } });
    else if (m.method === 'tools/list') reply({ tools: ${JSON.stringify(TOOLS)} });
  }
});
`;

test('a tool with a timeout of its own names the wait its server is configured with', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'answer-wait-'));
  const server = (id: string, requestTimeoutMs?: number) =>
    ({ id, toolPrefix: id, command: process.execPath, args: ['-e', SERVER], ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }) });
  const framework = await AgentFramework.create({
    storePath: join(dir, 'store'), membrane: new MockMembrane().asMembrane(),
    agents: [{ name: 'agent', model: 'test-model', systemPrompt: 'test' }], modules: [],
    mcplServers: [server('plain'), server('long', 120_000), server('open', 0)],
  });
  try {
    const tools = new Map(framework.getAllTools().map((tool) => [tool.name, tool]));
    const run = (id: string) => tools.get(`${id}--run`)!.description;
    const goesOn = "The end of that wait doesn't stop what the call started.";
    assert.equal(run('plain'), `Run a command.\nThis host waits at most 60 seconds for this tool's answer, even if \`timeout\` is longer. ${goesOn}`);
    assert.equal(run('long'), `Run a command.\nThis host waits at most 120 seconds for this tool's answer, even if \`timeout\` is longer. ${goesOn}`);
    assert.equal(run('open'), "Run a command.\nThis host sets no limit on its own wait for this tool's answer.");
    // The command's own timeout stays the server's to describe.
    assert.deepEqual(tools.get('plain--run')!.inputSchema, TOOLS[0]!.inputSchema);
    for (const id of ['plain', 'long', 'open']) assert.equal(tools.get(`${id}--list`)!.description, 'List sessions.');
  } finally {
    await framework.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a server that is asked to cancel at the deadline is described as such, and an odd schema adds nothing', () => {
  const inputSchema = { type: 'object', properties: { timeout_ms: { type: 'number' } } };
  assert.equal(describeAnswerWait({ inputSchema }, { requestTimeoutMs: 1000, cancels: true }),
    "This host waits at most 1 second for this tool's answer, even if `timeout_ms` is longer. " +
    'It then asks the server to cancel, but what the call started may go on.');
  for (const odd of [undefined, null, {}, { properties: null }, { properties: 'timeout' }]) {
    assert.equal(describeAnswerWait({ description: 'x', inputSchema: odd }), 'x');
  }
});
