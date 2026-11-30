import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { nativeExit, nativeFault } from './diagnostics.mjs';

const own = Object.hasOwn;
const integer = /^-?(?:0|[1-9]\d*)$/;
const minId = -(2n ** 63n), maxId = 2n ** 63n - 1n;
export function idKey(id) {
  if (typeof id === 'string') return `s:${id}`;
  const n = typeof id === 'number' && Number.isSafeInteger(id) ? String(id)
    : JSON.isRawJSON(id) ? id.rawJSON : null;
  if (n === null || !integer.test(n) || BigInt(n) < minId || BigInt(n) > maxId) {
    throw new Error('Invalid native request ID');
  }
  return `i:${BigInt(n)}`;
}
export function parseNative(text) {
  return JSON.parse(text, (_key, value, context) => {
    // Preserve original integer tokens, including native int64 IDs beyond JS precision.
    if (typeof value === 'number' && !Number.isSafeInteger(value) && integer.test(context?.source ?? '')) {
      return JSON.rawJSON(context.source);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid JSON number');
    return value;
  });
}
export function messageKind(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || JSON.isRawJSON(message)) throw new Error('Invalid native message');
  const { method } = message;
  const hasId = own(message, 'id'), hasMethod = own(message, 'method');
  const result = own(message, 'result'), error = own(message, 'error');
  if (hasId) idKey(message.id);
  if (hasMethod) {
    if (typeof method !== 'string' || !method || result || error) throw new Error('Invalid native method');
    return hasId ? 'request' : 'notification';
  }
  if (!hasId || result === error) throw new Error('Invalid native response');
  if (error && (!message.error || !Number.isSafeInteger(message.error.code) || typeof message.error.message !== 'string')) {
    throw new Error('Invalid native error');
  }
  return 'response';
}

class NativeFrameError extends Error {
  constructor(reason, message, frameBytes, frameLimitBytes) {
    super(message);
    Object.assign(this, { reason, frameBytes, frameLimitBytes });
  }
}

