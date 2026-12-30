import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OverBudgetError } from '@animalabs/context-manager';
import { Agent } from '../src/agent.js';

/** An agent whose strategy refuses `refusals` compiles while it compacts. */
function agentOver(refusals: number, waits: boolean | undefined) {
  let compiles = 0, finished = 0;
  const strategy = {
    compileWaitsForCompaction: waits,
    checkReadiness: () => ({ ready: false, pendingWork: Promise.resolve().then(() => { finished++; }) }),
  };
  const manager = {
    getStrategy: () => strategy,
    listPins: () => [],
    compile: async () => {
      if (++compiles <= refusals) {
        throw new OverBudgetError({ budget: 1, actual: 2, stage: 'test', clearedBy: ['compression'],
          diagnostics: { headTokens: 0, tailTokens: 0, middleTokens: 0, middleChunkCount: 0, deepestLevel: 0 } });
      }
      return { messages: [], systemInjections: [] };
    },
  };
  const agent = new Agent({ name: 'helper', model: 'm', systemPrompt: '' }, manager as never, {} as never);
  return { agent, counts: () => [compiles, finished] };
}

test('a compile refused while the strategy compacts waits for it and is made again, where the strategy says so', async () => {
  const { agent, counts } = agentOver(2, true);
  await agent.compileWithInjections({ maxTokens: 10, reserveForResponse: 1 });
  assert.deepEqual(counts(), [3, 2]);
});

test('it is refused as before for any other strategy, and after three waits', async () => {
  for (const [refusals, waits, expected] of [[1, undefined, [1, 0]], [9, true, [4, 3]]] as const) {
    const { agent, counts } = agentOver(refusals, waits);
    await assert.rejects(agent.compileWithInjections({ maxTokens: 10, reserveForResponse: 1 }), { name: 'OverBudgetError' });
    assert.deepEqual(counts(), expected);
  }
});

test('a stream goes through a compile at the size its strategy names, and at the window of the model at the latest', () => {
  const at = (asked: number | undefined, physicalWindowTokens?: number) =>
    new Agent({ name: 'helper', model: 'm', systemPrompt: '', ...(physicalWindowTokens !== undefined ? { physicalWindowTokens } : {}) },
      { getStrategy: () => ({ streamWindowTokens: asked }) } as never, {} as never).streamWindowTokens;
  assert.deepEqual([at(undefined), at(undefined, 200), at(100), at(100, 200), at(300, 200)], [undefined, 200, 100, 100, 200]);
});
