import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { owned, evaluate } from './visual-browser.mjs';
import { host, loadHost } from './visual-card.mjs';

const meta = 'codexBridge/pageCard';
export async function checkPage(t, { connection, sdk, scope }, { A, one, two, b2, toggle, shown, snap, B, create, url }) {
  const { client } = sdk;
  const { threadId, turnId, epoch } = scope;
  const call = (name, args) => client.callTool({ name, arguments: args });
  const card = args => call('codex_page_card', args);
  const act = args => call('codex_page_action', args);
  const html = (await client.readResource({ uri: 'ui://codex-bridge/page.html' })).contents[0].text;
  const progress = (await client.readResource({ uri: 'ui://codex-bridge/progress-v10.html' })).contents[0].text;
  const ui = await owned(t);
  const run = expression => evaluate(ui, expression);
  const until = async expression => {
    for (let i = 0; i < 120; i++) {
      if (await run(expression)) return;
      await delay(25);
    }
    assert.fail('Card unavailable: ' + expression);
  };
  async function request({ ref, address }, context) {
    const { pageId } = ref;
    assert.ok(ref.port);
    const emit = (event, item) => connection.emit('notification', { method: 'item/' + event,
      params: { threadId, turnId, item: { type: 'mcpToolCall', server: 'chrome_dedicated', ...item } } });
    emit('completed', { id: randomUUID(), tool: 'new_page', arguments: { isolatedContext: context, url: address },
      status: 'completed', result: { content: [], _meta: { 'codexBridge/page': ref } } });
    const args = { pageId, requestKey: randomUUID(), publicDocument: true };
    const item = { id: randomUUID(), tool: 'handoff_page', arguments: args };
    emit('started', { ...item, status: 'inProgress' });
    if (context === 'cancel') {
      await delay(6500);
      assert.equal((await sdk.receive({ epoch, threadId, waitMs: 0 })).structuredContent.pageRequest, undefined);
    }
    await one.call('handoff_page', { ...args, pageId: B.ref.pageId }, true);
    const waiting = one.call('handoff_page', args);
    // A card assertion can abort the fixture before finish() joins the relay.
    void waiting.catch(() => {});
    let target;
    for (let i = 0; i < 100 && !target; i++) {
      await delay(150);
      const read = await sdk.receive({ epoch, threadId, waitMs: 0 });
      assert.ok(!JSON.stringify(read).includes(ref.tag));
      target = read.structuredContent.pageRequest;
    }
    assert.equal(target?.tool, 'codex_page_card');
    for (const key of ['epoch', 'turnId', 'requestId']) {
      assert.ok((await card({ ...target.scope, [key]: randomUUID() })).isError);
    }
    const opening = context === 'a' ? await sdk.open(scope) : await card(target.scope);
    if (context === 'a') assert.equal(opening.structuredContent.pageRequest, target.scope.requestId);
    else {
      assert.equal(opening.structuredContent.state, 'waiting');
      assert.ok(!opening._meta[meta].frame);
      assert.ok((await card(target.scope)).isError);
    }
    return { opening, async finish() {
      const result = await waiting;
      emit('completed', { ...item, status: 'completed', result });
      await one.call('handoff_page', args, true);
      return JSON.parse(result.content[0].text);
    } };
  }
  const d = 'local.box.contentDocument';
  for (const mobile of [true, false]) {
    const width = mobile ? 390 : 1000;
    await loadHost(ui, width, mobile);
    const page = mobile ? A : await create('desktop');
    const ratio = await evaluate(page.tab, 'devicePixelRatio');
    assert.equal(ratio, 1.5);
    const { opening, finish } = await request(page, mobile ? 'a' : 'desktop');
    const pageId = page.ref.pageId;
    await one.call('take_snapshot', { pageId }, true);
    await toggle(two, b2);
    assert.equal(await shown(B.tab), mobile);
    await run('(' + host + ')(' + JSON.stringify(mobile ? progress : html) + ',' + JSON.stringify(opening) + ')');
    async function pump(name) {
      await until('local.queue.length===1');
      const msg = await run('local.queue.shift()');
      assert.equal(msg.params.name, name);
      const result = await call(name, msg.params.arguments);
      assert.ok(!result.isError, name);
      await run('local.send(' + JSON.stringify({ id: msg.id, result }) + ')');
      await delay(120);
    }
    if (mobile) await pump('codex_progress_read');
    const press = async (id, action, frame, index) => {
      const el = d + '.getElementById("' + id + '")';
      await until(el + ' && !' + el + '.hidden' + (frame ? ' && ' + el + '.naturalWidth>0' : ''));
      const rect = await run(el + '.getBoundingClientRect().toJSON()');
      const [left, top, w, h] = frame?.controls[index] ?? [0,0,1,1];
      const pos = { x: rect.left + rect.width * (left + w/2) / (frame?.width ?? 1),
        y: rect.top + rect.height * (top + h/2) / (frame?.height ?? 1) };
      await run('window.hit=null;' + d + '.addEventListener("click", e => {window.hit=[e.isTrusted,e.pointerType,e.target.id]}, {capture:true,once:true})');
      if (mobile) {
        await ui.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pos] });
        await ui.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        for (const type of ['mousePressed','mouseReleased']) await ui.send('Input.dispatchMouseEvent',
          { ...pos, type, button: 'left', clickCount: 1 });
      }
      if (mobile && action === 'take') await pump('codex_page_card');
      await until('local.queue.length===1');
      const message = await run('local.queue.shift()');
      assert.equal(message.params.name, 'codex_page_action');
      const args = message.params.arguments;
      assert.equal(args.action, action);
      assert.deepEqual(await run('window.hit'), [true, mobile ? 'touch' : 'mouse', id]);
      if (frame) {
        assert.ok(Math.abs(args.x - left - w/2) < 3 && Math.abs(args.y - top - h/2) < 3);
      }
      assert.ok((await act({ ...args, ticket: 'a'.repeat(43) })).isError);
      assert.ok((await act({ ...args, expectedAdmissionGeneration: 'wrong' })).isError);
      const reply = await act(args);
      assert.ok(!reply.isError, action);
      assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
      assert.deepEqual(Object.keys(reply.structuredContent), ['state']);
      assert.ok((await act(args)).isError);
      await run('local.send(' + JSON.stringify({ id: message.id, result: reply }) + ')');
      return reply._meta?.[meta].frame;
    };
    const initial = await press('take', 'take');
    assert.equal(await shown(page.tab), false);
    const capture = async ({ width, height }) => (await page.tab.send('Page.captureScreenshot', { format: 'png',
      fromSurface: true, clip: { x: 0, y: 0, width, height, scale: 1 } })).data;
    const observed = await capture(initial);
    assert.ok(initial.data === observed, 'independent capture mismatch');
    assert.equal(Buffer.from(observed, 'base64').readUInt32BE(16), Math.round(initial.width * ratio));
    let previous = initial;
    assert.equal(previous.controls.length, 4);
    for (const index of [1,0,2,3]) {
      const changed = await press('shot', 'select', previous, index);
      const verify = await capture(changed);
      assert.ok(previous.data !== changed.data, 'frame unchanged after control ' + index);
      assert.ok(changed.data === verify, 'independent frame mismatch after control ' + index);
      previous = changed;
    }
    await press('release', 'return');
    await until('!' + d + '.getElementById("shot")?.hasAttribute("src")');
    const result = await finish();
    assert.equal(result.outcome, 'changed');
    assert.equal(result.confirmed, 4);
    assert.equal(result.reason, 'return');
    const text = await snap(one, pageId);
    assert.ok(text.includes('Visible') && text.includes('Second panel') && text.includes('checked'));
    console.log('real card', mobile ? 'progress' : 'standalone', width, result.confirmed, 'returned, original owner verified; sibling writable');
  }
  const query = await create('query', url + '?view=list');
  assert.equal(query.ref.port, undefined);
  await one.call('handoff_page', { pageId: query.ref.pageId, requestKey: randomUUID(), publicDocument: true }, true);
  for (const mode of ['form', 'script', 'stale', 'outside']) {
    const page = await create(mode, ['form', 'script'].includes(mode) ? new URL('/' + mode, url).href : url);
    const { opening, finish } = await request(page, mode);
    const action = (result, name, point) => {
      const { ticket, scope } = result._meta[meta];
      return act({ ...scope, ticket, action: name, ...point });
    };
    const taken = await action(opening, 'take');
    if (mode === 'form' || mode === 'script') {
      assert.ok(taken.isError && !taken._meta);
    } else {
      const [x,y] = taken._meta[meta].frame.controls[0];
      if (mode === 'stale') await evaluate(page.tab, 'document.title="Changed"');
      const point = mode === 'outside' ? { x: 0, y: 0 } : { x: Math.floor(x+8), y: Math.floor(y+8) };
      assert.ok((await action(taken, 'select', point)).isError);
      assert.equal(await shown(page.tab), false);
    }
    const result = await finish();
    assert.equal(result.confirmed, 0);
    assert.equal(result.reason, 'unavailable');
  }
  for (const mode of ['cancel', 'reload', 'expired', 'disconnect']) {
    const page = await create(mode);
    const { opening, finish } = await request(page, mode);
    const { ticket, scope: route } = opening._meta[meta];
    if (mode === 'cancel') assert.equal((await act({ ...route, ticket, action: mode })).structuredContent.state, 'cancelled');
    if (mode === 'reload') {
      await page.tab.send('Page.reload');
      await delay(200);
      assert.ok((await act({ ...route, ticket, action: 'take' })).isError);
    }
    if (mode === 'disconnect') connection.emit('disconnected', 'test');
    const started = Date.now();
    const result = await finish();
    assert.equal(result.outcome, 'unchanged');
    console.log('release', mode, result.reason);
    assert.equal(result.reason, mode === 'reload' ? 'unavailable' : mode === 'disconnect' ? 'disconnected' : mode);
    if (mode === 'expired') {
      assert.ok((await act({ ...route, ticket, action: 'take' })).isError);
    } else assert.ok(Date.now() - started < 5000);
    await snap(one, page.ref.pageId);
  }
}
