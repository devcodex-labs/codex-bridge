import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseCommand } from '../scripts/cli.mjs';
import {
  attestChrome, discoveryEndpoint, loadManagedChrome, managedChromeRelay, managedFrameLimit, managedToolGate,
  runManagedChrome, tabReferences, verifyDistribution, watchDedicated
} from '../scripts/managed-chrome.mjs';

const port = 19222;
const endpoint = 'ws://127.0.0.1:19222/devtools/browser/11111111-2222-3333-4444-555555555555';
const response = { Browser: 'Chrome/158.0.8127.108', 'Protocol-Version': '1.3', webSocketDebuggerUrl: endpoint };

test('worker references survive MCP renumbering but distinguish identical URLs and new browsers', async () => {
  const a = '1'.repeat(32), b = '2'.repeat(32);
  const rows = [1, 2].map(id => ({ id, url: 'https://same.invalid/' }));
  const before = await tabReferences(endpoint, rows, id => id === 1 ? a : b);
  const after = await tabReferences(endpoint, rows, id => id === 2 ? a : b);
  assert.equal(before.length, 2);
  assert.notEqual(before[0].tabRef, before[1].tabRef);
  assert.equal(before[0].tabRef, after[1].tabRef);
  assert.deepEqual(Object.keys(after[0]), ['pageId', 'tabRef']);
  assert.notEqual(before[0].tabRef, (await tabReferences(endpoint + '2', rows, id => id === 1 ? a : b))[0].tabRef);
  assert.deepEqual(await tabReferences(endpoint, rows, () => a), []);
  assert.deepEqual(await tabReferences(endpoint, rows, () => undefined), []);
  assert.deepEqual(await tabReferences(endpoint, [rows[0], rows[0]], () => a), []);
});

test('worker mode is opt-in and rejects a plausible manifest with a substitute executable', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-distribution-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(watchDedicated(root), undefined);
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'chrome-devtools-mcp', version: '1.14.0', bin: { 'chrome-devtools-mcp': 'chrome-devtools-mcp.js' }
  }), { mode: 0o600 });
  await writeFile(join(root, 'chrome-devtools-mcp.js'), 'throw new Error("never run")', { mode: 0o600 });
  await assert.rejects(verifyDistribution(root), /managed-mcp-integrity/);
});

test('worker adoption requires the exact user Dedicated location, never personal or adjacent paths', {
  skip: process.platform !== 'win32'
}, async t => {
  const local = await realpath(await mkdtemp(join(tmpdir(), 'bridge-profile-')));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = local;
  t.after(async () => {
    process.env.LOCALAPPDATA = previous;
    await rm(local, { recursive: true, force: true });
  });
  const file = join(local, 'CodexBridge/managed-chrome/worker/managed-chrome.json');
  const profile = join(local, 'CodexChromeMCP/profiles/dedicated');
  const spec = { owner: 'bridge', chrome: join(local, 'chrome.exe'), mcp: join(local, 'mcp.js'), port };
  await mkdir(dirname(file), { recursive: true });
  await mkdir(profile, { recursive: true });
  for (const candidate of [join(local, 'Google/Chrome/User Data'), dirname(profile), profile + '.other',
    profile + '\\..\\dedicated', profile + '\\', null]) {
    await writeFile(file, JSON.stringify({ ...spec, profile: candidate }));
    await assert.rejects(loadManagedChrome(file, { checkExecutables: false }), /managed-dedicated-profile-required/);
  }
  await writeFile(file, JSON.stringify({ ...spec, profile }));
  assert.equal((await loadManagedChrome(file, { checkExecutables: false })).browser.profile, profile);
  await writeFile(file, JSON.stringify({ ...spec, allowSandboxRead: true }));
  await assert.rejects(loadManagedChrome(file, { checkExecutables: false }), /managed-worker-config/);
});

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

