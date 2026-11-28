import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createMarkerStore } from './markers.mjs';

const challenge = '0123456789abcdef0123456789abcdef';

test('creates real file, returns record, and reads it from disk', async t => {
  const s = await createMarkerStore();
  t.after(() => rm(s.directory, { recursive: true, force: true }));
  const a = await s.create(challenge);
  const b = await s.create(challenge);
  assert.notEqual(a.id, b.id);
  assert.equal(a.challenge, challenge);
  assert.deepEqual(JSON.parse(await readFile(join(s.directory, `${a.id}.json`), 'utf8')), a);
  assert.deepEqual(await s.read(a.id), a);
});

test('rejects invalid challenge, traversal, unknown and other-process markers', async t => {
  const s = await createMarkerStore(), other = await createMarkerStore();
  t.after(() => Promise.all([s, other].map(x => rm(x.directory, { recursive: true, force: true }))));
  await assert.rejects(s.create('../secret'), /Invalid challenge/);
  await assert.rejects(s.read('../secret'), /Unknown marker/);
  const a = await other.create(challenge);
  await assert.rejects(s.read(a.id), /Unknown marker/);
  assert.deepEqual(await readdir(s.directory), []);
});

test('bounds concurrent writes to ten markers', async t => {
  const s = await createMarkerStore();
  t.after(() => rm(s.directory, { recursive: true, force: true }));
  const outcomes = await Promise.allSettled(Array.from({ length: 12 }, () => s.create(challenge)));
  assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 10);
  assert.equal(outcomes.filter(x => x.status === 'rejected').length, 2);
  assert.equal((await readdir(s.directory)).length, 10);
});
