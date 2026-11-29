import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from 'node:net';

const entry = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const token = randomBytes(32).toString('base64url');

function launch(config, overrides = {}) {
  const child = spawn(process.execPath, [entry, config], {
    env: { ...process.env, CODEX_BRIDGE_TOKEN: token, ...overrides },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const closed = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  return { child, closed, output: () => ({ stdout, stderr }) };
}

test('CLI rejects invalid host, missing token and non-native executable before listening', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-startup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.json');
  const base = { allowedRoots: [root], codexExecutable: join(root, 'absent.exe') };
  await writeFile(config, JSON.stringify({ ...base, host: '0.0.0.0' }));
  const host = await launch(config).closed;
  assert.equal(host.code, 1);
  assert.match(host.stderr, /IPv4 loopback/);
  const missingToken = await launch(config, { CODEX_BRIDGE_TOKEN: '' }).closed;
  assert.equal(missingToken.code, 1);
  assert.match(missingToken.stderr, /Set CODEX_BRIDGE_TOKEN/);
  await writeFile(config, JSON.stringify(base));
  const executable = await launch(config).closed;
  assert.equal(executable.code, 1);
  assert.match(executable.stderr, /must resolve to the native executable/);
  assert.equal(executable.stdout, '');
  assert.doesNotMatch(executable.stderr, new RegExp(token));
});

// Real CLI/SDK HTTP and OS pipes, with an App Server fixture executable.
test('CLI owns one child across multiple MCP exchanges and shuts down only that child', { skip: process.platform === 'win32', timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-startup-'));
  const config = join(root, 'config.json');
  const executable = join(root, 'codex-fixture');
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 1.2.3'); process.exit(0); }
if (args[1] === 'generate-json-schema') {
  const root = args[3];
  const object = { type: 'object' };
  fs.mkdirSync(path.join(root, 'v2'));
  fs.mkdirSync(path.join(root, 'v1'));
  function put(name, data) { fs.writeFileSync(path.join(root, name), JSON.stringify(data)); }
  put('ClientRequest.json', { oneOf: [{ properties: { method: { const: 'thread/read' }, params: { type: 'object', properties: { threadId: {type: 'string'}, includeTurns: {type: 'boolean'} } } } }] });
  put('ServerRequest.json', { oneOf: [] });
  put('ServerNotification.json', { oneOf: [] });
  put('v1/InitializeResponse.json', { type: 'object', required: ['userAgent'], properties: { userAgent: { type: 'string' } } });
  put('v2/ThreadReadResponse.json', object);
  process.exit(0);
}
fs.appendFileSync(path.join(process.cwd(), 'fixture-starts'), process.pid + '\\n');
if (process.env.CODEX_BRIDGE_TOKEN) process.exit(3);
const reader = require('node:readline').createInterface({ input: process.stdin });
reader.on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') console.log(JSON.stringify({ id: message.id, result: { userAgent: 'fixture' } }));
});
`, { mode: 0o700 });
  await writeFile(config, JSON.stringify({ codexExecutable: executable, allowedRoots: [root], port }));
  const { child, closed, output } = launch(config);
  t.after(async () => {
    child.kill('SIGTERM');
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (output().stdout.includes('ready at')) resolve(); });
    void closed.then(result => reject(new Error(result.stderr || 'Bridge exited before readiness')));
  });
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const clients = [];
  t.after(() => Promise.all(clients.map(client => client.close())));
  const epochs = [];
  for (let i = 0; i < 2; i++) {
    const client = new Client({ name: 'startup-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { 'x-codex-bridge-token': token } } }));
    const { tools } = await client.listTools();
    assert.equal(tools.length, 4);
    const r = await client.callTool({ name: 'codex_query', arguments: { method: 'bridge/status' } });
    assert.equal(r.structuredContent.result.ready, true);
    assert.equal(r.structuredContent.result.version, 'codex-cli 1.2.3');
    epochs.push(r.structuredContent.epoch);
    await client.close();
  }
  assert.equal(epochs[0], epochs[1]);
  const starts = (await readFile(join(root, 'fixture-starts'), 'utf8')).trim().split('\n');
  assert.equal(starts.length, 1);
  assert.doesNotThrow(() => process.kill(Number(starts[0]), 0));
  child.kill('SIGTERM');
  assert.equal((await closed).code, 0);
  assert.throws(() => process.kill(Number(starts[0]), 0), { code: 'ESRCH' });
});
