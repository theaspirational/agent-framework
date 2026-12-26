import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, eventually, crash } from './helpers/coalescing-fixture.js';
import { incoming, registerOpen, internals, find, dm, AMBIENT, MENTION } from './helpers/admission.js';
import { say } from './helpers/dendrite.js';

/** What arrives is stored and its wake queued, and no turn starts; `restart` ends the process there and opens the store again. */
async function restarted() {
  const f = await fixture();
  await registerOpen(f, 'discord:g:one', 'discord:g:two');
  const loop = f.framework as unknown as { processNextEvent(): Promise<void>; processInferenceRequests(): Promise<void>; queue: { isEmpty: boolean } };
  loop.processInferenceRequests = async () => {};
  return {
    f,
    stored: async () => { while (!loop.queue.isEmpty) await loop.processNextEvent(); assert.ok(internals(f).pendingRequests.length > 0, 'the wake is queued'); },
    restart: async () => { await crash(f); await f.create(); await registerOpen(f, 'discord:g:one', 'discord:g:two'); },
  };
}

describe('wakeForStoredMessage', () => {
  it('after a restart, a message whose wake was lost is answered in its own channel, once', async () => {
    const { f, stored, restart } = await restarted();
    try {
      await incoming(f, 'discord:g:one', 'm1', 'What about the harbor?', MENTION);
      await incoming(f, 'discord:g:two', 'm2', 'Somebody else chats.', AMBIENT);
      await stored();
      await restart();
      assert.equal(internals(f).pendingRequests.length, 0, 'premise: the wake went with its process');
      const id = (find(f, 'What about the harbor?') as unknown as { id: string }).id;
      assert.equal(f.framework.wakeForStoredMessage('agent', id), true);
      assert.equal(f.framework.wakeForStoredMessage('agent', id), false, 'a queued wake reads it already');
      const calls = f.membrane.calls.length;
      await f.framework.runUntilIdle();
      assert.equal(f.membrane.calls.length, calls + 1);
      await eventually(() => f.published.length === 1, 'the reply is published');
      assert.equal(f.published[0]!.channelId, 'discord:g:one');
      assert.match(f.lastRequest()!, /What about the harbor\?/);

      // It is answered: a second ask starts no turn.
      f.framework.wakeForStoredMessage('agent', id);
      f.membrane.pushResponse(say('[unexpected wake]'));
      await f.framework.runUntilIdle();
      assert.equal(f.membrane.calls.length, calls + 1);
    } finally { await f.close(); }
  });

  it('a direct message goes back to its own channel too', async () => {
    const { f, stored, restart } = await restarted();
    try {
      await dm(f, 'd1', 'A private question.');
      await stored();
      const [{ channelId }] = internals(f).pendingRequests as unknown as Array<{ channelId: string }>;
      await restart();
      assert.equal(f.framework.wakeForStoredMessage('agent', (find(f, 'A private question.') as unknown as { id: string }).id), true);
      assert.deepEqual(internals(f).pendingRequests.map((r) => (r as unknown as { channelId?: string }).channelId), [channelId]);
    } finally { await f.close(); }
  });

  it('queues nothing for a row that woke nobody, one that is not there, or an agent that is not', async () => {
    const { f } = await restarted();
    try {
      const cm = f.framework.getAgent('agent')!.getContextManager();
      const id = cm.addMessage('user', [{ type: 'text', text: 'A note of the host.' }]) as string;
      assert.equal(f.framework.wakeForStoredMessage('agent', id), false);
      const source = { kind: 'surface', surface: 'tui', acceptedAt: 1 };
      const quiet = cm.addMessage('user', [{ type: 'text', text: 'Woke nobody.' }], { triggered: false, inboundSource: source }) as string;
      assert.equal(f.framework.wakeForStoredMessage('agent', quiet), false);
      assert.equal(f.framework.wakeForStoredMessage('agent', '999999'), false);
      assert.equal(f.framework.wakeForStoredMessage('nobody', id), false);
      assert.equal(internals(f).pendingRequests.length, 0);
      const console_ = cm.addMessage('user', [{ type: 'text', text: 'Typed at the console.' }], { inboundSource: source }) as string;
      assert.equal(f.framework.wakeForStoredMessage('agent', console_), true);
      assert.deepEqual(internals(f).pendingRequests.map((r) => [r.reason, (r as unknown as { source: string; channelId?: string }).source,
        (r as unknown as { channelId?: string }).channelId]), [['stored-message', 'tui', undefined]]);
    } finally { await f.close(); }
  });
});
