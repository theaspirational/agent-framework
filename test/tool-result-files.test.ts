import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { EventResponse, Module, ProcessEvent, ToolCall, ToolDefinition, ToolResult } from '../src/index.js';
import { AgentFramework, PassthroughStrategy } from '../src/index.js';
import { WorkspaceModule } from '../src/modules/workspace/index.js';
import { TOOL_RESULT_NOTICE_ROOM } from '../src/tool-image-ledger.js';
import { ToolResultFiles } from '../src/tool-result-files.js';
import { createMockResponse, MockMembrane } from './helpers/mock-membrane.js';

let root: string;
let framework: AgentFramework | null = null;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "tool result's files-")); });
afterEach(async () => { await framework?.stop(); framework = null; rmSync(root, { recursive: true, force: true }); });

const lines = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `${tag} ${i} ${'ї'.repeat(40)}`).join('\n');
const sh = (command: string): Buffer => execFileSync('/bin/sh', ['-c', command]);
const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);
const own = (directory: string): string[] => readdirSync(directory).filter((name) => name.endsWith('.txt')).sort();

class Bounded extends PassthroughStrategy { constructor(readonly maxMessageTokens: number) { super(); } }

/** One round that calls the tool once for each result; the stored copies, and the live ones. */
async function round(results: ToolResult[], opts: { directory?: string; workspace?: boolean; maxMessageTokens?: number } = {}) {
  const canned: Module = {
    name: 'canned', async start() {}, async stop() {},
    getTools: (): ToolDefinition[] => [{ name: 'fetch', description: 'Canned.', inputSchema: { type: 'object', properties: {} } }],
    handleToolCall: async (call: ToolCall): Promise<ToolResult> => results[(call.input as { n: number }).n]!,
    onProcess: async (event: ProcessEvent): Promise<EventResponse> => event.type === 'external-message'
      ? { addMessages: [{ participant: 'User', content: (event as { content: unknown }).content as never }], requestInference: true } : {},
  };
  const membrane = new MockMembrane();
  membrane.pushResponse(createMockResponse(results.map((_, n) => ({ type: 'tool_use' as const, id: `call:${n}/x`, name: 'canned--fetch', input: { n } })), 'tool_use'));
  membrane.pushResponse(createMockResponse([{ type: 'text', text: 'Handled.' }]));
  const modules: Module[] = [canned];
  let workspace: WorkspaceModule | null = null;
  if (opts.workspace) {
    mkdirSync(join(root, 'mount'));
    workspace = new WorkspaceModule({ mounts: [{ name: 'files', path: join(root, 'mount'), mode: 'read-write', watch: 'never' }] });
    modules.push(workspace as unknown as Module);
  }
  framework = await AgentFramework.create({
    storePath: join(root, 'store'), membrane: membrane.asMembrane(), modules, syncIntervalMs: 0,
    agents: [{ name: 'prime', model: 'test-model', systemPrompt: 'You are prime.', allowedTools: 'all',
      ...(opts.maxMessageTokens ? { strategy: new Bounded(opts.maxMessageTokens) as never } : {}) }],
    ...(opts.directory ? { toolResultFiles: { directory: opts.directory } } : {}),
  });
  workspace?.initStore(framework.getStore());
  framework.start();
  framework.pushEvent({ type: 'external-message', source: 'test', content: [{ type: 'text', text: 'fetch' }], metadata: {}, triggerInference: true } as unknown as ProcessEvent);
  const all = () => (framework!.getAgent('prime')!.getContextManager().queryMessages({}).messages as unknown as Array<{ content: Array<{ type: string; text?: string; content?: string; isError?: boolean }> }>)
    .flatMap((message) => message.content);
  for (let i = 0; !all().some((block) => block.text === 'Handled.'); i++) {
    assert.ok(i < 200, 'the turn ends');
    await new Promise((done) => setTimeout(done, 50));
  }
  const stored = all().filter((block) => block.type === 'tool_result');
  const live = membrane.lastStream!.receivedToolResults[0] as Array<{ content: unknown }>;
  assert.deepEqual(live.map((each) => each.content), stored.map((each) => each.content), 'the live copies are the stored ones');
  return stored.map((each) => ({ text: each.content!, isError: each.isError === true }));
}

/** What the command in the notice gives, part after part, as an agent would follow it. */
function readBack(stored: string): { path: string; part: number; read: Buffer } {
  const command = /tail -c \+(\d+) ('.*?\.txt') \| head -c (\d+)/.exec(stored);
  assert.ok(command, `the notice gives a command: ${stored.slice(0, 80)}…${/\[truncated[^\n]*/.exec(stored)?.[0]}`);
  const part = Number(command[3]);
  const until = Number(/until it passes (\d+)\./.exec(stored)?.[1] ?? Number(command[1]) - 1 + part);
  const parts: Buffer[] = [];
  for (let at = Number(command[1]); at <= until; at += part) parts.push(sh(`tail -c +${at} ${command[2]} | head -c ${part}`));
  return { path: sh(`printf %s ${command[2]}`).toString(), part, read: Buffer.concat(parts) };
}
const elided = (stored: string): [number, number] => {
  const found = /chars (\d+) to (\d+) of \d+ elided here/.exec(stored)!;
  return [Number(found[1]), Number(found[2])];
};

