// Durable state for the API.
//
// The whole store is one JSON document written atomically (temp file + rename)
// on every mutation. That is a deliberate trade: an Enterprise deployment of
// this size — one team, tens of thousands of documents a month — gets crash
// safety and human-inspectable state without a native build step, a background
// daemon, or a migration toolchain to run before the product works.
//
// It sits behind this class so an operator can replace it. The engine never
// touches persistence; only the API layer does.
//
// What the store must NOT hold: document bytes (those live in the object
// directory, keyed by content hash) and API key secrets (only scrypt digests
// and salts are stored).

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const SCHEMA_VERSION = 1;

function emptyState() {
  return {
    version: SCHEMA_VERSION,
    orgs: {},
    keys: {},
    documents: {},
    jobs: {},
    audit: [],
    usage: {},
    idempotency: {},
    reviews: {},
    batches: {},
    // Login sessions. Stored here rather than in a cookie jar or a process
    // map so revocation survives a restart and a token minted before a
    // restart is still recognised after it.
    sessions: {},
  };
}

export class JsonStore {
  #file;
  #state = null;
  #chain = Promise.resolve();
  #tmpSeq = 0;

  /** @param {string} dir  directory holding store.json and objects/ */
  constructor(dir) {
    this.dir = dir;
    this.#file = join(dir, 'store.json');
    this.objectsDir = join(dir, 'objects');
  }

  async init() {
    await mkdir(this.objectsDir, { recursive: true });
    try {
      const raw = await readFile(this.#file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.version !== SCHEMA_VERSION) {
        throw new Error(
          `store at ${this.#file} has schema version ${parsed && parsed.version}, expected ${SCHEMA_VERSION}`,
        );
      }
      this.#state = { ...emptyState(), ...parsed };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this.#state = emptyState();
        await this.#persist();
      } else {
        // A corrupt store is a startup failure. Starting empty would discard
        // every key, job and audit entry the operator depends on.
        throw new Error(`cannot load store at ${this.#file}: ${err.message}`);
      }
    }
    return this;
  }

  get state() {
    if (!this.#state) throw new Error('store used before init()');
    return this.#state;
  }

  /**
   * Run `fn(state)` under a mutex and persist unless it returns exactly false.
   * Serialising every mutation through one chain is what keeps two concurrent
   * requests from interleaving writes.
   */
  mutate(fn) {
    const run = this.#chain.then(async () => {
      const result = await fn(this.state);
      if (result !== false) await this.#persist();
      return result;
    });
    this.#chain = run.then(() => undefined, () => undefined);
    return run;
  }

  async #persist() {
    const tmp = `${this.#file}.tmp-${process.pid}-${this.#tmpSeq++}`;
    await mkdir(dirname(this.#file), { recursive: true });
    await writeFile(tmp, JSON.stringify(this.#state, null, 2), 'utf8');
    await rename(tmp, this.#file);
  }

  /** Wait for any in-flight write to land. Used at shutdown and by tests. */
  async flush() {
    await this.#chain;
  }
}
