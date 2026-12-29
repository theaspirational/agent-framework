/**
 * McplServerConnection.answerRequests: whoever opened a connection itself answers requests by the server's own
 * methods, named beforehand. Every other unknown method keeps the answer -32601, and none of the host's can be taken over.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { McplServerConnection } from '../src/mcpl/server-connection.js';
import { McplTransport } from '../src/mcpl/transport.js';

class ResponseTransport extends McplTransport {
  constructor() { super(); }
  readonly kind = 'stdio' as const;
  readonly lines: string[] = [];
  writeLine(line: string): void { this.lines.push(line); }
  async close(): Promise<void> {}
}

type Responder = { respond(result: unknown): void; respondError(code: number, message: string): void };

function wire(t: { mock: { method: (o: object, m: string, f: (...a: unknown[]) => void) => unknown } }) {
  const transport = new ResponseTransport();
  const connection = new (McplServerConnection as any)('srv', null, transport) as McplServerConnection;
  t.mock.method(console, 'error', () => {});
  const send = (msg: object) => transport.emit('line', JSON.stringify({ jsonrpc: '2.0', ...msg }));
  const replies = () => transport.lines.map((line) => JSON.parse(line) as { id: unknown; result?: unknown; error?: { code: number } });
  return { connection, send, replies };
}

test('a named method reaches the listener with its params, and its answer goes back under the request\'s id', (t) => {
  const { connection, send, replies } = wire(t);
  const seen: unknown[] = [];
  connection.answerRequests(['store/ready', 'store/record']);
  connection.on('server-request', (request: { method: string; params: unknown }, responder: Responder) => {
    seen.push(request);
    if (request.method === 'store/ready') responder.respond({ attempt: 'a' });
    else responder.respondError(-32000, 'refused');
  });
  connection.ready();
  send({ id: 1, method: 'store/ready', params: { plan: 7 } });
  send({ id: 'x', method: 'store/record' });
  assert.deepEqual(seen, [{ method: 'store/ready', params: { plan: 7 } }, { method: 'store/record', params: undefined }]);
  assert.deepEqual(replies(), [
    { jsonrpc: '2.0', id: 1, result: { attempt: 'a' } }, { jsonrpc: '2.0', id: 'x', error: { code: -32000, message: 'refused' } }]);
});

test('a method not named, one named with nobody listening and one named earlier only are answered -32601', (t) => {
  const { connection, send, replies } = wire(t);
  connection.ready();
  send({ id: 1, method: 'store/ready' });
  connection.answerRequests(['store/ready']);
  send({ id: 2, method: 'store/ready' });
  connection.on('server-request', (_request: unknown, responder: Responder) => responder.respond({}));
  send({ id: 3, method: 'store/other' });
  send({ id: 4, method: 'store/ready' });
  connection.answerRequests([]);
  send({ id: 5, method: 'store/ready' });
  assert.deepEqual(replies().map(({ id, error }) => [id, error?.code]), [[1, -32601], [2, -32601], [3, -32601], [4, undefined], [5, -32601]]);
});

test('a method of the host\'s cannot be taken over by its name, and a notification is no request', (t) => {
  const { connection, send, replies } = wire(t);
  let asked = 0;
  connection.answerRequests(['host/command', 'ping', 'store/ready']);
  connection.on('server-request', (_request: unknown, responder: Responder) => { asked++; responder.respond({}); });
  connection.on('host-command', () => assert.fail('a server without the authority reached host/command'));
  connection.ready();
  send({ id: 1, method: 'host/command', params: { command: 'undo' } });
  send({ id: 2, method: 'ping' });
  send({ method: 'store/ready' });
  assert.equal(asked, 0);
  assert.deepEqual(replies().map(({ id, error }) => [id, error?.code !== undefined]), [[1, true], [2, false]]);
});

test('a request held before ready() goes with the transport that carried it', (t) => {
  const { connection, send, replies } = wire(t);
  let asked = 0;
  connection.answerRequests(['store/ready']);
  connection.on('server-request', (_request: unknown, responder: Responder) => { asked++; responder.respond({}); });
  send({ id: 1, method: 'store/ready' });
  (connection as any).resetPolicyForTransportBoundary();
  connection.ready();
  assert.deepEqual([asked, replies()], [0, []]);
});
