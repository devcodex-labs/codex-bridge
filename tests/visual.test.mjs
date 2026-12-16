import test from 'node:test';
import assert from 'node:assert/strict';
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
