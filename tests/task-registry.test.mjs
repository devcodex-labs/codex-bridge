import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, chmod, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBoundary } from '../src/boundary.mjs';
import { createSanitizer } from '../src/bridge.mjs';
import { buildMcp } from '../src/mcp.mjs';
import { createTaskRegistry } from '../src/task-registry.mjs';

const windows = process.platform === 'win32';
const exec = promisify(execFile);
const fixtureEpoch = randomUUID();

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(windows ? tmpdir() : homedir(), 'bridge-registry-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data'), cwd = path.join(root, 'work'), other = path.join(root, 'other');
  await Promise.all([dataRoot, cwd, other].map(p => mkdir(p, { mode: 0o700 })));
  const dir = path.join(dataRoot, 'task-registry');
  const file = path.join(dir, 'bindings.json');
  const secret = randomBytes(32).toString('base64url');
  const boundary = await createBoundary({ allowedRoots: [cwd, other], nativeFields: new Map() });
  const registry = createTaskRegistry({ dataRoot, directory: boundary.directory, sanitize: createSanitizer([secret]) });
  const key = { projectId: 'example/project', taskKey: 'task-a', cwd };
  const args = { ...key, action: 'bind', threadId: randomUUID(), expectedEpoch: fixtureEpoch };
  const admitted = new Set([args.threadId]);
  function assertAdmission({ threadId, cwd, expectedEpoch }) {
    if (!admitted.has(threadId) || cwd !== key.cwd || expectedEpoch !== fixtureEpoch) {
      throw new Error('Fixture Thread is not admitted');
    }
  }
  return { dataRoot, cwd, other, dir, file, secret, registry, key, args, admitted, assertAdmission,
    apply: (params, authorize = assertAdmission) => registry(params, authorize) };
}

test('task registry is create-only, idempotent, cwd-scoped and project-scoped', async t => {
  const f = await fixture(t);
  const lookup = { ...f.key, action: 'lookup' };
  assert.deepEqual(await f.apply(lookup), { state: 'notFound' });
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
  const relatedThreadIds = [randomUUID()], lastTurnId = randomUUID();
  const bound = await f.apply({ ...f.args, relatedThreadIds, lastTurnId, status: 'active' });
  assert.equal(bound.state, 'bound');
  assert.equal(bound.binding.lastTurnId, lastTurnId);
  assert.deepEqual(bound.binding.relatedThreadIds, relatedThreadIds);
  assert.equal(bound.binding.revision, 1);
  const bytes = await readFile(f.file);
  assert.deepEqual(await f.apply({ ...f.args, status: 'blocked' }), { state: 'existing', binding: bound.binding });
  const otherThread = randomUUID();
  f.admitted.add(otherThread);
  assert.deepEqual(await f.apply({ ...f.args, threadId: otherThread }), { state: 'conflict', reason: 'thread-mismatch' });
  assert.deepEqual(await f.apply({ ...lookup, cwd: f.other }), { state: 'conflict', reason: 'cwd-mismatch' });
  assert.deepEqual(await f.apply({ ...lookup, projectId: 'example/wrong' }), { state: 'conflict', reason: 'project-mismatch' });
  assert.deepEqual(await f.apply({ ...lookup, cwd: path.dirname(f.cwd) }), { state: 'conflict', reason: 'cwd-not-authorized' });
  assert.deepEqual(await readFile(f.file), bytes);
});

test('task registry updates by Thread and revision, and archive retains the binding', async t => {
  const f = await fixture(t);
  const bound = await f.apply(f.args);
  const lastTurnId = randomUUID();
  const change = { ...f.key, action: 'update', threadId: f.args.threadId, expectedRevision: 1, lastTurnId, status: 'active' };
  assert.deepEqual(await f.apply({ ...change, threadId: randomUUID() }), { state: 'conflict', reason: 'thread-mismatch' });
  assert.deepEqual(await f.apply({ ...change, expectedRevision: 2 }), { state: 'conflict', reason: 'revision-mismatch' });
  const updated = await f.apply(change);
  assert.equal(updated.binding.revision, 2);
  assert.equal(updated.binding.lastTurnId, lastTurnId);
  assert.equal(updated.binding.createdAt, bound.binding.createdAt);
  assert.deepEqual(await f.apply(change), { state: 'conflict', reason: 'revision-mismatch' });
  const archived = await f.apply({ ...f.key, action: 'archive', threadId: f.args.threadId, expectedRevision: 2 });
  assert.equal(archived.binding.revision, 3);
  assert.equal(archived.binding.status, 'archived');
  assert.equal(archived.binding.archivedAt, archived.binding.updatedAt);
  assert.deepEqual(await f.apply({ ...f.key, action: 'lookup' }), { state: 'found', binding: archived.binding });
  assert.deepEqual(await f.apply({ ...change, expectedRevision: 3 }), archived);
  assert.deepEqual(await f.apply(f.args), { state: 'existing', binding: archived.binding });
});