test('managed page evidence follows a unique isolated creation, never selection or a recycled ID', () => {
  const gate = managedToolGate(false, true);
  let id = 0;
  const run = (tool, args, result, generation = 'one') => {
    gate.admit(++id, tool, generation, args);
    const response = { id, result: { content: [], ...result } };
    gate.settle(response);
    assert.equal(response.result.structuredContent, undefined);
    return response.result._meta?.['codexBridge/page'];
  };
  const first = { id: 2, isolatedContext: 'fixture', url: 'same', selected: true };
  const other = { ...first, id: 3, isolatedContext: 'other', selected: false };
  const create = (...pages) => run('new_page', { isolatedContext: 'fixture' }, { structuredContent: { pages } });
  const result = { structuredContent: { snapshot: {} } };
  const snapshot = (pageId, extra) => run('take_snapshot', { pageId }, { ...result, ...extra });
  assert.equal(create(first, { ...other, isolatedContext: 'fixture' }), undefined);
  assert.equal(create({ ...first, selected: false }, { ...other, selected: true }), undefined);
  const tag = create(first, other);
  assert.match(tag.tag, /^[a-f0-9]{32}$/);
  assert.equal(tag.pageId, 2);
  assert.equal(snapshot(3), undefined);
  assert.equal(snapshot(undefined), undefined);
  assert.equal(snapshot(2, { isError: true }), undefined);
  assert.equal(snapshot(2, { structuredContent: {} }), undefined);
  assert.deepEqual(snapshot(2), tag);
  run('list_pages', {}, { structuredContent: { reconnected: true } });
  assert.equal(snapshot(2), undefined);
  assert.notEqual(create(first, other).tag, tag.tag);
  run('list_pages', {}, {}, 'two');
  assert.equal(run('take_snapshot', { pageId: 2 }, result, 'two'), undefined);
});

test('non-Windows managed entry fails before reading a config', { skip: process.platform === 'win32' }, async () => {
  await assert.rejects(loadManagedChrome('nonexistent.json'), /managed-windows-only/);
});


test('Windows demand checks Ready and a coherent instance state', { skip: process.platform !== 'win32' }, () => {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const checked = childProcess.spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File',
    fileURLToPath(new URL('./managed-chrome-scheduler.ps1', import.meta.url)),
    fileURLToPath(new URL('../scripts/managed-chrome.ps1', import.meta.url))], { encoding: 'utf8', windowsHide: true });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).length, 15);
});

