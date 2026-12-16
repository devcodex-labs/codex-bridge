// Disposable child only. Substitute the Windows registration and installed-package
// location, never the gate, browser connection, CDP identity or MCP responses.
import childProcess from 'node:child_process';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { managedTabs } from '../../scripts/managed-tabs.mjs';
import { pageRequests } from '../../scripts/page-request.mjs';

// Only the forked two-peer fixture needs a handle on the real lease manager.
let tabs;
if (process.send) {
  const factory = { managedTabs(directory) {
    if (directory !== process.cwd() || tabs) throw new Error('Unexpected tab owner');
    return tabs = managedTabs(directory);
  } };
  mock.module('../../scripts/managed-tabs.mjs', { namedExports: factory });
}
const { runManagedChrome } = await import('../../scripts/managed-chrome.mjs');

const spawn = childProcess.spawn;
const bin = join(process.cwd(), 'node_modules', 'chrome-devtools-mcp', 'chrome-devtools-mcp.js');
childProcess.spawn = (command, args, options) => {
  if (command !== process.execPath || args[0] !== bin) throw new Error('Unexpected child');
  return spawn(command, [process.env.CHROME_DEVTOOLS_MCP_TEST_BIN, ...args.slice(1)], options);
};
const execFile = childProcess.execFile;
childProcess.execFile = (_, args, options, complete) => {
  if (args.includes('-Command')) return execFile(_, args, options, complete);
  if (args.at(-1) !== 'status') throw new Error('Unexpected Windows action');
  setImmediate(() => complete(null, JSON.stringify({ state: 'ready', pid: 81, birth: '11', ownerPid: 71 }), ''));
  return { stdin: new PassThrough() };
};
syncBuiltinESMExports();

const held = new Map();
process.on('message', async ({ action, ref, id }) => {
  let ok = false;
  try {
    if (action === 'pause') {
      held.set(id, await tabs.pause(ref));
      ok = true;
    }
    if (action === 'release') ok = held.get(id).release();
    if (action === 'current') ok = await held.get(id).current();
    if (action === 'expire') {
      const clock = Date.now;
      Date.now = () => clock() + 61000;
      try { ok = !await held.get(id).current(); } finally { Date.now = clock; }
    }
  } catch { ok = false; }
  process.send(ok);
});
process.on('disconnect', () => process.stdin.destroy());
process.exitCode = await runManagedChrome('mcp', { configPath: join(process.cwd(), 'managed-chrome.json') }, pageRequests);
process.disconnect?.();
