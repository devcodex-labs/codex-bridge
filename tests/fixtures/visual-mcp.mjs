import { managedToolGate } from '../../scripts/managed-chrome.mjs';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { owned, disclosureFor } from './visual-browser.mjs';

export async function checkInstalled(t, { sdk, scope, connection }) {
  const browser = await owned(t);
  const client = new Client({ name: 'isolated', version: '1' });
  const entry = process.env.CHROME_DEVTOOLS_MCP_TEST_BIN;
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [entry, '--browserUrl=http://127.0.0.1:' + browser.port, '--no-usage-statistics', '--no-performance-crux',
      '--experimentalStructuredContent'],
    env: { CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1', TEMP: browser.dir, TMP: browser.dir,
      HOME: browser.dir, USERPROFILE: browser.dir, LOCALAPPDATA: browser.dir, APPDATA: browser.dir,
      NODE_DISABLE_COMPILE_CACHE: '1' }, cwd: browser.dir, stderr: 'ignore' });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    assert.ok(tools.find(t => t.name === 'take_snapshot').inputSchema.required.includes('pageId'));
    const markup = '<title>Notes</title><main><h1>Notes</h1><details><summary>Review</summary><p>Checked content</p></details></main>';
    const url = 'data:text/html;base64,' + Buffer.from('<!doctype html>' + markup).toString('base64');
    const gate = managedToolGate(false, true);
    const { threadId, turnId, epoch } = scope;
    let serial = 0;
    async function tool(name, args) {
      const id = ++serial;
      gate.admit(id, name, 'single-peer', args);
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, name);
      const pages = result.structuredContent?.pages;
      gate.settle({ id, result });
      assert.equal(result.structuredContent, undefined);
      // Synthetic App Server notification. Tool output above comes from the real stdio peer.
      const item = { type: 'mcpToolCall', id: 'browser-' + id, server: 'chrome_dedicated', tool: name,
        arguments: args, status: 'completed', result };
      connection.emit('notification', { method: 'item/completed', params: { threadId, turnId, item } });
      return { result, pages };
    }
    const create = async isolatedContext => {
      let pageId;
      const tab = await browser.newContextPage(async () => {
        const { pages, result } = await tool('new_page', { url, isolatedContext });
        const matches = pages.filter(row => row.isolatedContext === isolatedContext);
        assert.equal(matches.length, 1);
        pageId = matches[0].id;
        assert.ok(result._meta?.['codexBridge/page'], 'expected isolated page observation');
      });
      return { pageId, tab };
    };
    const other = await create('second');
    const task = await create('task');
    assert.notEqual(other.pageId, task.pageId);
    assert.notEqual(other.tab.targetId, task.tab.targetId);
    const snapshot = async ({ pageId }) => {
      const { result } = await tool('take_snapshot', { pageId });
      return result.content.some(part => part.text?.includes('Checked content'));
    };
    assert.equal(await snapshot(task), false);
    const view = await disclosureFor(task.tab, markup);
    const [x, y, w, h] = view.controls[0];
    await view.select({ x: Math.floor(x+w/2), y: Math.floor(y+h/2) }, Date.now()+5000, () => {});
    assert.equal(await snapshot(task), true);
    assert.equal(await snapshot(other), false);
    const inbox = (await sdk.receive({ threadId, epoch, detail: 'all', waitMs: 0 })).structuredContent;
    const observed = inbox.messages.map(r => r.message.params.item).filter(i => i?.type === 'mcpToolCall');
    assert.deepEqual(observed.map(i => i.pageObservation), ['created','created','sameTab','sameTab',undefined]);
    assert.ok(!JSON.stringify(inbox).includes('codexBridge/page') && !JSON.stringify(inbox).includes(url));
    // A navigation can leave a page ID unchanged. Only the fixture owns a document witness.
    const prior = (await task.tab.send('Page.getFrameTree')).frameTree.frame;
    await tool('navigate_page', { pageId: task.pageId, type: 'reload' });
    const next = (await task.tab.send('Page.getFrameTree')).frameTree.frame;
    assert.ok(next.id === prior.id && next.url === prior.url && next.loaderId !== prior.loaderId);
    await assert.rejects(view.image(true, () => {}));
    assert.equal(await snapshot(task), false);
    console.log('installed MCP', client.getServerVersion()?.version, 'same tab readback and sibling isolation verified');
  } finally { await client.close(); }
}
