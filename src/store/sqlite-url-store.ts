import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { UrlStatus } from './url-store.ts';
import type { NewUrl, UrlRecord, UrlStore } from './url-store.ts';

/**
 * SQLite allows one writer at a time, and without this it answers
 * `SQLITE_BUSY` at once. It goes to the constructor and not into a `PRAGMA`,
 * so it covers every statement the store runs, the first one included.
 */
const BUSY_TIMEOUT_MS = 5_000;

const WAL_WAIT_MS = 20;

const WAL_TRIES = 25; // half a second

const SCHEMA = `
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS urls (
    key TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    depth INTEGER NOT NULL,
    status TEXT NOT NULL,
    body_ref TEXT,
    content_hash TEXT,
    reason TEXT
  );

  CREATE TABLE IF NOT EXISTS hashes (
    content_hash TEXT PRIMARY KEY,
    key TEXT NOT NULL REFERENCES urls(key)
  );

  -- A finished crawl has no pending rows among many, so without this the
  -- resume read scans every row in the table.
  CREATE INDEX IF NOT EXISTS urls_pending ON urls (status) WHERE status = 'pending';
`;

export interface SqliteUrlStoreOptions {
  /** SQLite makes the file when it is not there. */
  readonly file: string;
}

/** One row of `urls`, as SQLite gives it back. */
interface Row {
  readonly key: string;
  readonly url: string;
  readonly depth: number;
  readonly status: string;
  readonly body_ref: string | null;
  readonly content_hash: string | null;
  readonly reason: string | null;
}

export class SqliteUrlStore implements UrlStore {
  readonly #db: DatabaseSync;
  readonly #insert: StatementSync;
  readonly #selectOne: StatementSync;
  readonly #selectAll: StatementSync;
  readonly #updateCrawled: StatementSync;
  readonly #updateParsed: StatementSync;
  readonly #updateEnded: StatementSync;
  readonly #insertHash: StatementSync;
  readonly #selectByHash: StatementSync;
  readonly #selectPending: StatementSync;
  readonly #countRows: StatementSync;

