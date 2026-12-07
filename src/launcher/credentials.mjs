import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { LauncherError } from './config.mjs';
import { readState, replaceState, writeExclusive } from './state.mjs';

const idPattern = /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const valid = (id, key) => typeof id === 'string' && idPattern.test(id) &&
  typeof key === 'string' && key.length > 0 && key.length <= 4096 && !/[\s\u0000-\u001f\u007f]/u.test(key);
const credentialFile = instance => path.join(instance.directory, 'tunnel.local.json');
const tokenFile = instance => path.join(instance.directory, 'bridge-token');

export async function collectCredentials() {
  const id = process.env.CONTROL_PLANE_TUNNEL_ID;
  const key = process.env.CONTROL_PLANE_API_KEY;
  if (id !== undefined || key !== undefined) {
    if (!valid(id, key)) throw new LauncherError('credentials-invalid', 'Supply the complete Tunnel ID and Runtime Key pair');
    return { id, key };
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new LauncherError('credentials-required', 'Use a local terminal or supply both Tunnel environment variables to configure');
  const confirmations = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await confirmations.question('Confirm use of a dedicated Tunnel or that every other Runtime on this Tunnel has stopped. Type yes to continue: ');
    if (answer !== 'yes') throw new LauncherError('configuration-cancelled');
    const selected = (await confirmations.question('Tunnel ID: ')).trim();
    if (!idPattern.test(selected)) throw new LauncherError('credentials-invalid', 'Check the Tunnel ID format');
    confirmations.close();
    const silent = new Writable({ write(chunk, encoding, callback) { callback(); } });
    const hidden = createInterface({ input: process.stdin, output: silent, terminal: true });
    const cancel = new AbortController();
    hidden.once('SIGINT', () => cancel.abort());
    hidden.once('close', () => cancel.abort());
    process.stderr.write('Runtime Key (hidden): ');
    let secret;
    try { secret = await hidden.question('', { signal: cancel.signal }); } finally {
      hidden.close();
      process.stderr.write('\n');
    }
    if (!valid(selected, secret)) throw new LauncherError('credentials-invalid', 'Check the Runtime Key format');
    return { id: selected, key: secret };
  } finally {
    confirmations.close();
  }
}

export async function savedCredentials(instance, platform, optional = false) {
  const stored = await readState(credentialFile(instance), { optional: true });
  if (stored === null) {
    if (optional) return null;
    throw new LauncherError('credentials-required', 'Run configure for this instance');
  }
  try {
    const record = await platform.unprotect(stored);
    if (record.instanceId !== instance.instanceId || !valid(record.id, record.key) ||
        typeof record.transaction !== 'string') throw new Error();
    return record;
  } catch {
    throw new LauncherError('credentials-unreadable');
  }
}

export async function savedToken(instance, platform, create = false) {
  let stored = await readState(tokenFile(instance), { optional: true });
  if (stored === null && create) {
    const generated = { instanceId: instance.instanceId, token: randomBytes(32).toString('base64url') };
    stored = await platform.protect(generated);
    await writeExclusive(tokenFile(instance), stored);
  }
  if (stored === null) throw new LauncherError('credentials-required');
  const { token, instanceId } = await platform.unprotect(stored);
  if (instanceId !== instance.instanceId || !tokenPattern.test(token)) throw new LauncherError('credentials-unreadable');
  return token;
}

export async function commitCredentials(instance, platform, candidate, previous) {
  const transaction = randomUUID();
  const protectedValue = await platform.protect({ ...candidate, instanceId: instance.instanceId, transaction });
  try {
    await replaceState(credentialFile(instance), protectedValue);
  } catch {
    const result = await savedCredentials(instance, platform, true).catch(() => undefined);
    if (result?.transaction === transaction) return;
    if (result !== undefined && (result?.transaction ?? null) === (previous?.transaction ?? null)) {
      throw new LauncherError('credentials-not-committed');
    }
    throw new LauncherError('credential-commit-unknown', 'Verify the persisted credentials before retrying');
  }
}
