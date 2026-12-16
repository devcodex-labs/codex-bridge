import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readDeployment } from '../../src/deployment.mjs';
import { buildMcp } from '../../src/mcp.mjs';
import { openTrial } from '../../src/visual-trial.mjs';

export const deployment = await readDeployment();
export const click = 'codex_visual_trial_click', open = 'codex_visual_trial', key = 'codexBridge/visualTrial';
const deviceId = 'b'.repeat(64);
export const makeBridge = () => ({ epoch: 'fixture', deviceId, connection: Object.assign(new EventEmitter(), { state: 'ready' }),
  browserApprovals: true, protocol: { supportsUserInput: true }, userInputCard() {} });

export async function clientFor(t, bridge, trial) {
  const server = buildMcp(bridge, undefined, deployment.approvalHtml, deployment.progressHtml,
    () => {}, { deviceId }, deployment.admissionsHtml, { discover() {}, read() {}, save() {} }, trial);
  const client = new Client({ name: 'local-fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

export async function setup(t, { before, after, real } = {}) {
  const bridge = makeBridge(), lines = new EventEmitter();
  const f = { bridge, lines, clicks: 0, closed: 0, time: Date.now(), current: bridge };
  const output = { isTTY: true, write(text) {
    const match = / (\d{12})\n$/.exec(text);
    if (match) f.secret = match[1];
    else f.status = text;
  } };
  f.trial = await openTrial({ bridge, lines, current: () => f.current, html: deployment.trialHtml, output,
    ...(real ? { launch: async () => real } : { now: () => f.time,
      launch: async () => ({ signal: new AbortController().signal, close() { f.closed++; } }),
      prepare: async () => ({
        async image(n) { if (n !== f.clicks) throw Error('count'); return 'private-pixels-' + n; },
        async activate(point, deadline, consume) { await before?.(f); consume(); f.clicks++; await after?.(f); }
      }) }) });
  t.after(() => f.trial.stop());
  const { id, frame, expires } = f.trial.read(bridge).snapshot;
  f.sign = (action = 'click', x = 160, y = 90) => ({ id, frame, x, y, action,
    proof: createHmac('sha256', f.secret).update(JSON.stringify(['visual-v1', id, frame, expires, action, x, y])).digest('hex') });
  return f;
}
