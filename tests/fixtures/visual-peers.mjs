import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { owned, evaluate } from './visual-browser.mjs';

function peer(dir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(SystemRoot|windir|ProgramFiles|SystemDrive|CHROME_DEVTOOLS_MCP_TEST_BIN)$/i.test(k)));
  const child = fork(new URL('./managed-peer.mjs', import.meta.url), [], {
    cwd: dir, execArgv: ['--experimental-test-module-mocks'], silent: true, windowsHide: true,
    env: { ...env, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, TEMP: dir, TMP: dir, NODE_DISABLE_COMPILE_CACHE: '1' }
  });
  child.stderr.resume();
  const closed = once(child, 'exit');
  const pending = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
  });
  async function rpc(method, params) {
    const next = ++id;
    const reply = Promise.withResolvers();
    pending.set(next, reply.resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n');
    try {
      const msg = await Promise.race([reply.promise, closed, delay(params?.name === 'handoff_page' ? 248000 : 12000, null, { ref: false })]);
      assert.ok(msg?.result, 'missing relay response: ' + method);
      return msg.result;
    } finally { pending.delete(next); }
  }
  return {
    async init() {
      await rpc('initialize', { clientInfo: { name: 'fixture', version: '1' }, capabilities: {}, protocolVersion: '2025-11-25' });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const { tools } = await rpc('tools/list', {});
      assert.ok(tools.some(tool => tool.name === 'take_snapshot'));
      assert.ok(tools.some(tool => tool.name === 'handoff_page'));
      assert.ok(!tools.some(tool => tool.name === 'get_tab_id'));
    },
    async call(name, args, blocked = false) {
      const r = await rpc('tools/call', { name, arguments: args });
      if (blocked) assert.equal(r.content[0].text, 'managed-tab-unavailable', name);
      else assert.ok(!r.isError, name + ' ' + (r.isError ? r.content[0].text.slice(0, 40) : ''));
      return r;
    },
    async waitForTimeout(pageId) {
      const r = await rpc('tools/call', { name: 'wait_for', arguments: { pageId, text: ['Absent'], timeout: 1200 } });
      assert.ok(r.isError && !r.content[0].text.startsWith('managed-'));
    },
    async control(action, id, ref) {
      const reply = once(child, 'message', { signal: AbortSignal.timeout(6000) });
      child.send({ action, id, ref });
      return (await reply)[0];
    },
    async close() {
      if (child.exitCode === null) child.stdin.end();
      if (!await Promise.race([closed, delay(5000, false, { ref: false })])) child.kill();
      assert.equal((await closed)[0], 0);
    }
  };
}