test('ordinary managed MCP excludes handoff, cancels calls, restores the upstream, and bounds frames', { timeout: 30000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'bridge-managed-transport-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const chrome = join(directory, 'programs', 'Google', 'Chrome', 'Application', 'chrome.exe');
  const bin = join(directory, 'node_modules', 'chrome-devtools-mcp', 'chrome-devtools-mcp.js');
  const config = join(directory, 'managed-chrome.json');
  const trace = join(directory, 'upstream.jsonl');
  for (const file of [chrome, bin]) await mkdir(dirname(file), { recursive: true });
  await writeFile(chrome, '');
  await writeFile(join(dirname(bin), 'package.json'), JSON.stringify({
    name: 'chrome-devtools-mcp', version: '1.14.0', bin: { 'chrome-devtools-mcp': basename(bin) }
  }));
  await writeFile(bin, [
    'const { createInterface } = require("node:readline");',
    'const { appendFileSync } = require("node:fs");',
    'const output = message => process.stdout.write(JSON.stringify({jsonrpc:"2.0", ...message}) + "\\n");',
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const {id,method,params} = JSON.parse(line);',
    '  appendFileSync("upstream.jsonl",JSON.stringify({id,method,requestId:params?.requestId,pid:process.pid})+"\\n");',
    '  if (method === "initialize") output({id,result:{protocolVersion:"2025-11-25"}});',
    '  if (method === "tools/list") output({id,result:{tools:["list_pages","new_page","get_tab_id","handoff_page"].map(name => ({name}))}});',
    '  if (method === "notifications/cancelled" && params.requestId === 13) output({id:13,result:{content:[]}});',
    '  if (method !== "tools/call") return;',
    '  if (params.name === "disconnect") return process.exit(7);',
    '  if (params.name === "hold") return;',
    '  if (params.name === "list_pages") return output({id,result:{content:[],structuredContent:{pages:[{id:9}]}}});',
    '  if (params.name === "get_tab_id") return output({id,result:{content:[],structuredContent:{tabId:"1".repeat(32)}}});',
    '  if (params.name === "new_page" && process.argv.includes("--experimentalStructuredContent"))',
    '    return output({id,result:{content:[],structuredContent:{pages:[{id:9,isolatedContext:"private",selected:true}]}}});',
    '  if (params.name === "invalid") return process.stdout.write("{bad}\\n");',
    '  if (params.name === "large") return output({id,result:{content:[{type:"text",text:"界".repeat(2900000)}]}});',
    '  if (params.name === "screenshot") return output({id,result:{content:[{type:"image",mimeType:"image/png",data:"A".repeat(5300000)}]}});',
    '  output({id,result:{content:[]}});',
    '});'
  ].join('\n'));
  const discovery = createServer((_, res) => res.end(JSON.stringify({
    ...response, webSocketDebuggerUrl: endpoint.replace(String(port), String(discovery.address().port))
  })));
  await new Promise(resolve => discovery.listen(0, '127.0.0.1', resolve));
  t.after(() => { discovery.closeAllConnections(); return new Promise(resolve => discovery.close(resolve)); });
  const browser = { chrome, mcp: bin, port: discovery.address().port };
  await writeFile(config, JSON.stringify(browser));
  const previousPrograms = process.env.ProgramFiles;
  process.env.ProgramFiles = join(directory, 'programs');
  if (process.platform !== 'win32') {
    const systemRoot = process.env.SystemRoot;
    process.env.SystemRoot = directory;
    t.after(() => {
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
    });
  }
  const matched = { state: 'ready', pid: 810, birth: '100', ownerPid: 820 };
  let deferStatus;
  const invocations = [];
  const mock = t.mock.method(childProcess, 'execFile', (_file, args, options, complete) => {
    const action = args.at(-1);
    invocations.push(action);
    const respond = () => complete(null, JSON.stringify(action === 'unregister' ? { state: 'unregistered' } : matched), '');
    if (deferStatus && action === 'status') {
      const waiting = deferStatus;
      deferStatus = undefined;
      options.signal.addEventListener('abort', () => {
        complete(new Error('aborted'), '', '');
        waiting.aborted.resolve();
      }, { once: true });
      waiting.entered.resolve();
    } else setImmediate(respond);
    return { stdin: new PassThrough() };
  });
  syncBuiltinESMExports();
  const input = new PassThrough();
  const messages = [];
  const stdout = new Writable({ write(chunk, _, complete) {
    messages.push(JSON.parse(chunk));
    complete();
  } });
  // Use the same relay on Ubuntu below the Windows-only registration boundary.
  const done = process.platform === 'win32' ? runManagedChrome('mcp', { configPath: config, stdin: input, stdout }) :
    managedChromeRelay({ browser, directory, config, shell: 'mocked-powershell', worker: false }, input, stdout);
  void done.catch(() => {});
  const send = value => input.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const call = (id, name) => send({ id, method: 'tools/call', params: { name, arguments: {} } });
  const cancel = requestId => send({ method: 'notifications/cancelled', params: { requestId } });
  async function until(select) {
    const deadline = Date.now() + 4000;
    for (;;) {
      const selected = await select();
      if (selected) return selected;
      assert.ok(Date.now() < deadline, 'fixture deadline');
      await delay(15);
    }
  }
  const records = async () => (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const reply = id => until(() => messages.find(row => row.id === id));
  const seen = id => until(async () => (await records()).find(row => row.method === 'tools/call' && row.id === id));
  try {
    send({ id: 'initialize', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    assert.equal((await reply('initialize')).result.protocolVersion, '2025-11-25');
    send({ method: 'notifications/initialized' });
    send({ id: 'inventory', method: 'tools/list' });
    const inventory = await reply('inventory');
    assert.equal(inventory.error, undefined);
    assert.deepEqual(inventory.result.tools.map(tool => tool.name), ['list_pages', 'new_page']);
    send({ id: 'handoff', method: 'tools/call', params: { name: 'handoff_page',
      arguments: { pageId: 9, requestKey: 'fixture-handoff', publicDocument: true } } });
    call('private-tab-id', 'get_tab_id');
    for (const id of ['handoff', 'private-tab-id']) {
      const { result } = await reply(id);
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, 'managed-unsupported-tool');
    }
    assert.ok(!(await records()).some(row => row.id === 'handoff' || row.id === 'private-tab-id'));
    assert.deepEqual(invocations, []);

    const slow = { entered: Promise.withResolvers(), aborted: Promise.withResolvers() };
    deferStatus = slow;
    call(0, 'hold');
    await slow.entered.promise;
    assert.ok(!(await readdir(directory)).some(file => file.startsWith('.managed-tab.')));
    cancel(0);
    await slow.aborted.promise;
    call(1, 'list_pages');
    assert.ok((await reply(1)).result);
    assert.ok(!(await records()).some(row => row.id === 0 || row.requestId === 0));

    call(2, 'hold');
    const firstPeer = (await seen(2)).pid;
    cancel(2);
    cancel(2);
    call(3, 'list_pages');
    assert.ok((await reply(3)).result);
    assert.notEqual((await seen(3)).pid, firstPeer);
    cancel(3); // Completed request. This must not rotate the replacement.
    call(4, 'list_pages');
    assert.ok((await reply(4)).result);
    assert.equal((await seen(4)).pid, (await seen(3)).pid);
    const sent = await records();
    assert.equal(sent.filter(row => row.method === 'tools/call' && row.id === 2).length, 1);
    assert.equal(sent.filter(row => row.method === 'notifications/cancelled').length, 1);
    assert.equal(sent.filter(row => row.method === 'notifications/cancelled')[0].requestId, 2);
    assert.ok(!messages.some(row => row.id === 0 || row.id === 2));

    call(5, 'screenshot');
    assert.equal((await reply(5)).result.content[0].data.length, 5300000);
    call(6, 'large');
    assert.equal((await reply(6)).result.content[0].text, 'managed-message-too-large');
    call(7, 'list_pages');
    assert.ok((await reply(7)).result);

    input.write(Buffer.alloc(managedFrameLimit, 97));
    input.write('b'); // overlong frame split across input chunks
    input.write('\n{bad}\n');
    call(8, 'disconnect');
    assert.equal((await reply(8)).result.content[0].text, 'managed-upstream-closed');
    assert.ok(messages.some(row => row.id === null && row.error?.message === 'managed-message-too-large'));
    assert.ok(messages.some(row => row.error?.code === -32700));
    call(9, 'list_pages');
    assert.ok((await reply(9)).result);
    call(10, 'invalid');
    assert.equal((await reply(10)).result.content[0].text, 'managed-invalid-upstream-frame');
    call(11, 'list_pages');
    assert.ok((await reply(11)).result);
    assert.equal(messages.filter(row => row.id === 'initialize').length, 1);
    assert.equal((await records()).filter(row => row.method === 'tools/call' && [5, 6, 8, 10].includes(row.id)).length, 4);

    call(13, 'hold');
    await seen(13);
    cancel(13);
    call(14, 'list_pages');
    assert.ok((await reply(14)).result);
    assert.ok(!messages.some(row => row.id === 13));

    send({ id: 15, method: 'tools/call', params: { name: 'new_page', arguments: { isolatedContext: 'private' } } });
    const created = (await reply(15)).result;
    assert.deepEqual(created.content, []);
    assert.equal(created._meta?.['codexBridge/page'], undefined);
    assert.equal(created.structuredContent, undefined);
    assert.ok(!(await records()).some(row => row.method === 'tools/call' && typeof row.id === 'string'));

    const eof = { entered: Promise.withResolvers(), aborted: Promise.withResolvers() };
    deferStatus = eof;
    call(12, 'hold');
    await eof.entered.promise;
    input.end();
    assert.equal(await done, 0);
    await eof.aborted.promise;
    assert.ok(!(await records()).some(row => row.id === 12));

    const workerInput = new PassThrough();
    const worker = managedChromeRelay({ browser, directory, config, shell: 'mocked-powershell', worker: true }, workerInput, stdout);
    void worker.catch(() => {});
    try {
      workerInput.write(JSON.stringify({ jsonrpc: '2.0', id: 'worker-list', method: 'tools/call',
        params: { name: 'list_pages', arguments: {} } }) + '\n');
      const { result } = await reply('worker-list');
      assert.match(result.content[0].text, /^Bridge tab references: \[\{"pageId":9,"tabRef":"[a-f0-9]{32}"\}\]$/);
      assert.equal(result.structuredContent, undefined);
      assert.equal(result._meta?.['codexBridge/page'], undefined);
    } finally {
      workerInput.end();
      assert.equal(await worker, 0);
    }
    if (process.platform === 'win32') {
      await rename(chrome, chrome + '.absent');
      await rename(bin, bin + '.absent');
      assert.equal(await runManagedChrome('unregister', { configPath: config, stdout }), 0);
      assert.equal(invocations.at(-1), 'unregister');
      await assert.rejects(runManagedChrome('register', { configPath: config, stdout }), { code: 'ENOENT' });
    }
  } finally {
    input.end();
    await done.catch(() => {});
    mock.mock.restore();
    syncBuiltinESMExports();
    if (previousPrograms === undefined) delete process.env.ProgramFiles;
    else process.env.ProgramFiles = previousPrograms;
  }
});
