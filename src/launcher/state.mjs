import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { LauncherError } from './config.mjs';

const posix = process.platform !== 'win32';
export const runPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const instancePattern = /^[0-9a-f]{64}$/;

async function verifyDirectory(directory, privateFrom) {
  const parent = path.dirname(directory);
  const relative = path.relative(privateFrom, directory);
  const privateDirectory = !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
  const info = await lstat(directory);
  if (!info.isDirectory() || path.relative(directory, await realpath(directory)) || (posix && (
    (info.uid !== 0 && info.uid !== process.getuid()) || (info.mode & 0o022) ||
    (privateDirectory && (info.uid !== process.getuid() || (info.mode & 0o077)))))) {
    throw new LauncherError('unsafe-state-directory');
  }
  if (parent !== directory) await verifyDirectory(parent, privateFrom);
}

export async function stateDirectory(directory, root, create = false) {
  if (create) {
    try {
      await verifyDirectory(path.dirname(directory), root);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await stateDirectory(path.dirname(directory), root, true);
    }
    await mkdir(directory, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  try { await verifyDirectory(directory, root); } catch (error) {
    if (!create && error.code === 'ENOENT') return false;
    throw error;
  }
  return true;
}

function verifyFile(info) {
  if (!info.isFile() || info.nlink !== 1 ||
      (posix && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new LauncherError('unsafe-state-file');
  }
}

export async function readState(file, { optional = false, limit = 65536, json = true, bytes = false } = {}) {
  let handle;
  try {
    verifyFile(await lstat(file));
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    verifyFile(info);
    if (info.size > limit) throw new LauncherError('unsafe-state-file');
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== info.size) throw new LauncherError('unsafe-state-file');
    if (bytes) return data.subarray(0, bytesRead);
    const content = data.subarray(0, bytesRead).toString('utf8');
    if (!json) return content;
    const value = JSON.parse(content);
    if (value === null) throw new LauncherError('unsafe-state-file');
    return value;
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function writeExclusive(file, value) {
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value) + '\n');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function replaceState(file, value) {
  const temporary = path.join(path.dirname(file), '.new-' + randomUUID());
  try {
    const previous = await lstat(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (previous) verifyFile(previous);
    await writeExclusive(temporary, value);
    await rename(temporary, file);
    if (posix) {
      const dir = await open(path.dirname(file), 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
  } finally {
    await unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

export function runDirectory(instance, runId) {
  if (!runPattern.test(runId)) throw new LauncherError('owner-unknown');
  return path.join(instance.directory, 'runs', runId);
}

export async function readLifecycle(instance) {
  const record = await readState(path.join(instance.directory, 'lifecycle.json'), { optional: true });
  if (record && (record.instanceId !== instance.instanceId || !runPattern.test(record.runId) ||
      !['foreground', 'manual', 'autostart', 'configure'].includes(record.mode) ||
      !['starting', 'configuring', 'active', 'stopping', 'stopped', 'failed'].includes(record.phase))) {
    throw new LauncherError('owner-unknown');
  }
  return record;
}
