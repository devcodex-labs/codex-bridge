import { randomBytes, randomUUID } from 'node:crypto';
import { on } from 'node:events';
import path from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { LauncherError } from './config.mjs';
import { readState, replaceState, writeExclusive } from './state.mjs';

const idPattern = /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const valid = (id, key) => typeof id === 'string' && idPattern.test(id) &&
  typeof key === 'string' && key.length > 0 && key.length <= 4096 && !/[\s\u0000-\u001f\u007f]/u.test(key);
const credentialFile = instance => path.join(instance.directory, 'tunnel.local.json');
const tokenFile = instance => path.join(instance.directory, 'bridge-token');

async function readRuntimeKey(input, output) {
  if (input.readableEnded || input.destroyed) throw new LauncherError('configuration-cancelled');
  const characters = [];
  const wasRaw = input.isRaw;
  const cancel = new AbortController();
  const interrupt = () => cancel.abort();
  let pasting = false;
  emitKeypressEvents(input);
  const keys = on(input, 'keypress', { signal: cancel.signal, close: ['end', 'close'] });
  process.once('SIGINT', interrupt);
  try {
    input.setRawMode(true);
    if (!input.isRaw) throw new LauncherError('credentials-input-failed');
    output.write('Runtime Key: ');
    input.resume();
    for await (const [character, { name, ctrl, meta }] of keys) {
      if (ctrl && (name === 'c' || name === 'd')) break;
      if (ctrl || meta) continue;
      if (name === 'paste-start' || name === 'paste-end') {
        pasting = name === 'paste-start';
      } else if (!pasting && (name === 'return' || name === 'enter')) {
        return characters.join('');
      } else if (!pasting && name === 'backspace') {
        if (characters.pop() !== undefined) output.write('\b \b');
      } else if (character && (pasting || character >= ' ' || name === 'tab')) {
        characters.push(character);
        output.write('*');
      }
    }
  } catch {
    if (!cancel.signal.aborted) throw new LauncherError('credentials-input-failed');
  } finally {
    input.pause();
    await keys.return();
    process.off('SIGINT', interrupt);
    if (input.isRaw !== wasRaw) input.setRawMode(wasRaw);
    output.write('\n');
  }
  throw new LauncherError('configuration-cancelled');
}

export async function collectCredentials({ input = process.stdin, output = process.stderr, env = process.env } = {}) {
  const id = env.CONTROL_PLANE_TUNNEL_ID;
  const key = env.CONTROL_PLANE_API_KEY;
  if (id !== undefined || key !== undefined) {
    if (!valid(id, key)) throw new LauncherError('credentials-invalid', 'Supply the complete Tunnel ID and Runtime Key pair');
    return { id, key };
  }
  if (!input.isTTY || !output.isTTY) throw new LauncherError('credentials-required', 'Use a local terminal or supply both Tunnel environment variables to configure');
  const confirmations = createInterface({ input, output });
  const cancel = new AbortController();
  confirmations.once('close', () => cancel.abort());
  try {
    const answer = await confirmations.question('Confirm use of a dedicated Tunnel or that every other Runtime on this Tunnel has stopped. Type yes to continue: ', { signal: cancel.signal });
    if (answer !== 'yes') throw new LauncherError('configuration-cancelled');
    const selected = (await confirmations.question('Tunnel ID: ', { signal: cancel.signal })).trim();
    if (!idPattern.test(selected)) throw new LauncherError('credentials-invalid', 'Check the Tunnel ID format');
    confirmations.close();
    const secret = await readRuntimeKey(input, output);
    if (!valid(selected, secret)) throw new LauncherError('credentials-invalid', 'Check the Runtime Key format');
    return { id: selected, key: secret };
  } catch (error) {
    if (cancel.signal.aborted && error.name === 'AbortError') throw new LauncherError('configuration-cancelled');
    throw error;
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