  constructor(options: SqliteUrlStoreOptions) {
    // SQLite makes the file but not the directory above it. The body store
    // makes its own, so the two behave alike for one `--db`.
    mkdirSync(dirname(options.file), { recursive: true });
    this.#db = new DatabaseSync(options.file, { timeout: BUSY_TIMEOUT_MS });
    this.#requireWalMode();
    this.#db.exec(SCHEMA);

    // Prepared once. A crawl runs each of these for every page it finds, and
    // SQLite reads the text on the first call only.
    this.#insert = this.#db.prepare(
      `INSERT OR IGNORE INTO urls (key, url, depth, status, body_ref, content_hash, reason)
       VALUES (?, ?, ?, '${UrlStatus.Pending}', NULL, NULL, NULL)`,
    );
    this.#selectOne = this.#db.prepare('SELECT * FROM urls WHERE key = ?');
    this.#selectAll = this.#db.prepare('SELECT * FROM urls ORDER BY rowid');
    this.#updateCrawled = this.#db.prepare(
      `UPDATE urls SET status = '${UrlStatus.Crawled}', body_ref = ?, content_hash = ?, reason = NULL
       WHERE key = ?`,
    );
    this.#updateParsed = this.#db.prepare(
      `UPDATE urls SET status = '${UrlStatus.Parsed}'
       WHERE key = ? AND status = '${UrlStatus.Crawled}'`,
    );
    // One statement for the two endings that carry a reason. The status is a
    // value here, and not part of the text, because it changes.
    this.#updateEnded = this.#db.prepare('UPDATE urls SET status = ?, reason = ? WHERE key = ?');
    this.#insertHash = this.#db.prepare(
      'INSERT OR IGNORE INTO hashes (content_hash, key) VALUES (?, ?)',
    );
    this.#selectByHash = this.#db.prepare(
      'SELECT urls.* FROM hashes JOIN urls ON urls.key = hashes.key WHERE hashes.content_hash = ?',
    );
    this.#selectPending = this.#db.prepare(
      `SELECT * FROM urls WHERE status = '${UrlStatus.Pending}' ORDER BY rowid`,
    );
    this.#countRows = this.#db.prepare('SELECT count(*) AS total FROM urls');
  }

  async addIfNew(url: NewUrl): Promise<boolean> {
    // The primary key does the test, so the test and the write are one step.
    const result = this.#insert.run(url.key, url.url, url.depth);
    return Number(result.changes) === 1;
  }

  async get(key: string): Promise<UrlRecord | null> {
    return toUrlRecord(this.#selectOne.get(key));
  }

  async markCrawled(key: string, bodyRef: string, contentHash: string): Promise<void> {
    this.#inTransaction(() => {
      // A key that is not there changes no row, so it must not reach the
      // index. If it did, the join would find nothing and the hash would
      // belong to a URL the store does not hold.
      if (Number(this.#updateCrawled.run(bodyRef, contentHash, key).changes) === 0) return;
      this.#insertHash.run(contentHash, key);
    });
  }

  async markParsedIfCrawled(key: string): Promise<boolean> {
    // Ensures that two crawlers over one file cannot both win.
    return Number(this.#updateParsed.run(key).changes) === 1;
  }

  async markFailed(key: string, reason: string): Promise<void> {
    this.#updateEnded.run(UrlStatus.Failed, reason, key);
  }

  async markIgnored(key: string, reason: string): Promise<void> {
    this.#updateEnded.run(UrlStatus.Ignored, reason, key);
  }

  async findByHash(contentHash: string): Promise<UrlRecord | null> {
    return toUrlRecord(this.#selectByHash.get(contentHash));
  }

  async pendingRows(): Promise<readonly UrlRecord[]> {
    return toUrlRecords(this.#selectPending.all());
  }

  async countUrls(): Promise<number> {
    const row = this.#countRows.get();
    return Number((row as { total: number | bigint }).total);
  }

  async allRows(): Promise<readonly UrlRecord[]> {
    return toUrlRecords(this.#selectAll.all());
  }

  async close(): Promise<void> {
    this.#db.close();
  }

  /**
   * WAL lets one crawler read while another writes. The default journal takes
   * the whole file for a write, and a reader gets `SQLITE_BUSY` instead of a
   * row. The file keeps the mode, so only the first crawler sets it.
   *
   * The busy timeout does not cover this one statement: SQLite must have the
   * file to itself to change the journal mode, and it answers at once instead
   * of waiting. So two crawlers that start together race, and the loser must
   * not die, because the winner is setting the mode the loser asked for. Two
   * runs in five died this way before the retry.
   */
  #requireWalMode(): void {
    for (let tries = WAL_TRIES; tries > 0; tries -= 1) {
      if (this.#tryWalMode()) return;
      sleepSync(WAL_WAIT_MS);
    }

    throw new Error('another crawler held the crawl file, and WAL mode is not on');
  }

  /** True when the file is in WAL mode, by this call or by another crawler. */
  #tryWalMode(): boolean {
    try {
      const row = this.#db.prepare('PRAGMA journal_mode = WAL').get();
      return (row as { journal_mode?: string } | undefined)?.journal_mode === 'wal';
    } catch {
      // The other crawler has the file. Look again in a moment.
      return false;
    }
  }

  /**
   * The row and its hash index must move together. `BEGIN IMMEDIATE` takes the
   * write lock at the start, so two crawlers cannot both get half way and then
   * find the file taken.
   */
  #inTransaction(body: () => void): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      body();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}

/**
 * The store is synchronous from end to end, because `node:sqlite` is. There is
 * no promise to wait on, and `Atomics.wait` is how a synchronous function
 * waits.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function toUrlRecord(row: unknown): UrlRecord | null {
  if (row === undefined || row === null) return null;

  const values = row as Row;
  return {
    key: values.key,
    url: values.url,
    depth: Number(values.depth),
    status: values.status as UrlStatus,
    bodyRef: values.body_ref,
    contentHash: values.content_hash,
    reason: values.reason,
  };
}

function toUrlRecords(rows: readonly unknown[]): UrlRecord[] {
  return rows.reduce<UrlRecord[]>((records, row) => {
    const record = toUrlRecord(row);
    if (record !== null) records.push(record);
    return records;
  }, []);
}
