import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { duplexPair } from 'node:stream';
import { pageRequests } from '../scripts/page-request.mjs';
import { pageSession } from '../src/page-channel.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseCommand } from '../scripts/cli.mjs';
import { packageFiles, readDeployment } from '../src/deployment.mjs';
import { buildMcp } from '../src/mcp.mjs';

test('ordinary start packages the scoped page card without a trial switch', async () => {
  assert.ok(parseCommand(['start']));
  for (const args of [['start'], ['restart'], ['start', '--foreground']]) {
    assert.throws(() => parseCommand([...args, '--visual-trial']));
  }
  assert.ok(!packageFiles.some(name => /trial|visual|^tests\//.test(name)));
  for (const file of ['src/page.html', 'src/page-channel.mjs', 'scripts/page-request.mjs', 'scripts/page-disclosure.mjs']) {
    assert.ok(packageFiles.includes(file));
  }
  const { build } = await readDeployment();
  console.log('source candidate', build.state, build.sha256);
});

test('normal Windows SDK offers scoped handoff but no trial tools or unbound actions', async t => {
  const { approvalHtml, progressHtml, admissionsHtml, pageHtml } = await readDeployment();
  const bridge = { browserApprovals: true, protocol: { supportsUserInput: true }, userInputCard() {},
    pageCard() { throw new Error('No native request'); } };
  const server = buildMcp(bridge, undefined, approvalHtml, progressHtml, () => {}, { deviceId: 'b'.repeat(64) },
    admissionsHtml, { discover() {}, read() {}, save() {} }, pageHtml);
  const client = new Client({ name: 'local-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  const { tools } = await client.listTools(), { resources } = await client.listResources();
  assert.deepEqual([tools.length, tools.filter(v => v._meta?.ui?.visibility?.join() === 'app').length, resources.length], [22,6,5]);
  const card = tools.find(v => v.name === 'codex_page_card');
  assert.equal(card._meta.ui.resourceUri, 'ui://codex-bridge/page.html');
  assert.equal((await client.readResource({ uri: card._meta.ui.resourceUri })).contents[0].text, pageHtml);
  const action = tools.find(v => v.name === 'codex_page_action');
  assert.deepEqual(action._meta.ui.visibility, ['app']);
  for (const tool of [card, action]) {
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.idempotentHint, false);
    assert.ok((await client.callTool({ name: tool.name, arguments: {} })).isError);
  }
  assert.ok(!tools.some(tool => tool.name.includes('visual')));
  assert.ok(!resources.some(resource => resource.uri.includes('visual')));
  for (const name of ['codex_visual_trial', 'codex_visual_trial_click', 'codex_visual_action']) {
    const reply = await client.callTool({ name, arguments: {} });
    assert.ok(reply.isError);
    assert.equal(reply._meta, undefined);
  }
});

// Drive both production clocks without opening a port, running PowerShell or
// starting Chrome. Advance wall time before the queued timers get their turn.
for (const [name, approval, reservation, discovery, control] of [
  ['delayed approval then timely binding', 44000, 5000, 62000, 90000],
  ['late takeover respects total budget', 0, 5000, 148000, 67000],
  ['late relay reservation', 0, 18000],
  ['late native binding', 44000, 11000]
]) test('page handoff deadline: ' + name, { skip: process.platform !== 'win32', timeout: 5000 }, async t => {
  let now = Date.now(), held = false;
  t.mock.method(Date, 'now', () => now);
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
  childProcess.execFile = (...args) => args.at(-1)(null);
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = execFile;
    mock.mock.restore();
    syncBuiltinESMExports();
    client.destroy();
    relay.destroy();
  });
  const pages = pageRequests(service, { async pause() {
    now += reservation;
    held = true;
    return {
      release() { held = false; },
      current: () => held,
      use: fn => fn({ controls: [[0, 0, 10, 10]], image: () => 'fixture' }, () => assert.ok(held))
    };
  } });
  const ref = { tag: 'fixture', pageId: 1 };
  pages.offer(ref);
  const args = { pageId: 1, requestKey: 'clock-fixture', publicDocument: true };
  const page = pageSession(ref, { arguments: args }, { expectedDeviceId: 'fixture' }, () => {});
  t.after(() => { page.close(); pages.reset(); });
  now += approval;
  const result = pages.wait(args, new AbortController().signal);
  const open = () => page.perform({}, () => {});
  if (discovery !== undefined) {
    await new Promise(resolve => setImmediate(resolve));
    now += discovery;
    assert.equal(page.available(), true);
    const card = await open();
    assert.equal(card.expires - now, 150000 - discovery);
    const taken = await page.perform({ action: 'take', ticket: card.token }, () => {});
    assert.equal(taken.expires - now, control);
    now += control - 1;
    assert.equal((await page.perform({ action: 'return', ticket: taken.token }, () => {})).state, 'returned');
    assert.equal(JSON.parse((await result).content[0].text).reason, 'return');
  } else {
    await assert.rejects(open(), /unavailable/);
    assert.equal(page.available(), false);
    assert.equal(JSON.parse((await result).content[0].text).confirmed, 0);
  }
  assert.equal(held, false);
});
