import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCommand } from '../scripts/cli.mjs';
import { attestChrome, discoveryEndpoint, loadManagedChrome, managedToolGate } from '../scripts/managed-chrome.mjs';

const port = 19222;
const endpoint = 'ws://127.0.0.1:19222/devtools/browser/11111111-2222-3333-4444-555555555555';
const response = { Browser: 'Chrome/158.0.8127.108', 'Protocol-Version': '1.3', webSocketDebuggerUrl: endpoint };

test('managed Dedicated is explicit and does not inherit Bridge configuration', () => {
  assert.equal(parseCommand(['chrome-dedicated', 'mcp', '--config', 'C:\\local\\managed-chrome.json']).action, 'mcp');
  assert.throws(() => parseCommand(['chrome-dedicated', 'mcp']), /invalid-arguments/);
  assert.throws(() => parseCommand(['chrome-dedicated', 'stop', '--config', 'x']), /invalid-arguments/);
  assert.throws(() => parseCommand(['chrome-dedicated', 'register', '--foreground', '--config', 'x']), /invalid-arguments/);
  assert.equal(parseCommand(['doctor']).name, 'doctor');
});

test('endpoint discovery rejects other ports, listeners and non-browser paths', () => {
  assert.equal(discoveryEndpoint(port, response), endpoint);
  for (const value of [
    endpoint.replace('127.0.0.1', 'localhost'),
    endpoint.replace('19222', '9222'),
    endpoint.replace('/browser/', '/page/'),
    endpoint.replace('ws:', 'wss:'),
    endpoint + '?token=fixture',
    endpoint.replace('127.', 'fixture@127.'),
    endpoint.replace('127.0.0.1', '8.8.8.8')
  ]) assert.throws(() => discoveryEndpoint(port, { ...response, webSocketDebuggerUrl: value }), /managed-discovery-invalid/);
  assert.throws(() => discoveryEndpoint(port, { ...response, Browser: 'synthetic' }), /managed-discovery-invalid/);
});

test('CDP discovery checks owner identity before and after reading', async () => {
  const ready = { state: 'ready', pid: 201, birth: '1234', ownerPid: 151 };
  let probes = 0;
  const read = async (_, validate) => {
    probes++;
    return validate(port, response);
  };
  await assert.rejects(attestChrome(port, { state: 'idle' }, async () => ready, read), /managed-browser-not-ready/);
  assert.equal(probes, 0);
  assert.deepEqual(await attestChrome(port, ready, async () => ready, read), { key: '201:1234:151', endpoint });
  for (const delta of [{ pid: 2 }, { birth: '1235' }, { ownerPid: 50 }, { state: 'starting' }]) {
    await assert.rejects(attestChrome(port, ready, async () => ({ ...ready, ...delta }), read), /managed-browser-generation-changed/);
  }
});

test('new browser generations require successful page discovery before mutation', () => {
  const gate = managedToolGate();
  gate.admit(1, 'click', 'first');
  assert.throws(() => gate.admit(2, 'click', 'first'), /managed-tool-in-progress/);
  gate.settle({ method: 'notifications/progress', id: 1 });
  assert.equal(gate.busy, true);
  gate.settle({ id: 1, result: { isError: true } });
  assert.throws(() => gate.admit(2, 'click', 'second'), /managed-refresh-pages-after-reconnect/);
  gate.admit(3, 'list_pages', 'second');
  gate.settle({ id: 3, error: { code: -32000 } });
  assert.throws(() => gate.admit(4, 'evaluate_script', 'second'), /managed-refresh-pages-after-reconnect/);
  gate.admit(5, 'list_pages', 'second');
  gate.settle({ id: 5, result: { content: [] } });
  gate.admit(6, 'evaluate_script', 'second');
  assert.equal(gate.busy, true);
});

test('non-Windows managed entry fails before reading a config', { skip: process.platform === 'win32' }, async () => {
  await assert.rejects(loadManagedChrome('nonexistent.json'), /managed-windows-only/);
});