export async function checkPeers(t, bridge) {
  const b = await owned(t, Boolean(bridge && !bridge.native));
  const base = join(b.dir, 'node_modules', 'chrome-devtools-mcp');
  await mkdir(base, { recursive: true });
  const bin = 'chrome-devtools-mcp.js';
  await writeFile(join(base, bin), '');
  await writeFile(join(base, 'package.json'), JSON.stringify({
    name: 'chrome-devtools-mcp', version: '1.14.0', bin: { 'chrome-devtools-mcp': bin }
  }));
  await writeFile(join(b.dir, 'managed-chrome.json'), JSON.stringify({
    chrome: join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'), mcp: join(base, bin), port: +b.port
  }));
  let url = 'data:text/html;base64,' + Buffer.from('<!doctype html><title>Page</title><details><summary>Show</summary>Visible</details>').toString('base64');
  if (bridge) {
    const site = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/form') return res.end('<details><summary>Panel</summary><input type="password"></details>');
      if (req.url === '/script') return res.end('<details><summary>Panel</summary>Body</details><script>void 0</script>');
      res.end('<!doctype html><title>Guide</title><main><h1>Documentation</h1>' +
        '<details><summary>Show</summary>Visible</details><details><summary>Examples</summary>Second panel</details>' +
        '<label><input type="checkbox">Highlight</label><input type="radio" name="size" aria-label="Large"></main>');
    });
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    t.after(() => { site.close(); site.closeAllConnections(); });
    url = 'http://127.0.0.1:' + site.address().port + '/guide';
  }
  if (bridge?.native) {
    const { checkNative } = await import('./page-native.mjs');
    return checkNative(t, b.dir, url, bridge.native);
  }
  const one = peer(b.dir), two = peer(b.dir);
  async function create(context, address = url) {
    let ref;
    const tab = await b.newContextPage(async () => {
      const r = await one.call('new_page', { url: address, isolatedContext: context });
      ref = r._meta?.['codexBridge/page'];
      assert.ok(ref);
    });
    await tab.send('Accessibility.enable');
    assert.equal(await evaluate(tab, 'document.readyState'), 'complete');
    return { tab, ref, address };
  }
  const shown = tab => evaluate(tab, 'document.querySelector("details").open');
  const snap = async (owner, pageId) => (await owner.call('take_snapshot', { pageId })).content[0].text;
  async function toggle(owner, pageId) {
    const uid = (await snap(owner, pageId)).match(/uid=([\d_]+).*Show/)?.[1];
    assert.ok(uid, 'summary not found');
    await owner.call('click', { pageId, uid });
  }
  try {
    await one.init();
    const spare = await create('spare');
    await one.call('close_page', { pageId: spare.ref.pageId });
    const B = await create('b');
    await two.init();
    const fixtureIds = async () => {
      const list = (await two.call('list_pages', {})).content[0].text;
      // The peer may not name contexts created after it connected. Enumerate
      // both fixture candidates, then verify identity by a real state change.
      return [...list.matchAll(/^(\d+): (?:[^\n]*?\()?(?:data:|http:\/\/127\.0\.0\.1:)/gm)].map(m => Number(m[1]));
    };
    const beforeA = await fixtureIds();
    assert.equal(beforeA.length, 1);
    const [b2] = beforeA;
    // Only select B on this peer. Its first snapshot will be during the hold.
    await two.call('select_page', { pageId: b2 });
    const A = await create('a');
    assert.notEqual(A.tab.targetId, B.tab.targetId);
    const a = A.ref.pageId, bId = B.ref.pageId;
    if (bridge) {
      const { checkPage } = await import('./page.mjs');
      return await checkPage(t, bridge, { A, one, two, b2, toggle, shown, snap, B, create, url });
    }
    await toggle(one, a);
    assert.equal(await shown(A.tab), true);
    const ids = await fixtureIds();
    assert.equal(ids.length, 2);
    assert.ok(ids.includes(b2));
    const a2 = ids.find(id => id !== b2);
    assert.ok((await snap(two, a2)).includes('Visible'));
    assert.ok(a !== a2 || bId !== b2);
    await toggle(two, a2);
    assert.equal(await shown(A.tab), false);
    console.log('two peers before hold', { a, a2, bId, b2 });
    assert.equal(await two.control('pause', 1, A.ref), false);
    assert.equal(await one.control('pause', 1, { ...A.ref, pageId: bId }), false);
    const busy = async () => (await readdir(b.dir)).some(n => n.startsWith('.managed-tab.'));
    const awaitStart = async () => {
      for (let i = 0; i < 60 && !await busy(); i++) await delay(10);
      assert.ok(await busy());
    };
    const pending = two.waitForTimeout(a2);
    await awaitStart();
    assert.equal(await one.control('pause', 1, A.ref), false, 'in-flight work must drain first');
    await pending;
    const sibling = two.waitForTimeout(b2);
    await awaitStart();
    assert.ok(await one.control('pause', 1, A.ref), 'owner did not acquire');
    await sibling;
    assert.ok(!(await snap(two, b2)).includes('Visible'));
    for (const [c, pageId] of [[one, a], [two, a2]]) {
      for (const [method, args] of [['close_page', { pageId }], ['navigate_page', { pageId, type: 'reload' }],
        ['take_snapshot', { pageId }], ['click', { pageId, uid: '0_1' }], ['select_page', { pageId }],
        ['take_snapshot', {}], ['close_browser', {}], ['take_snapshot', { pageId: 999 }]]) {
        await c.call(method, args, true);
      }
    }
    for (const [c, protectedId, safeId] of [[one, a, bId], [two, a2, b2]]) {
      const listed = (await c.call('list_pages', {})).content[0].text;
      assert.ok(listed.includes('filtered') && listed.includes('\n' + safeId + ':') && !listed.includes('\n' + protectedId + ':'));
      const selected = (await c.call('select_page', { pageId: safeId })).content[0].text;
      assert.ok(selected.includes('[selected]') && !selected.includes('\n' + protectedId + ':'));
      await snap(c, safeId);
    }
    await one.call('new_page', { url, isolatedContext: 'a', background: true }, true);
    await two.call('new_page', { url, isolatedContext: 'isolated-context-1', background: true }, true);
    const created = await two.call('new_page', { url, background: true, isolatedContext: 'fresh' });
    const otherId = created._meta['codexBridge/page'].pageId;
    assert.ok(created.content[0].text.includes('\n' + otherId + ':') && !created.content[0].text.includes('\n' + a2 + ':'));
    await toggle(two, otherId);
    assert.ok((await snap(two, otherId)).includes('Visible'));
    const normal = (await one.call('new_page', { url, background: true })).content[0].text;
    const selectedId = Number(normal.match(/^(\d+): .*\[selected\]$/m)?.[1]);
    assert.ok(selectedId && selectedId !== a && selectedId !== bId);
    await toggle(one, selectedId);
    assert.ok((await snap(one, selectedId)).includes('Visible'));
    console.log('both lists filtered, B selectable, new background tabs writable in fresh and default contexts');
    await two.call('navigate_page', { pageId: b2, type: 'reload', initScript: 'forbidden' }, true);
    await two.call('select_page', { pageId: b2, bringToFront: true }, true);
    await toggle(two, b2);
    assert.ok((await snap(one, bId)).includes('Visible'));
    assert.equal(await shown(B.tab), true);
    await toggle(one, bId);
    assert.ok(!(await snap(two, b2)).includes('Visible'));
    await two.call('navigate_page', { pageId: b2, type: 'reload' });
    assert.ok(!(await snap(one, bId)).includes('Visible'));
    assert.equal(await shown(A.tab), false);
    assert.ok(await one.control('current', 1));
    assert.ok(await one.control('release', 1));
    assert.ok(!(await two.call('list_pages', {})).content[0].text.includes('filtered'));
    assert.equal(await one.control('pause', 2, A.ref), false);
    await toggle(two, a2);
    assert.equal(await shown(A.tab), true);
    console.log('blocked A on both peers, B both directions, A restored');
    const replaced = await create('replacement');
    await one.call('navigate_page', { pageId: replaced.ref.pageId, type: 'reload' });
    assert.equal(await one.control('pause', 2, replaced.ref), false);
    const changed = await create('changed');
    assert.ok(await one.control('pause', 2, changed.ref));
    const loader = async () => (await changed.tab.send('Page.getFrameTree')).frameTree.frame.loaderId;
    const before = await loader();
    await changed.tab.send('Page.reload');
    for (let i = 0; i < 50 && await loader() === before; i++) await delay(40);
    assert.notEqual(await loader(), before);
    assert.equal(await one.control('current', 2), false);
    const fresh = await create('expires');
    assert.ok(await one.control('pause', 3, fresh.ref));
    assert.equal(await one.control('release', 1), false);
    assert.ok(await one.control('current', 3));
    assert.ok(await one.control('expire', 3));
    await snap(one, fresh.ref.pageId);
    const last = await create('disconnect');
    assert.ok(await one.control('pause', 4, last.ref));
    await one.close();
    await two.call('list_pages', {});
  } finally {
    await Promise.all([one.close(), two.close()]);
    assert.equal((await readdir(b.dir)).filter(n => n.startsWith('.managed-tab.')).length, 0);
  }
}
