import { NativeIdentityError } from './codex-executable.mjs';
import { setTimeout as delay } from 'node:timers/promises';

// One budget across short-lived generations. A successful handshake alone does not reset it.
const defaults = { backoffMs: [500, 2000, 5000], stableMs: 300000, closeMs: 5000, initializeMs: 15000 };

const shutdownReasons = new Set(['shutdown-launch-unconfirmed', 'shutdown-close-unconfirmed',
  'dedicated-close-unconfirmed', 'test-page-close-unconfirmed']);
export function verifiedShutdownReasons(values) {
  return Array.isArray(values) && values.length > 0 && values.length <= shutdownReasons.size &&
    new Set(values).size === values.length && values.every(value => shutdownReasons.has(value)) ? [...values] : undefined;
}

export class NativeController {
  #shutdown = new AbortController();
  #state = 'starting';
  #phase = 'initialize';
  #owned;
  #current;
  #previous;
  #lastAttempt;
  #failure = null;
  #attempts = 0;
  #readyAt;
  #recovery;
  #launching;
  #stopping;

  constructor({ spawnConnection, makeBridge, validateInitialization, verifyIdentity, reportDisconnect = () => {}, timing = {} }) {
    Object.assign(this, { spawnConnection, makeBridge, validateInitialization, verifyIdentity, reportDisconnect, timing: { ...defaults, ...timing } });
  }

  async start() {
    if (this.#state !== 'starting') throw new Error('Native controller already started');
    this.#state = 'initializing';
    const failure = await this.#launch();
    if (!this.#shutdown.signal.aborted && failure) {
      if (failure.identityError) throw failure.identityError;
      throw new Error(failure.reason === 'schema-mismatch'
        ? 'Invalid native initialization response or missing installed-version schema'
        : 'Native App Server failed to initialize');
    }
  }

  stop() {
    if (this.#stopping) return this.#stopping;
    const completion = Promise.withResolvers();
    this.#stopping = completion.promise;
    this.#state = 'stopping';
    this.#phase = 'shutdown';
    this.#failure = null;
    this.#shutdown.abort();
    completion.resolve(this.#finishShutdown());
    return this.#stopping;
  }

  async #finishShutdown() {
    let timer;
    const closeOwned = async () => {
      this.#owned?.close();
      // A spawn that returns after abort still hands its child to #openConnection.
      await Promise.allSettled([this.#launching, this.#recovery]);
      if (this.#owned) await this.#owned.childClosed;
      return true;
    };
    try {
      const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(false), this.timing.closeMs); });
      if (await Promise.race([closeOwned(), deadline])) {
        this.#state = this.#phase = 'stopped';
        return { state: 'stopped' };
      }
      return this.#shutdownFailed(this.#launching && !this.#owned ? 'shutdown-launch-unconfirmed' : 'shutdown-close-unconfirmed');
    } catch {
      return this.#shutdownFailed('shutdown-close-unconfirmed');
    } finally {
      clearTimeout(timer);
    }
  }

  #shutdownFailed(reason) {
    this.#failed(reason);
    this.#owned?.releaseAfterShutdownFailure();
    return { state: 'failed', reason };
  }

  capture() {
    const generation = this.#current;
    if (!generation) throw new Error('Native generation unavailable');
    return {
      bridge: generation.bridge,
      queryStatus: async args => {
        const recovery = this.#status(generation);
        const response = await generation.bridge.query(args);
        return { ...response, result: { ...response.result, recovery } };
      }
    };
  }

  #status(generation) {
    if (this.#current !== generation) {
      return { state: 'retired', phase: 'retired', disconnect: generation.connection.diagnostic, exit: generation.connection.childExit };
    }
    const previous = this.#previous, attempt = this.#lastAttempt;
    return {
      state: this.#state, phase: this.#phase, attempts: this.#attempts,
      previousEpoch: previous?.epoch ?? null, disconnect: previous?.diagnostic ?? null, exit: previous?.childExit ?? null,
      failure: this.#failure,
      lastAttempt: attempt ? { reason: attempt.reason, epoch: attempt.connection?.epoch ?? null,
        disconnect: attempt.connection?.diagnostic ?? null, exit: attempt.connection?.childExit ?? null } : null
    };
  }

