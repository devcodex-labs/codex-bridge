import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { exchange } from './fixtures/page-session.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseCommand } from '../scripts/cli.mjs';
import { packageFiles, readDeployment } from '../src/deployment.mjs';
import { buildMcp, startMcp } from '../src/mcp.mjs';

test('the package retains deferred page code without a CLI switch', () => {
  assert.ok(parseCommand(['start']));
  for (const args of [['start'], ['restart'], ['start', '--foreground']]) {
    assert.throws(() => parseCommand([...args, '--visual-trial']));
  }
  assert.ok(!packageFiles.some(name => /trial|visual|^tests\//.test(name)));
  for (const file of ['src/page.html', 'src/page-channel.mjs', 'scripts/page-request.mjs', 'scripts/page-disclosure.mjs']) {
    assert.ok(packageFiles.includes(file));
  }
});

const pageUri = 'ui://codex-bridge/page.html';
const progressV2 = 'ui://codex-bridge/progress-v2.html';
const progressV3 = 'ui://codex-bridge/progress-v3.html';
const progressV4 = 'ui://codex-bridge/progress-v4.html';
const progressV5 = 'ui://codex-bridge/progress-v5.html';
const progressV6 = 'ui://codex-bridge/progress-v6.html';
const progressV7 = 'ui://codex-bridge/progress-v7.html';
const progressV8 = 'ui://codex-bridge/progress-v8.html';
const progressV9 = 'ui://codex-bridge/progress-v9.html';
const progressV10 = 'ui://codex-bridge/progress-v10.html';
const progressV11 = 'ui://codex-bridge/progress-v11.html';
const progressV12 = 'ui://codex-bridge/progress-v12.html';
const progressV13 = 'ui://codex-bridge/progress-v13.html';
const progressV14 = 'ui://codex-bridge/progress-v14.html';
const progressV15 = 'ui://codex-bridge/progress-v15.html';
const progressV16 = 'ui://codex-bridge/progress-v16.html';
const progressV17 = 'ui://codex-bridge/progress-v17.html';
const progressV18 = 'ui://codex-bridge/progress-v18.html';
const progressV19 = 'ui://codex-bridge/progress-v19.html';

test('a single-panel progress template advertises v16 with the current reporting markup', async t => {
  const { progressHtml } = await readDeployment();
  const single = progressHtml.replace('const groupVersion = 0;', 'const groupVersion = 0 /* single panel */;');
  const server = buildMcp({}, undefined, undefined, single);
  const client = new Client({ name: 'single-progress-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  const { tools } = await client.listTools();
  const card = tools.find(tool => tool.name === 'codex_progress_card');
  assert.equal(card._meta.ui.resourceUri, progressV16);
  assert.equal(card.inputSchema.properties.additionalTurns, undefined);
  const { contents: [resource] } = await client.readResource({ uri: card._meta.ui.resourceUri });
  assert.equal(resource.uri, progressV16);
  assert.equal(resource.text, single.replace('const reportVersion = 0;', 'const reportVersion = 1;'));
  assert.match(resource.text, /id="reportStage"/);
  assert.doesNotMatch(resource.text, /id="second-reportStage"/);
  assert.deepEqual((await client.readResource({ uri: progressV10 })).contents, [{ ...resource, uri: progressV10 }]);
  await assert.rejects(client.readResource({ uri: progressV15 }), /not found/i);
});

test('normal Bridge HTTP excludes page handoff tools, resource and progress panel', async t => {
  const deployment = await readDeployment();
  assert.ok(deployment.pageHtml);
  const pageCard = t.mock.fn();
  const bridge = { browserApprovals: true, protocol: { supportsUserInput: true }, userInputCard() {}, pageCard };
  const deviceId = 'b'.repeat(64), token = randomUUID();
  const http = await startMcp({ ...deployment, bridge, token, port: 0, deviceRouting: { deviceId },
    taskRegistry: () => {}, taskHandoffs: { discover() {}, read() {}, save() {} } });
  const client = new Client({ name: 'local-fixture', version: '1' });
  t.after(async () => { await client.close(); http.close(); http.closeAllConnections(); });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp`), {
    requestInit: { headers: { 'x-codex-bridge-token': token } }
  }));
  const { tools } = await client.listTools(), { resources } = await client.listResources();
  assert.deepEqual([tools.length, tools.filter(v => v._meta?.ui?.visibility?.join() === 'app').length, resources.length], [25, 5, 28]);
  assert.equal(tools.find(tool => tool.name === 'codex_progress_card')._meta.ui.resourceUri, progressV19);
  assert.ok(!tools.some(tool => /^codex_page_/.test(tool.name)));
  assert.ok(!resources.some(resource => resource.uri === pageUri));
  const scope = { epoch: 'e', threadId: 't', turnId: 'u', expectedDeviceId: deviceId,
    expectedAdmissionGeneration: 'g', requestId: randomUUID() };
  for (const [name, args] of [['codex_page_card', scope], ['codex_page_action', { ...scope, action: 'take', ticket: 'a'.repeat(43) }]]) {
    const reply = await client.callTool({ name, arguments: args });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /not found/i);
  }
  assert.equal(pageCard.mock.callCount(), 0);
  await assert.rejects(client.readResource({ uri: pageUri }), /not found/i);
  const versionedUris = [progressV2, progressV3, progressV4, progressV5, progressV6, progressV7, progressV8, progressV9, progressV10,
    progressV11, progressV12, progressV13, progressV14, progressV15, progressV16, progressV17, progressV18, progressV19];
  for (const [uri, reportVersion] of [['ui://codex-bridge/progress.html', 0], ...versionedUris.map(uri => [uri, 1])]) {
    assert.equal(resources.filter(resource => resource.uri === uri).length, 1);
    const { contents: [resource] } = await client.readResource({ uri });
    assert.equal(resource.uri, uri);
    assert.doesNotMatch(resource.text, /id="pagePanel"|function mountPage\(|img-src data:/);
    assert.match(resource.text, new RegExp(`const reportVersion = ${reportVersion};`));
    if (uri === progressV18) assert.match(resource.text, /const widgetDisplayState = false;/);
    if (uri === progressV19) {
      assert.match(resource.text, /const widgetDisplayState = true;/);
      assert.match(resource.text, /id="closedPanels"/);
    }
  }
});

test('explicit SDK assembly offers scoped handoff but no trial tools or unbound actions', async t => {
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
  assert.deepEqual([tools.length, tools.filter(v => v._meta?.ui?.visibility?.join() === 'app').length, resources.length], [27, 6, 29]);
  const card = tools.find(v => v.name === 'codex_page_card');
  assert.equal(card._meta.ui.resourceUri, pageUri);
  assert.equal(resources.filter(resource => resource.uri === pageUri).length, 1);
  assert.equal((await client.readResource({ uri: card._meta.ui.resourceUri })).contents[0].text, pageHtml);
  const { contents } = await client.readResource({ uri: progressV10 });
  for (const uri of [progressV2, progressV3, progressV4, progressV5, progressV6, progressV7, progressV8, progressV9]) {
    assert.equal((await client.readResource({ uri })).contents[0].text, contents[0].text);
  }
  assert.match(contents[0].text, /id="pagePanel"/);
  assert.match(contents[0].text, /function mountPage\(/);
  assert.equal(tools.find(tool => tool.name === 'codex_progress_card')._meta.ui.resourceUri, progressV19);
  const grouped = (await client.readResource({ uri: progressV16 })).contents[0].text;
  for (const uri of [progressV11, progressV12, progressV13, progressV14, progressV15]) {
    assert.equal((await client.readResource({ uri })).contents[0].text, grouped);
  }
  assert.equal((await client.readResource({ uri: progressV17 })).contents[0].text,
    grouped.replace('const progressVersion = 16;', 'const progressVersion = 17;'));
  assert.equal(grouped.match(/id="pagePanel"/g)?.length, 1);
  assert.doesNotMatch(grouped, /id="second-pagePanel"/);
  const expanded = (await client.readResource({ uri: progressV18 })).contents[0].text;
  assert.equal(expanded.match(/id="pagePanel"/g)?.length, 1);
  assert.doesNotMatch(expanded, /id="(?:second-|panel-\d-)(?:pagePanel|pageStatus)"/);
  assert.match(expanded, /const widgetDisplayState = false;/);
  for (const uri of [progressV18, progressV19]) {
    assert.equal(resources.filter(resource => resource.uri === uri).length, 1);
  }
  const { contents: [stateful] } = await client.readResource({ uri: progressV19 });
  assert.equal(stateful.uri, progressV19);
  assert.equal(stateful.text, expanded.replace('const widgetDisplayState = false;', 'const widgetDisplayState = true;'));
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

// Drive both production clocks over loopback with synthetic peer ownership.
// Advance wall time before the queued timers get their turn.
for (const [name, approval, reservation, discovery, control] of [
  ['delayed approval then timely binding', 44000, 5000, 62000, 90000],
  ['late takeover respects total budget', 0, 5000, 148000, 67000],
  ['late relay reservation', 0, 18000],
  ['late native binding', 44000, 11000]
]) test('page handoff deadline: ' + name, { timeout: 5000 }, async t => {
  let now = Date.now(), held = false;
  t.mock.method(Date, 'now', () => now);
  const { page, result, open } = await exchange(t, async () => {
    now += reservation;
    held = true;
    return {
      release() { held = false; },
      current: () => held,
      use: fn => fn({ controls: [[0, 0, 10, 10]], image: () => 'fixture' }, () => assert.ok(held))
    };
  }, () => { now += approval; });
  if (discovery !== undefined) {
    const signal = AbortSignal.timeout(2000);
    while (!page.available()) await delay(1, undefined, { signal });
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
    const receipt = JSON.parse((await result).content[0].text);
    assert.equal(receipt.confirmed, 0);
    assert.equal(receipt.reason, approval ? 'disconnected' : 'expired');
  }
  assert.equal(held, false);
});
