// Local Responses transcript. No user account, existing Codex home or hosted inference.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { NativeConnection, idKey } from '../../src/app-server.mjs';
import { Bridge } from '../../src/bridge.mjs';
import { pageSession } from '../../src/page-channel.mjs';
import { createBoundary } from '../../src/boundary.mjs';
import { loadProtocol } from '../../src/protocol.mjs';

export async function checkNative(t, dir, url, sdk) {
  const cwd = join(dir, 'workspace'), home = join(dir, 'native');
  await mkdir(cwd);
  await mkdir(home);
  const exe = process.env.PAGE_TEST_CODEX;
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|windir|ProgramFiles|SystemDrive|ComSpec)$/i.test(k))),
    TEMP: dir, TMP: dir, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
    CODEX_HOME: home, CODEX_SQLITE_HOME: home, NODE_DISABLE_COMPILE_CACHE: '1',
    PATH: join(process.env.SystemRoot, 'System32'), HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' };
  const schema = join(dir, 'schema');
  await promisify(execFile)(exe, ['app-server', 'generate-json-schema', '--out', schema],
    { env, cwd, windowsHide: true, timeout: 30000 });
  const protocol = await loadProtocol(schema);
  let pageId, n = 0, returned = false, readback = false;
  const provider = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) return res.writeHead(404).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    let tools;
    try { tools = JSON.parse(body).tools; } catch { return res.writeHead(400).end(); }
    const name = ['new_page','handoff_page','take_snapshot'][n++];
    const prefix = 'mcp__chrome_dedicated';
    const ns = tools.find(x => x.name === prefix);
    const found = ns?.tools?.some(x => x.name === name) || tools.some(x => x.name === prefix + '__' + name);
    console.log('fixture response', n, 'listed', !!found);
    const args = n === 1 ? { isolatedContext: 'native', url } : n === 2 ?
      { pageId, publicDocument: true, requestKey: 'native-request-01' } : { pageId };
    const item = name ? { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n,
      name: ns ? name : prefix + '__' + name, ...(ns && { namespace: prefix }), arguments: JSON.stringify(args) } :
      { type: 'message', id: 'msg_end', role: 'assistant', content: [{ type: 'output_text', text: 'End' }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function event(type, fields) {
      res.write('event: response.' + type + '\ndata: ' + JSON.stringify({ type: 'response.' + type, ...fields }) + '\n\n');
    }
    const response = { id: 'resp_' + n, object: 'response', model: 'gpt-5.4' };
    event('created', { response });
    event('output_item.added', { item, output_index: 0 });
    event('output_item.done', { item, output_index: 0 });
    event('completed', { response: { ...response, status: 'completed', output: [item] } });
    res.end();
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  let connection;
  try {
    const str = JSON.stringify;
    const relay = fileURLToPath(new URL('./managed-peer.mjs', import.meta.url));
    await writeFile(join(home, 'config.toml'), [
      'model = "gpt-5.4"', 'model_provider = "fixture"', 'check_for_update_on_startup = false',
      '[model_providers.fixture]', 'name = "Offline"', 'wire_api = "responses"',
      'base_url = "http://127.0.0.1:' + provider.address().port + '/v1"',
      '[projects.' + str(cwd) + ']', 'trust_level = "trusted"',
      '[mcp_servers.chrome_dedicated]', 'command = ' + str(process.execPath), 'args = [' + str(relay) + ']',
      'cwd = ' + str(dir), 'enabled_tools = ["new_page","handoff_page","take_snapshot"]',
      // Disposable provider fixture only. No native approval is answered by the test.
      ...['new_page','handoff_page','take_snapshot'].map(name => 'tools.' + name + '.approval_mode = "approve"'),
      '[mcp_servers.chrome_dedicated.env]', 'CHROME_DEVTOOLS_MCP_TEST_BIN = ' + str(process.env.CHROME_DEVTOOLS_MCP_TEST_BIN),
      'NODE_DISABLE_COMPILE_CACHE = "1"', 'TEMP = ' + str(dir), 'TMP = ' + str(dir)
    ].join('\n'));
    connection = new NativeConnection(spawn(exe, ['app-server'], { cwd, env, windowsHide: true, stdio: 'pipe' }));
    await connection.initialize();
    connection.on('request', ({ method }) => console.log('native confirmation required', method));
    connection.on('disconnected', reason => console.log('native closed', reason));
    const boundary = await createBoundary({ allowedRoots: [cwd], nativeFields: protocol.fields });
    const bridge = new Bridge({ connection, boundary, protocol, idKey, deviceId: 'a'.repeat(64), createPageSession: pageSession });
    const { client, receive } = await sdk(t, bridge);
    const epoch = connection.epoch;
    const call = async (method, params) => {
      const scope = { expectedEpoch: epoch, params, requestKey: method.replace('/', '-') };
      return (await client.callTool(method === 'turn/start' ? { name: 'codex_turn_start', arguments: scope } :
        { name: 'codex_thread_lifecycle', arguments: { ...scope, method } })).structuredContent;
    };
    connection.on('notification', ({ method, params }) => {
      const item = params.item;
      if (item?.type !== 'mcpToolCall') return;
      if (method === 'item/completed') {
        if (item.tool === 'new_page') pageId = item.result?._meta?.['codexBridge/page']?.pageId;
        if (item.tool === 'handoff_page') returned = item.result?.content[0].text.includes('changed');
        if (item.tool === 'take_snapshot') readback = ['Visible','Second panel','checked'].every(x => item.result?.content[0].text.includes(x));
      }
      console.log('native', method, item.tool, item.status, !!pageId, returned, readback);
    });
    const start = await call('thread/start', { cwd });
    assert.equal(start.state, 'ok', 'thread/start ' + start.error?.code);
    const threadId = start.result.thread.id;
    const turn = await call('turn/start', { threadId, input: [{ type: 'text', text: 'Authorized local public HTTP fixture' }] });
    assert.equal(turn.state, 'ok', 'turn/start ' + turn.error?.code);
    let request;
    for (let i = 0; i < 100 && !request; i++) {
      await wait(150);
      const result = (await receive({ epoch, threadId, waitMs: 0 })).structuredContent;
      if (result.pendingRequests?.length || result.threadFault || result.error) {
        assert.fail('native flow stopped: ' + (result.pendingRequests?.length ? 'confirmation' : 'scope'));
      }
      request = result.pageRequest;
    }
    assert.ok(request, 'missing native handoff, responses=' + n);
    const invoke = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, name);
      return result._meta?.['codexBridge/pageCard'];
    };
    const { scope } = request;
    await wait(62000);
    const view = (await client.callTool({ name: 'codex_progress_read', arguments: turn.card.scope })).structuredContent;
    assert.ok(view.pageRequest === scope.requestId, 'request unavailable after 62 seconds');
    console.log('page request visible after 62s on progress read');
    await wait(68000);
    const open = await invoke(request.tool, scope);
    const act = (data, action, point) => invoke('codex_page_action', { ...scope, ticket: data.ticket, action, ...point });
    let taken = await act(open, 'take');
    console.log('native takeover after 130s');
    await wait(75000);
    for (const index of [1,0,2]) {
      const [x,y,w,h] = taken.frame.controls[index];
      taken = await act(taken, 'select', { x: Math.floor(x+w/2), y: Math.floor(y+h/2) });
      console.log('confirmed controls', taken.frame.count);
    }
    await act(taken, 'return');
    for (let i = 0; i < 50 && !readback; i++) await wait(150);
    assert.ok(returned && readback);
    const events = (await receive({ epoch, threadId, waitMs: 0, detail: 'all' })).structuredContent;
    assert.ok(events.messages.some(e => e.message.params?.item?.pageObservation === 'sameTab'));
    assert.ok(!JSON.stringify(events).includes('codexBridge/pageCard'));
  } finally {
    provider.close();
    provider.closeAllConnections();
    connection?.close();
    await connection?.childClosed;
  }
}
