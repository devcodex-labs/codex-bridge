import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { LauncherError } from '../config.mjs';

export const run = promisify(execFile);

export function checkedPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

export function sameProcess(left, right) {
  return !!left && !!right && left.pid === right.pid && left.birth === right.birth &&
    left.user === right.user && left.image === right.image;
}

export function waitChild(child) {
  return new Promise(resolve => {
    child.once('error', () => resolve({ code: null, signal: null }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

export async function portFree(port) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  }).catch(() => { throw new LauncherError('port-conflict'); });
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

export async function checkLockFile(file) {
  const info = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (info && (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' &&
      (info.uid !== process.getuid() || (info.mode & 0o077))))) throw new LauncherError('unsafe-state-file');
}

export async function runEditor(file, args, { detached = false } = {}) {
  const child = spawn(file, args, { detached, shell: false, stdio: detached ? 'ignore' : 'inherit' });
  const result = waitChild(child);
  if (detached) {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    }).catch(() => { throw new LauncherError('editor-start-failed'); });
    child.unref();
  } else if ((await result).code !== 0) throw new LauncherError('editor-failed');
}
