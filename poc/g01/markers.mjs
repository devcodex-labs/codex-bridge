import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const challengePattern = /^[a-f0-9]{32}$/;
export const markerIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// A fresh, process-local temporary directory. No caller-supplied path or file content.
export async function createMarkerStore() {
  const directory = await mkdtemp(join(tmpdir(), 'codex-bridge-g01-'));
  const created = new Set();
  let reserved = 0;
  return {
    directory,
    async create(challenge) {
      if (typeof challenge !== 'string' || !challengePattern.test(challenge)) {
        throw new Error('Invalid challenge: expected 32 lowercase hex characters.');
      }
      if (created.size + reserved >= 10) throw new Error('Marker limit reached.');
      reserved++;
      try {
        const id = randomUUID();
        const record = { id, challenge, createdAt: new Date().toISOString() };
        await writeFile(join(directory, `${id}.json`), JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
        created.add(id);
        return record;
      } finally {
        reserved--;
      }
    },
    async read(id) {
      if (typeof id !== 'string' || !markerIdPattern.test(id) || !created.has(id)) {
        throw new Error('Unknown marker in this POC process.');
      }
      return JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8'));
    }
  };
}