// A single bounded UTF-8 JSONL reader; never split a decoded multibyte character.
export class JsonlReader {
  #chunks = [];
  #size = 0;
  #ended = false;
  constructor(onMessage, maxFrameBytes = 4 * 1024 * 1024) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) throw new Error('Invalid frame limit');
    this.max = maxFrameBytes;
    this.onMessage = onMessage;
  }
  push(chunk) {
    if (this.#ended) throw new Error('Reader ended');
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let start = 0; start < bytes.length;) {
      const lf = bytes.indexOf(10, start);
      const end = lf < 0 ? bytes.length : lf;
      const part = bytes.subarray(start, end);
      this.#size += part.length;
      if (this.#size > this.max) throw new NativeFrameError('native-frame-too-large', 'Native frame too large', this.#size, this.max);
      if (part.length) this.#chunks.push(part);
      if (lf < 0) break;
      let line = Buffer.concat(this.#chunks, this.#size);
      this.#chunks = []; this.#size = 0;
      if (line.at(-1) === 13) line = line.subarray(0, -1);
      let message, kind;
      try {
        message = parseNative(new TextDecoder('utf-8', { fatal: true }).decode(line));
        kind = messageKind(message);
      } catch {
        throw new NativeFrameError('invalid-native-frame', 'Invalid native frame', line.length, this.max);
      }
      this.onMessage(message, kind);
      start = lf + 1;
    }
  }
  end() {
    this.#ended = true;
    if (this.#size) throw new NativeFrameError('truncated-native-frame', 'Truncated native frame at EOF', this.#size, this.max);
  }
}

export class NativeWriteSkipped extends Error {
  constructor() { super('Native write cancelled before dispatch'); }
}

export class NativeConnection extends EventEmitter {
  #pending = new Map();
  #tail = Promise.resolve();
  #queuedBytes = 0;
  #stopWrite;
  #state = 'new';
  #diagnostic = null;
  #processExited = false;
  #childExit = null;
  #childClosed = Promise.withResolvers();
  #openaiFormElicitation;
  constructor(child, { maxFrameBytes = 4 * 1024 * 1024, maxQueuedBytes = 8 * 1024 * 1024, maxPending = 256, openaiFormElicitation = false } = {}) {
    super();
    if (![maxFrameBytes, maxQueuedBytes, maxPending].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid native limits');
    this.child = child;
    this.#openaiFormElicitation = openaiFormElicitation;
    this.epoch = randomUUID();
    this.maxFrameBytes = maxFrameBytes;
    this.maxQueuedBytes = maxQueuedBytes;
    this.maxPending = maxPending;
    child.once('exit', (exitCode, signal) => {
      this.#processExited = true;
      this.#fail('native-process-exited', { exitCode, signal });
    });
    child.once('close', (exitCode, signal) => {
      this.#childExit = nativeExit(exitCode, signal);
      this.#childClosed.resolve(this.#childExit);
      this.#fail('native-process-closed', this.#childExit);
    });
    const reader = new JsonlReader((message, kind) => this.#receive(message, kind), maxFrameBytes);
    child.stdout.on('data', bytes => {
      if (this.#state === 'closed') return;
      try { reader.push(bytes); } catch (error) {
        if (error instanceof NativeFrameError) this.#fail(error.reason, error);
        else this.#fail('invalid-native-frame');
      }
    });
    child.stdout.on('end', () => {
      try { reader.end(); } catch (error) { this.#fail('truncated-native-frame', error); return; }
      this.#fail('native-eof');
    });
    child.stdout.on('error', () => this.#fail('native-stdout-error'));
    child.stdin.on('error', () => this.#fail('native-stdin-error'));
    child.on('error', () => this.#fail('native-process-error'));
    // Drain diagnostics without leaking prompts, credentials or other stderr contents.
    child.stderr?.on('error', () => {});
    child.stderr?.resume();
  }
  get state() { return this.#state; }
  get reason() { return this.#diagnostic?.reason ?? null; }
  get diagnostic() { return this.#diagnostic; }
  get childExit() { return this.#childExit; }
  get childClosed() { return this.#childClosed.promise; }
  get pendingCount() { return this.#pending.size; }
  async initialize(timeoutMs = 15000) {
    if (this.#state !== 'new') throw new Error('Native initialization must happen exactly once');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('Invalid initialize timeout');
    this.#state = 'initializing';
    let timer;
    const handshake = async () => {
      const { promise } = this.#request('initialize', {
        clientInfo: { name: 'codex-bridge', version: '0.1.0', title: 'Codex Bridge' },
        capabilities: {
          experimentalApi: false,
          // This exact opt-in is present in the installed non-experimental schema.
          ...(this.#openaiFormElicitation === true && { mcpServerOpenaiFormElicitation: true })
        }
      });
      const response = await promise;
      if (own(response, 'error') || !response.result || typeof response.result !== 'object') throw new Error('Native initialization rejected');
      await this.#write({ method: 'initialized' });
      return response.result;
    };
    try {
      const result = await Promise.race([handshake(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Native initialization timed out')), timeoutMs);
      })]);
      if (this.#state !== 'initializing') throw new Error('Native connection closed during initialization');
      this.#state = 'ready';
      return result;
    } catch (error) {
      this.#fail('native-initialize-failed');
      throw error;
    } finally { clearTimeout(timer); }
  }
  request(method, params = {}, beforeWrite) {
    if (this.#state !== 'ready') throw new Error('Native connection not ready');
    if (method === 'initialize' || method === 'initialized' || typeof method !== 'string' || !method) throw new Error('Invalid native request method');
    return this.#request(method, params, beforeWrite);
  }
  #request(method, params, beforeWrite) {
    if (this.#pending.size >= this.maxPending) throw new Error('Native request capacity exhausted');
    const id = randomUUID();
    const key = idKey(id);
    let resolve, reject;
    const promise = new Promise((a, b) => { resolve = a; reject = b; });
    // A caller may retrieve the promise later; never create an unhandled rejection.
    promise.catch(() => {});
    const record = { resolve, reject, dispatched: false };
    this.#pending.set(key, record);
    try {
      this.#write({ id, method, params }, () => {
        if (this.#pending.get(key) !== record || (beforeWrite && !beforeWrite())) return false;
        record.dispatched = true;
        return true;
      }).then(written => {
        if (!written) this.#reject(key, new NativeWriteSkipped());
      }, error => this.#reject(key, error));
    } catch (error) { this.#reject(key, error); }
    // Cancellation releases this local association only. A dispatched request may still run.
    const cancelWait = () => this.#reject(key, record.dispatched ?
      new Error('Native RPC abandoned locally after dispatch') : new NativeWriteSkipped());
    return { id, promise, cancelWait };
  }
  #reject(key, error) {
    const record = this.#pending.get(key);
    if (!record) return;
    this.#pending.delete(key);
    record.reject(error);
  }
  // Internal protocol primitive only. The higher layer must authorize and correlate replies.
  respond(id, response, beforeWrite) {
    if (this.#state !== 'ready') throw new Error('Native connection not ready');
    idKey(id);
    const message = { id };
    const result = own(response, 'result'), error = own(response, 'error');
    if (result === error) throw new Error('Expected result or error');
    if (result) message.result = response.result;
    else message.error = response.error;
    messageKind(message);
    return this.#write(message, beforeWrite);
  }
  #receive(message, kind) {
    if (this.#state === 'closed') return;
    if (kind === 'response') {
      const key = idKey(message.id), record = this.#pending.get(key);
      if (!record?.dispatched) { this.emit('unmatchedResponse', key); return; }
      this.#pending.delete(key);
      record.resolve(message);
    } else this.emit(kind, message);
  }
  #write(message, beforeWrite) {
    if (this.#state === 'closed') throw new Error('Native connection closed');
    const line = JSON.stringify(message);
    const frame = Buffer.from(line + '\n');
    if (frame.length - 1 > this.maxFrameBytes) throw new Error('Native frame too large');
    if (this.#queuedBytes + frame.length > this.maxQueuedBytes) throw new Error('Native write capacity exhausted');
    this.#queuedBytes += frame.length;
    const write = this.#tail.then(() => new Promise((resolve, reject) => {
      if (this.#state === 'closed') { reject(new Error('Native connection closed')); return; }
      if (beforeWrite) {
        try { if (!beforeWrite()) { resolve(false); return; } } catch (error) {
          this.#fail('native-write-guard-failed');
          reject(error);
          return;
        }
      }
      const finish = error => {
        if (this.#stopWrite !== stop) return;
        this.#stopWrite = undefined;
        if (error) reject(error);
        else resolve(true);
      };
      const stop = () => finish(new Error('Native connection closed'));
      this.#stopWrite = stop;
      try { this.child.stdin.write(frame, finish); } catch (error) { finish(error); }
    })).catch(error => {
      this.#fail('native-write-failed');
      throw error;
    }).finally(() => { this.#queuedBytes -= frame.length; });
    this.#tail = write.catch(() => {});
    return write;
  }
  #fail(reason, details) {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#diagnostic = nativeFault(reason, { exitCode: this.child.exitCode, signal: this.child.signalCode, ...details });
    for (const key of this.#pending.keys()) this.#reject(key, new Error(`Native outcome unknown: ${this.reason}`));
    this.#stopWrite?.();
    // Only terminate the owned child; no process-name or process-tree kill.
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr?.destroy();
    this.#terminate();
    this.emit('disconnected', this.reason, this.#diagnostic);
  }
  #terminate(signal) {
    try {
      if (!this.#processExited && !this.#childExit && this.child.exitCode === null && this.child.signalCode === null) this.child.kill(signal);
    } catch { /* The controller still requires close confirmation. */ }
  }
  close(reason = 'bridge-closed', details) { this.#fail(reason, details); }

  releaseAfterShutdownFailure() {
    // A timed-out shutdown remains a failure. Only target the owned process handle.
    if (this.#childExit) return;
    this.#terminate('SIGKILL');
    this.child.unref?.();
  }
}

const envNames = new Set('path pathext home userprofile appdata localappdata systemroot windir systemdrive comspec temp tmp tmpdir lang lc_all lc_ctype term shell user username logname homedrive homepath programfiles programfiles(x86) programw6432 codex_home codex_sqlite_home'.split(' '));
export function filteredEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => envNames.has(key.toLowerCase()) && typeof value === 'string'));
}
// This function takes trusted local configuration, never remote executable or shell arguments.
export async function spawnAppServer({ executable, cwd, openaiFormElicitation, signal }) {
  signal?.throwIfAborted();
  if (!path.isAbsolute(executable) || !path.isAbsolute(cwd)) throw new Error('Absolute local executable and cwd required');
  const file = await realpath(executable), directory = await realpath(cwd);
  if (!(await stat(file)).isFile() || !(await stat(directory)).isDirectory()) throw new Error('Invalid local executable or cwd');
  if (process.platform === 'win32' && path.extname(file).toLowerCase() !== '.exe') throw new Error('Use the verified native Codex executable, not a shell shim');
  signal?.throwIfAborted();
  const child = spawn(file, ['app-server'], {
    cwd: directory, env: filteredEnvironment(), shell: false,
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  return new NativeConnection(child, { openaiFormElicitation });
}
