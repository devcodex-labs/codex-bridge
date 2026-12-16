import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseCommand } from '../scripts/cli.mjs';
import { packageFiles, readDeployment } from '../src/deployment.mjs';
import { buildMcp } from '../src/mcp.mjs';

test('ordinary start has no visual switch or packaged browser controls', async () => {
  assert.ok(parseCommand(['start']));
  for (const args of [['start'], ['restart'], ['start', '--foreground']]) {
    assert.throws(() => parseCommand([...args, '--visual-trial']));
  }
  assert.ok(!packageFiles.some(name => /trial|visual|^tests\//.test(name)));
  const { build } = await readDeployment();
  console.log('source candidate', build.state, build.sha256);
});

test('normal SDK exposes no unbound visual tools or resources', async t => {
  const { approvalHtml, progressHtml, admissionsHtml } = await readDeployment();
  const bridge = { browserApprovals: true, protocol: { supportsUserInput: true }, userInputCard() {} };
  const server = buildMcp(bridge, undefined, approvalHtml, progressHtml, () => {}, { deviceId: 'b'.repeat(64) },
    admissionsHtml, { discover() {}, read() {}, save() {} });
  const client = new Client({ name: 'local-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  const { tools } = await client.listTools(), { resources } = await client.listResources();
  assert.deepEqual([tools.length, tools.filter(v => v._meta?.ui?.visibility?.join() === 'app').length, resources.length], [20,5,4]);
  assert.ok(!tools.some(tool => tool.name.includes('visual')));
  assert.ok(!resources.some(resource => resource.uri.includes('visual')));
  for (const name of ['codex_visual_trial', 'codex_visual_trial_click', 'codex_visual_action']) {
    const reply = await client.callTool({ name, arguments: {} });
    assert.ok(reply.isError);
    assert.equal(reply._meta, undefined);
  }
});