describe('tool results as plain files (FrameworkConfig.toolResultFiles)', () => {
  it('keeps the whole result in a private file outside Git, and the notice\'s command reads the elided part', async () => {
    sh(`git init -q '${root.replaceAll("'", `'\\''`)}'`);
    const directory = join(root, 'tool-results'), body = lines(2000, 'рядок');
    const [result] = await round([{ success: true, data: body }], { directory });
    const { path, part, read } = readBack(result!.text);
    assert.ok(path.startsWith(directory + sep), path);
    assert.equal(readFileSync(path, 'utf8'), body);
    const [from, to] = elided(result!.text);
    assert.ok(read.toString('utf8').startsWith(body.slice(from, to)), 'the parts join to the elided text');
    assert.ok(part <= 16_000 && part < Buffer.byteLength(body.slice(from, to)), 'a part comes back under the inline cap');
    assert.equal(mode(directory), '700');
    assert.equal(mode(path), '600');
    assert.doesNotMatch(result!.text, /workspace|not retained/);
    const notice = /\n\n\[truncated[^\n]*\]\n/.exec(result!.text)![0];
    assert.ok(notice.length + 400 - path.length <= TOOL_RESULT_NOTICE_ROOM, `a path of 400 characters leaves the notice its room: ${notice.length}`);
    assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain', '--ignored=no', '--', directory]).toString(), '');
  });

  it('an error, and each result of a round cut by its share, the same way', async () => {
    const directory = join(root, 'tool-results');
    const bodies = ['ONE', 'TWO', 'THREE', 'FOUR'].map((tag) => lines(1000, tag));
    const results = await round(bodies.map((body, i) => i === 1 ? { success: false, isError: true, error: body } : { success: true, data: body }),
      { directory, maxMessageTokens: 10_000 });
    assert.deepEqual(results.map((each) => each.isError), [false, true, false, false]);
    assert.ok(results.reduce((sum, each) => sum + each.text.length, 0) <= 40_000, 'together within the bound');
    results.forEach(({ text }, i) => {
      const { path, read } = readBack(text), [from, to] = elided(text);
      assert.equal(readFileSync(path, 'utf8'), bodies[i]);
      assert.ok(read.toString('utf8').startsWith(bodies[i]!.slice(from, to)));
    });
    assert.equal(own(directory).length, 4, 'one file each, though each was cut twice');
  });

  it('a write that fails is said, and the turn goes on', async () => {
    writeFileSync(join(root, 'tool-results'), 'a file where the folder should be');
    const [result] = await round([{ success: true, data: lines(2000, 'x') }], { directory: join(root, 'tool-results') });
    assert.match(result!.text, /; spill to file \/.*\.txt FAILED \(.+\); the middle was not retained\]/);
    assert.doesNotMatch(result!.text, /tail -c/);
  });

  it('a workspace mount still comes first, and without either nothing is promised', async () => {
    const directory = join(root, 'tool-results');
    const [result] = await round([{ success: true, data: lines(2000, 'x') }], { directory, workspace: true });
    assert.match(result!.text, /full content: workspace file files\/tool-results\//);
    assert.equal(existsSync(directory), false);
    await framework!.stop(); framework = null; rmSync(join(root, 'store'), { recursive: true });
    const [bare] = await round([{ success: true, data: lines(2000, 'x') }]);
    assert.match(bare!.text, /no writable workspace mount without an include, the middle was not retained\]/);
  });

  it('names stay in the folder and never replace another text; the same text is one file', async () => {
    const files = new ToolResultFiles({ directory: root });
    const paths = [await files.write('../../a/b', 'one'), await files.write('../../a:b', 'two'), await files.write('.'.repeat(300), 'three')];
    assert.equal(await files.write('../../a/b', 'one'), paths[0]);
    assert.deepEqual(own(root).map((name) => join(root, name)), [...paths].sort());
    assert.deepEqual(paths.map((path) => readFileSync(path, 'utf8')), ['one', 'two', 'three']);
    assert.throws(() => new ToolResultFiles({ directory: 'relative' }), /absolute path/);
  });

  it('past the total the oldest go, after a restart too; the newest and what others put there stay', async () => {
    const half = 'x'.repeat(600 * 1024), options = { directory: root, maxTotalBytes: 1024 * 1024 };
    chmodSync(root, 0o755);
    writeFileSync(join(root, 'mine.txt'), half.repeat(3));
    const first = new ToolResultFiles(options);
    const a = await first.write('a', half);
    utimesSync(a, 1, 1);
    const second = new ToolResultFiles(options);
    const b = await second.write('b', half + 'b');
    assert.deepEqual(own(root).map((name) => join(root, name)), [b, join(root, 'mine.txt')].sort());
    assert.equal(mode(root), '700', 'a folder that was open is closed');
    // What a host that was killed left half written, and a .gitignore cut before its line.
    writeFileSync(join(root, 'k-0123456789ab.txt.partial'), half);
    utimesSync(join(root, 'k-0123456789ab.txt.partial'), 1, 1);
    // Of another host that is writing now.
    writeFileSync(join(root, 'l-0123456789ab.txt.partial'), half);
    writeFileSync(join(root, '.gitignore'), '');
    await new ToolResultFiles(options).write('b', half + 'b');
    assert.deepEqual(['k', 'l'].map((name) => existsSync(join(root, `${name}-0123456789ab.txt.partial`))), [false, true]);
    assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), '*\n');
    // One over the total alone is kept until the next.
    const c = await second.write('c', half.repeat(2));
    assert.deepEqual(own(root).map((name) => join(root, name)), [c, join(root, 'mine.txt')].sort());
    // Writes at once are counted one after another.
    const many = await Promise.all(Array.from({ length: 8 }, (_, i) => second.write(`m${i}`, `${i}` + 'y'.repeat(300 * 1024))));
    const left = own(root).filter((name) => name !== 'mine.txt');
    assert.equal(left.length, 3);
    assert.ok(left.includes(many.at(-1)!.split(sep).at(-1)!));
  });
});
