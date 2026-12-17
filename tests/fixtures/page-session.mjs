import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { pageRequests } from '../../scripts/page-request.mjs';
import { pageSession } from '../../src/page-channel.mjs';

// Run the real HTTP upgrade and TCP channel on a disposable loopback port.
// Both peers share this test process. Validate their disposable loopback
// connection here and leave Windows process ownership to production.
export async function exchange(t, pause, beforeWait = () => {}) {
  const service = createServer();
  const sockets = new Set();
  service.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const port = service.address().port;
  const verifyPeer = (socket, relay) => {
    assert.equal(socket.remoteAddress, '127.0.0.1');
    assert.equal(relay ? socket.localPort : socket.remotePort, port);
    assert.ok(relay ? socket.remotePort : socket.localPort);
  };
  const pages = pageRequests(service, { pause }, verifyPeer);
  const ref = { tag: 'fixture', pageId: 1 };
  pages.offer(ref);
  const args = { pageId: 1, requestKey: 'clock-fixture', publicDocument: true };
  const page = pageSession(ref, { arguments: args }, { expectedDeviceId: 'fixture' }, () => {}, verifyPeer);
  t.after(async () => {
    page.close();
    pages.reset();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => service.close(resolve));
  });
  beforeWait();
  const request = new AbortController();
  const result = pages.wait(args, request.signal);
  const open = () => page.perform({}, () => {});
  return { page, result, open, request };
}
