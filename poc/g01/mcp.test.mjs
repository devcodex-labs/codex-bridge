import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startPoc } from './server.mjs';

test('HTTP auth, native MCP discovery, explicit write and real disk readback', async t => {
  const token = randomBytes(32).toString('base64url');
  const s = await startPoc({ token, port: 0 });
  const client = new Client({ name: 'g01-test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    await new Promise(resolve => s.http.close(resolve));
    await rm(s.directory, { recursive: true, force: true });
  });
  assert.equal((await fetch(s.url, { method: 'POST' })).status, 401);
  await client.connect(new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: { 'x-g01-token': token } } }));
  const { tools } = await client.listTools();
  assert.equal(tools.find(x => x.name === 'g01_write_marker')?.annotations?.readOnlyHint, false);
  assert.equal(tools.find(x => x.name === 'g01_read_marker')?.annotations?.readOnlyHint, true);
  const challenge = randomBytes(16).toString('hex');
  const write = await client.callTool({ name: 'g01_write_marker', arguments: { challenge } });
  assert.equal(write.isError ?? false, false);
  const record = write.structuredContent;
  assert.equal(record.challenge, challenge);
  assert.deepEqual(JSON.parse(await readFile(join(s.directory, `${record.id}.json`), 'utf8')), record);
  const read = await client.callTool({ name: 'g01_read_marker', arguments: { id: record.id } });
  assert.deepEqual(read.structuredContent, record);
});