  #launch() {
    this.#launching = Promise.resolve().then(() => this.#openConnection()).finally(() => { this.#launching = undefined; });
    return this.#launching;
  }

  async #openConnection() {
    const { signal } = this.#shutdown;
    let connection, reason = 'spawn-failed';
    try {
      signal.throwIfAborted();
      connection = await this.spawnConnection(signal);
      this.#owned = connection;
      if (signal.aborted) {
        connection.close();
        if (this.#state === 'failed') connection.releaseAfterShutdownFailure();
        return;
      }
      reason = 'initialization-failed';
      const bridge = this.makeBridge(connection);
      connection.once('disconnected', (_reason, diagnostic) => {
        if (signal.aborted) return;
        this.#disconnected(connection);
        this.reportDisconnect(diagnostic);
      });
      const initialized = await connection.initialize(this.timing.initializeMs);
      signal.throwIfAborted();
      reason = 'schema-mismatch';
      if (!this.validateInitialization(initialized)) throw new Error('Initialization schema mismatch');
      await this.verifyIdentity?.(signal);
      const accountVerification = bridge.prepareAccountScope?.(this.timing.initializeMs);
      if (accountVerification) await accountVerification;
      signal.throwIfAborted();
      reason = 'candidate-disconnected';
      if (connection.state !== 'ready') throw new Error('Candidate disconnected before publication');
      this.#current = { connection, bridge };
      this.#readyAt = performance.now();
      this.#state = this.#phase = 'ready';
    } catch (error) {
      if (error instanceof NativeIdentityError) {
        connection?.close('native-initialize-failed');
        return { reason: error.reason, connection, identityError: error };
      }
      connection?.close(reason === 'schema-mismatch' ? 'native-initialization-schema-mismatch' : 'native-initialize-failed');
      return { reason, connection };
    }
  }

  #disconnected(connection) {
    if (this.#current?.connection !== connection || this.#state !== 'ready') return;
    if (performance.now() - this.#readyAt >= this.timing.stableMs) this.#attempts = 0;
    this.#previous = connection;
    this.#lastAttempt = null;
    this.#state = 'recovering';
    this.#phase = 'wait-close';
    this.#schedule();
  }

  #schedule() {
    if (this.#recovery || this.#shutdown.signal.aborted) return;
    this.#recovery = this.#recover().catch(() => {
      if (!this.#shutdown.signal.aborted) {
        this.#owned?.close();
        this.#failed('recovery-failed');
      }
    }).finally(() => {
      this.#recovery = undefined;
      // A published replacement can disconnect before the previous recovery promise settles.
      if (this.#state === 'recovering') this.#schedule();
    });
  }

  async #recover() {
    const { signal } = this.#shutdown;
    while (!signal.aborted) {
      this.#phase = 'wait-close';
      if (this.#owned && !await this.#waitForClose(this.#owned)) {
        if (!signal.aborted) this.#failed('close-unconfirmed');
        return;
      }
      if (signal.aborted) return;
      this.#owned = undefined;
      if (this.#attempts >= this.timing.backoffMs.length) {
        this.#failed('attempts-exhausted');
        return;
      }
      this.#phase = 'backoff';
      await delay(this.timing.backoffMs[this.#attempts], undefined, { signal });
      if (signal.aborted) return;
      this.#attempts++;
      this.#phase = 'initialize';
      const failure = await this.#launch();
      if (!failure || signal.aborted) return;
      this.#lastAttempt = failure;
      if (failure.identityError) {
        this.#failed(failure.reason);
        return;
      }
    }
  }

  async #waitForClose(connection) {
    if (connection.childExit) return true;
    const { signal } = this.#shutdown;
    if (signal.aborted) return false;
    let timer, stopWaiting;
    try {
      return await Promise.race([connection.childClosed.then(() => true), new Promise(resolve => {
        stopWaiting = () => resolve(false);
        timer = setTimeout(stopWaiting, this.timing.closeMs);
        signal.addEventListener('abort', stopWaiting, { once: true });
      })]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stopWaiting);
    }
  }

  #failed(reason) {
    this.#state = 'failed';
    this.#failure = reason;
  }
}
