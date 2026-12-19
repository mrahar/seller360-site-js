/**
 * State the integration keeps on the site: applied versions, the last stock
 * notice id, and webhook event ids already handled.
 *
 * A store implements (every method may return a value or a Promise):
 * - `get(key) → number|null`
 * - `set(key, number)`
 * - `lock(key, fn)` — mutual exclusion across processes while `fn` runs; returns `fn`'s result
 * - `seen(eventId) → boolean` and `markSeen(eventId)`
 *
 * @module seller360-site/stores
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** How many webhook event ids a store without expiry remembers. */
export const SEEN_LIMIT = 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * In-memory store for tests and single-process apps. State is lost on restart.
 */
export class MemoryStore {
  constructor() {
    /** @private @type {Map<string, number>} */
    this._values = new Map();
    /** @private @type {Map<string, Promise<void>>} */
    this._locks = new Map();
    /** @private @type {Set<string>} */
    this._seen = new Set();
  }

  /** @param {string} key @returns {number|null} */
  get(key) {
    return this._values.has(key) ? this._values.get(key) : null;
  }

  /** @param {string} key @param {number} value */
  set(key, value) {
    this._values.set(key, Math.trunc(Number(value)));
  }

  /**
   * Run `fn` while holding `key` (in this process).
   * @template T
   * @param {string} key
   * @param {() => T|Promise<T>} fn
   * @returns {Promise<T>}
   */
  async lock(key, fn) {
    const before = this._locks.get(key) ?? Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const tail = before.then(() => mine);
    this._locks.set(key, tail);
    await before;
    try {
      return await fn();
    } finally {
      release();
      if (this._locks.get(key) === tail) this._locks.delete(key);
    }
  }

  /** @param {string} eventId @returns {boolean} */
  seen(eventId) {
    return this._seen.has(String(eventId));
  }

  /** Remember `eventId`; only the last {@link SEEN_LIMIT} ids are kept. @param {string} eventId */
  markSeen(eventId) {
    const id = String(eventId);
    this._seen.delete(id);
    this._seen.add(id);
    while (this._seen.size > SEEN_LIMIT) this._seen.delete(this._seen.values().next().value);
  }
}

/**
 * A store in one JSON file (`<dir>/seller360-state.json`), safe across processes.
 *
 * Locks are lock files created exclusively (`wx`) in `dir`, retried with
 * backoff; a lock file older than 30 seconds is treated as stale and removed.
 */
export class FileStore {
  /**
   * @param {string} dir A writable directory (created if missing), outside the web root.
   * @param {{staleAfter?: number, waitFor?: number}} [options] Seconds: stale lock age (30), longest wait (60).
   */
  constructor(dir, options = {}) {
    if (typeof dir !== 'string' || dir === '') throw new TypeError('FileStore needs a directory.');
    /** @type {string} */
    this.dir = dir;
    /** @private */
    this._file = path.join(dir, 'seller360-state.json');
    /** @private */
    this._staleAfter = (options.staleAfter ?? 30) * 1000;
    /** @private */
    this._waitFor = (options.waitFor ?? 60) * 1000;
    /** @private */
    this._ready = null;
  }

  /** @private */
  _mkdir() {
    this._ready ??= fs.mkdir(this.dir, { recursive: true });
    return this._ready;
  }

  /** @private @returns {Promise<{values: Record<string, number>, seen: string[]}>} */
  async _read() {
    await this._mkdir();
    try {
      const data = JSON.parse(await fs.readFile(this._file, 'utf8'));
      return { values: data.values ?? {}, seen: Array.isArray(data.seen) ? data.seen : [] };
    } catch (err) {
      if (err.code === 'ENOENT') return { values: {}, seen: [] };
      throw err;
    }
  }

  /** @private */
  async _write(state) {
    const tmp = `${this._file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state));
    await fs.rename(tmp, this._file);
  }

  /** @private Read, change and write the state file under its own lock. */
  _update(change) {
    return this.lock('\0state', async () => {
      const state = await this._read();
      change(state);
      await this._write(state);
    });
  }

  /** @param {string} key @returns {Promise<number|null>} */
  async get(key) {
    const { values } = await this._read();
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null;
  }

  /** @param {string} key @param {number} value */
  async set(key, value) {
    await this._update((state) => { state.values[key] = Math.trunc(Number(value)); });
  }

  /** @param {string} eventId @returns {Promise<boolean>} */
  async seen(eventId) {
    const { seen } = await this._read();
    return seen.includes(String(eventId));
  }

  /** Remember `eventId`; only the last {@link SEEN_LIMIT} ids are kept. @param {string} eventId */
  async markSeen(eventId) {
    const id = String(eventId);
    await this._update((state) => {
      state.seen = state.seen.filter((s) => s !== id);
      state.seen.push(id);
      if (state.seen.length > SEEN_LIMIT) state.seen = state.seen.slice(-SEEN_LIMIT);
    });
  }

  /**
   * Run `fn` while holding an exclusive lock file for `key`.
   * @template T
   * @param {string} key
   * @param {() => T|Promise<T>} fn
   * @returns {Promise<T>}
   */
  async lock(key, fn) {
    await this._mkdir();
    const name = createHash('sha256').update(String(key)).digest('hex').slice(0, 40);
    const file = path.join(this.dir, `${name}.lock`);
    await this._acquire(file);
    try {
      return await fn();
    } finally {
      await fs.unlink(file).catch(() => {});
    }
  }

  /** @private */
  async _acquire(file) {
    const started = Date.now();
    let wait = 5;
    for (;;) {
      try {
        const handle = await fs.open(file, 'wx');
        await handle.writeFile(`${process.pid} ${Date.now()}`);
        await handle.close();
        return;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      const info = await fs.stat(file).catch(() => null);
      if (info && Date.now() - info.mtimeMs > this._staleAfter) {
        await fs.unlink(file).catch(() => {});
        continue;
      }
      if (Date.now() - started > this._waitFor) throw new Error(`seller360: could not lock ${file} in time.`);
      await sleep(wait);
      wait = Math.min(wait * 2, 200);
    }
  }
}
