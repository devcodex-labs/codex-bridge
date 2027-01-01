import { bridgeVersion } from './deployment.mjs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { nativeExit, nativeFault } from './diagnostics.mjs';

const own = Object.hasOwn;
const integer = /^-?(?:0|[1-9]\d*)$/;
const minId = -(2n ** 63n), maxId = 2n ** 63n - 1n;
const nativeFrameBytes = 4 * 1024 * 1024;
export const nativeWriteBufferBytes = 8 * 1024 * 1024;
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

export class NativeFrameError extends Error {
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
  constructor(onMessage, maxFrameBytes = nativeFrameBytes) {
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

export class NativeCapacityError extends Error {}

function laneLimits(total) {
  const control = Math.max(1, Math.floor(total / 4));
  return { query: Math.max(1, total - control), control };
}

export class NativeConnection extends EventEmitter {
  #pending = new Map();
  // Keep only the ID and lane of abandoned, already-dispatched requests until the native reply or disconnect.
  #abandoned = new Map();
  #outstanding = { query: 0, control: 0 };
  #queue = [];
  #queuedBytes = 0;
  #laneBytes = { query: 0, control: 0 };
  #stopWrite;
  #state = 'new';
  #diagnostic = null;
  #processExited = false;
  #childExit = null;
  #childClosed = Promise.withResolvers();
  #experimentalApi;
  #openaiFormElicitation;
  constructor(child, { maxFrameBytes = nativeFrameBytes, maxQueuedBytes = nativeWriteBufferBytes, maxPending = 256,
    experimentalApi = false, openaiFormElicitation = false } = {}) {
    super();
    if (![maxFrameBytes, maxQueuedBytes, maxPending].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid native limits');
    this.child = child;
    this.#experimentalApi = experimentalApi === true;
    this.#openaiFormElicitation = openaiFormElicitation;
    this.epoch = randomUUID();
    this.maxFrameBytes = maxFrameBytes;
    this.maxQueuedBytes = maxQueuedBytes;
    this.maxPending = maxPending;
    this.pendingLimits = laneLimits(maxPending);
    this.queueLimits = laneLimits(maxQueuedBytes);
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
  get rpcCapacity() {
    return { pending: this.pendingCount, abandoned: this.#abandoned.size, limit: this.maxPending,
      query: this.#outstanding.query, queryLimit: this.pendingLimits.query,
      control: this.#outstanding.control, controlLimit: this.pendingLimits.control,
      queuedBytes: this.#queuedBytes, queueLimitBytes: this.maxQueuedBytes };
  }
  async initialize(timeoutMs = 15000) {
    if (this.#state !== 'new') throw new Error('Native initialization must happen exactly once');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('Invalid initialize timeout');
    this.#state = 'initializing';
    let timer;
    const handshake = async () => {
      const { promise } = this.#request('initialize', {
        clientInfo: { name: 'codex-bridge', version: bridgeVersion, title: 'Codex Bridge' },
        capabilities: {
          experimentalApi: this.#experimentalApi,
          // This exact opt-in is present in the installed non-experimental schema.
          ...(this.#openaiFormElicitation === true && { mcpServerOpenaiFormElicitation: true })
        }
      });
      const response = await promise;
      if (own(response, 'error') || !response.result || typeof response.result !== 'object') throw new Error('Native initialization rejected');
      await this.#write({ method: 'initialized' }).promise;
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
  request(method, params = {}, beforeWrite, lane) {
    if (this.#state !== 'ready') throw new Error('Native connection not ready');
    if (method === 'initialize' || method === 'initialized' || typeof method !== 'string' || !method) throw new Error('Invalid native request method');
    return this.#request(method, params, beforeWrite, lane);
  }
  #request(method, params, beforeWrite, lane) {
    if (this.#pending.size + this.#abandoned.size >= this.maxPending ||
        (lane !== undefined && this.#outstanding[lane] >= this.pendingLimits[lane])) {
      throw new NativeCapacityError('Native request capacity exhausted before dispatch');
    }
    const id = randomUUID();
    const key = idKey(id);
    let resolve, reject;
    const promise = new Promise((a, b) => { resolve = a; reject = b; });
    // A caller may retrieve the promise later; never create an unhandled rejection.
    promise.catch(() => {});
    const record = { resolve, reject, dispatched: false, lane };
    this.#pending.set(key, record);
    if (lane !== undefined) this.#outstanding[lane]++;
    try {
      const write = this.#write({ id, method, params }, () => {
        record.cancelQueued = undefined;
        if (this.#pending.get(key) !== record || (beforeWrite && !beforeWrite())) return false;
        record.dispatched = true;
        return true;
      }, lane);
      record.cancelQueued = write.cancel;
      write.promise.then(written => {
        if (!written) this.#reject(key, new NativeWriteSkipped());
      }, error => this.#reject(key, error));
    } catch (error) { this.#reject(key, error); }
    // Cancellation releases this local association only. A dispatched request may still run.
    const cancelWait = () => this.#reject(key, record.dispatched ?
      new Error('Native RPC abandoned locally after dispatch') : new NativeWriteSkipped(), true);
    return { id, promise, cancelWait };
  }
  #release(lane) {
    if (lane !== undefined) this.#outstanding[lane]--;
  }
  #reject(key, error, abandon = false) {
    const record = this.#pending.get(key);
    if (!record) return;
    this.#pending.delete(key);
    if (abandon && record.dispatched) this.#abandoned.set(key, record.lane);
    else this.#release(record.lane);
    record.cancelQueued?.();
    record.cancelQueued = undefined;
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
    return this.#write(message, beforeWrite).promise;
  }
  #receive(message, kind) {
    if (this.#state === 'closed') return;
    if (kind === 'response') {
      const key = idKey(message.id), record = this.#pending.get(key);
      if (!record?.dispatched) {
        if (this.#abandoned.has(key)) {
          this.#release(this.#abandoned.get(key));
          this.#abandoned.delete(key);
        }
        this.emit('unmatchedResponse', key);
        return;
      }
      this.#pending.delete(key);
      this.#release(record.lane);
      record.resolve(message);
    } else this.emit(kind, message);
  }
  #write(message, beforeWrite, lane) {
    if (this.#state === 'closed') throw new Error('Native connection closed');
    const frame = Buffer.from(JSON.stringify(message) + '\n');
    if (frame.length - 1 > this.maxFrameBytes) {
      throw new NativeFrameError('native-frame-too-large', 'Encoded request exceeds the Bridge native frame limit before dispatch',
        frame.length - 1, this.maxFrameBytes);
    }
    if (this.#queuedBytes + frame.length > this.maxQueuedBytes ||
        (lane !== undefined && this.#laneBytes[lane] + frame.length > this.queueLimits[lane])) {
      throw new NativeCapacityError('Native write buffer capacity exhausted before dispatch');
    }
    this.#queuedBytes += frame.length;
    if (lane !== undefined) this.#laneBytes[lane] += frame.length;
    const { promise, resolve, reject } = Promise.withResolvers();
    const job = { frame, beforeWrite, lane, resolve, reject };
    this.#queue.push(job);
    queueMicrotask(() => this.#drainWrites());
    return { promise, cancel: () => {
      const index = this.#queue.indexOf(job);
      if (index !== -1) {
        this.#queue.splice(index, 1);
        this.#finishWrite(job, false);
      }
    } };
  }
  #finishWrite(job, sent, error) {
    this.#queuedBytes -= job.frame.length;
    if (job.lane !== undefined) this.#laneBytes[job.lane] -= job.frame.length;
    if (error) job.reject(error);
    else job.resolve(sent);
  }
  #drainWrites() {
    if (this.#state === 'closed' || this.#stopWrite) return;
    while (this.#queue.length) {
      const job = this.#queue.shift();
      try {
        if (job.beforeWrite && !job.beforeWrite()) { this.#finishWrite(job, false); continue; }
      } catch (error) {
        this.#finishWrite(job, false, error);
        this.#fail('native-write-guard-failed');
        return;
      }
      const finish = error => {
        if (this.#stopWrite !== stop) return;
        this.#stopWrite = undefined;
        this.#finishWrite(job, !error, error);
        if (error) this.#fail('native-write-failed');
        else queueMicrotask(() => this.#drainWrites());
      };
      const stop = () => finish(new Error('Native connection closed'));
      this.#stopWrite = stop;
      try { this.child.stdin.write(job.frame, finish); } catch (error) { finish(error); }
      return;
    }
  }
  #fail(reason, details) {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    this.#diagnostic = nativeFault(reason, { exitCode: this.child.exitCode, signal: this.child.signalCode, ...details });
    for (const key of this.#pending.keys()) this.#reject(key, new Error(`Native outcome unknown: ${this.reason}`));
    for (const lane of this.#abandoned.values()) this.#release(lane);
    this.#abandoned.clear();
    for (const job of this.#queue.splice(0)) this.#finishWrite(job, false, new Error('Native connection closed'));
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

const envNames = new Set('path pathext home userprofile appdata localappdata systemroot windir systemdrive comspec temp tmp tmpdir lang lc_all lc_ctype term shell user username logname homedrive homepath programfiles programfiles(x86) programw6432 codex_home codex_sqlite_home node_extra_ca_certs'.split(' '));
export function filteredEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => envNames.has(key.toLowerCase()) && typeof value === 'string'));
}

const exec = promisify(execFile);
const omitSkillDescriptions = 'omit_skill_descriptions';

// Use the pinned CLI version. Only later stable releases need a startup probe.
export async function shouldIncludeSkillDescriptions({ includeSkillDescriptions, version, executable, cwd, env, signal }) {
  if (includeSkillDescriptions === false) return false;
  const match = /^codex(?:-cli)? (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return false;
  const numbers = match.slice(1).map(Number);
  if (!numbers.every(Number.isSafeInteger)) return false;
  const [major, minor] = numbers;
  if (major === 0 && minor <= 180) return minor >= 176;

  const listing = await exec(executable, ['features', 'list'], { cwd, env, signal, windowsHide: true,
    timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8' }).catch(() => null);
  signal?.throwIfAborted();
  if (!listing) return false;
  const rows = listing.stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(([name]) => name === omitSkillDescriptions);
  return rows.length === 1 && rows[0].length === 3 && rows[0][1] === 'stable' &&
    ['true', 'false'].includes(rows[0][2]);
}

// This function takes trusted local configuration, never remote executable or shell arguments.
export async function spawnAppServer({ executable, cwd, experimentalApi, openaiFormElicitation, nativeProxy, includeSkillDescriptions, signal }) {
  signal?.throwIfAborted();
  if (!path.isAbsolute(executable) || !path.isAbsolute(cwd)) throw new Error('Absolute local executable and cwd required');
  const file = await realpath(executable), directory = await realpath(cwd);
  if (!(await stat(file)).isFile() || !(await stat(directory)).isDirectory()) throw new Error('Invalid local executable or cwd');
  if (process.platform === 'win32' && path.extname(file).toLowerCase() !== '.exe') throw new Error('Use the verified native Codex executable, not a shell shim');
  signal?.throwIfAborted();
  const args = includeSkillDescriptions === true ? ['--disable', omitSkillDescriptions, 'app-server'] : ['app-server'];
  const child = spawn(file, args, {
    cwd: directory, env: { ...filteredEnvironment(), ...nativeProxy }, shell: false,
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  return new NativeConnection(child, { experimentalApi, openaiFormElicitation });
}
