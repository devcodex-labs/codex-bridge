import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { pageRequests } from '../../scripts/page-request.mjs';
import { pageSession } from '../../src/page-channel.mjs';

// Run the real HTTP upgrade and TCP channel on a disposable loopback port.
// Substitute Windows process ownership evidence in this fixture only.
export async function exchange(t, pause, beforeWait = () => {}) {
  const service = createServer();
  const sockets = new Set();
  service.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  let verifyPeer;
  if (process.platform === 'win32') {
    const { execFile } = childProcess;
    const mock = t.mock.method(childProcess, 'execFile', (...args) =>
      args[1].at(-1)?.includes('Get-NetTCPConnection -LocalAddress 127.0.0.1')
        ? args.at(-1)(null) : execFile(...args));
    syncBuiltinESMExports();
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  } else {
    verifyPeer = socket => {
      assert.equal(socket.remoteAddress, '127.0.0.1');
      assert.ok(socket.localPort && socket.remotePort);
    };
  }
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