test('concurrent processes bind once and a new process reads the persisted winner', async t => {
  const f = await fixture(t);
  const module = new URL('../src/task-registry.mjs', import.meta.url).href;
  async function child(args) {
    const snippet = 'import { createTaskRegistry } from ' + JSON.stringify(module) + ';' +
      'const apply = createTaskRegistry({dataRoot:' + JSON.stringify(f.dataRoot) + ',directory: async x => x,sanitize:x => x});' +
      'console.log(JSON.stringify(await apply(' + JSON.stringify(args) + ', () => {})));';
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', snippet], { timeout: 18000 });
    return JSON.parse(stdout);
  }
  const results = await Promise.all([child(f.args), child({ ...f.args, threadId: randomUUID() })]);
  assert.deepEqual(results.map(row => row.state).sort(), ['bound', 'conflict']);
  const winner = results.find(row => row.state === 'bound').binding;
  assert.deepEqual(await child({ ...f.key, action: 'lookup' }), { state: 'found', binding: winner });
});

test('task registry rejects redirected paths, linked files, or unsafe permissions', async t => {
  const f = await fixture(t);
  const lookup = { ...f.key, action: 'lookup' };
  await symlink(f.other, f.dir, windows ? 'junction' : 'dir');
  await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
  await assert.rejects(f.apply(f.args), { code: 'registryUnavailable' });
  await assert.rejects(access(path.join(f.other, 'bindings.json')), { code: 'ENOENT' });
  await rm(f.dir);
  await f.apply(f.args);
  const outside = path.join(f.other, 'hardlink');
  await link(f.file, outside);
  await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
  await rm(outside);
  if (!windows) {
    assert.equal((await stat(f.file)).mode & 0o777, 0o600);
    assert.equal((await stat(f.dir)).mode & 0o777, 0o700);
    await chmod(f.file, 0o644);
    await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
    await rm(f.file);
    await writeFile(outside, '{}', { mode: 0o600 });
    await symlink(outside, f.file);
    await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
  }
});

test('MCP exposes one registry schema, requires admission for bind, and keeps secrets out of storage and errors', async t => {
  const f = await fixture(t);
  const [frontend, backend] = InMemoryTransport.createLinkedPair();
  const server = buildMcp({ assertTaskRegistryAdmission: f.assertAdmission }, undefined, undefined, undefined, f.registry);
  const client = new Client({ name: 'registry-fixture', version: '0.0.0' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(backend);
  await client.connect(frontend);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.filter(tool => tool.name.includes('task_registry')).map(tool => tool.name), ['codex_task_registry']);
  const registryTool = tools.find(tool => tool.name === 'codex_task_registry');
  assert.deepEqual(registryTool.inputSchema.properties.action.enum, ['lookup', 'bind', 'update', 'archive']);
  assert.equal(registryTool.inputSchema.additionalProperties, false);
  assert.match(client.getInstructions(), /Only lookup notFound permits thread\/start/);
  assert.match(tools.find(tool => tool.name === 'codex_call').description, /never fall through to thread\/start/);
  const call = args => client.callTool({ name: 'codex_task_registry', arguments: args });
  const denied = await call({ ...f.args, threadId: randomUUID() });
  assert.equal(denied.isError, true);
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
  for (const args of [{ ...f.args, taskKey: f.secret }, { ...f.args, [f.secret]: f.secret },
    { ...f.args, taskKey: '../outside' }, { ...f.args, requestKey: f.secret }]) {
    const result = await call(args);
    assert.equal(result.isError, true);
    assert.equal(JSON.stringify(result).includes(f.secret), false);
  }
  assert.equal((await call(f.args)).structuredContent.state, 'bound');
  const stored = await readFile(f.file, 'utf8');
  assert.equal(stored.includes(f.secret), false);
  assert.doesNotMatch(stored, /expectedEpoch|requestKey/);
  await writeFile(f.file, '{"version":1,"records":[{"extra":' + JSON.stringify(f.secret) + '}]}');
  const corrupt = await call({ ...f.key, action: 'lookup' });
  assert.equal(corrupt.structuredContent.error.code, 'registryUnavailable');
  assert.equal(JSON.stringify(corrupt).includes(f.secret), false);
  await writeFile(f.file, 'false');
  assert.equal((await call({ ...f.key, action: 'lookup' })).structuredContent.error.code, 'registryUnavailable');
});
