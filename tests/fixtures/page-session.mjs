import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { duplexPair } from 'node:stream';
import { pageRequests } from '../../scripts/page-request.mjs';
import { pageSession } from '../../src/page-channel.mjs';

// Substitute only local transport and Windows peer attestation. Use the actual
// reservation, session, deadline, ticket and receipt handlers on both ends.
export function exchange(t, pause, beforeWait = () => {}) {
  const service = Object.assign(new EventEmitter(), { address: () => ({ port: 5555 }) });
  const [client, relay] = duplexPair();
  for (const socket of [client, relay]) Object.assign(socket, {
    localPort: 5555, remotePort: 5556, remoteAddress: '127.0.0.1', setTimeout() {}
  });
  // Deliver the upgrade before handing the mock transport to the real handlers.
  const mock = t.mock.method(http, 'request', ({ path, headers }) => {
    const req = new EventEmitter();
    req.end = () => {
      client.once('data', () => req.emit('upgrade', { headers: { upgrade: headers.Upgrade } }, client, Buffer.alloc(0)));
      service.emit('upgrade', { method: 'GET', url: path, headers: { upgrade: headers.Upgrade } }, relay, Buffer.alloc(0));
    };
    return req;
  });
  const { execFile } = childProcess;
  childProcess.execFile = (...args) => args[1].at(-1)?.includes('Get-NetTCPConnection -LocalAddress 127.0.0.1')
    ? args.at(-1)(null) : execFile(...args);
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = execFile;
    mock.mock.restore();
    syncBuiltinESMExports();
    client.destroy();
    relay.destroy();
  });
  const pages = pageRequests(service, { pause });
  const ref = { tag: 'fixture', pageId: 1 };
  pages.offer(ref);
  const args = { pageId: 1, requestKey: 'clock-fixture', publicDocument: true };
  const page = pageSession(ref, { arguments: args }, { expectedDeviceId: 'fixture' }, () => {});
  t.after(() => { page.close(); pages.reset(); });
  beforeWait();
  const request = new AbortController();
  const result = pages.wait(args, request.signal);
  const open = () => page.perform({}, () => {});
  return { page, result, open, request };
}
