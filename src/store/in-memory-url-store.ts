import { UrlStatus } from './url-store.ts';
import type { NewUrl, UrlRecord, UrlStore } from './url-store.ts';

/** Keeps every rule of the port. Only a crash costs more than SQLite. */
export class InMemoryUrlStore implements UrlStore {
  readonly #rows = new Map<string, UrlRecord>();

  /**
   * A body hash, and the first key that carried it. The parse stage asks on
   * every page, so a scan of every row would slow the crawl as it grows.
   */
  readonly #byHash = new Map<string, string>();

  async addIfNew(url: NewUrl): Promise<boolean> {
    // The test and the write are one step: nothing awaits between them, so no
    // second caller reads the map in between.
    if (this.#rows.has(url.key)) return false;

    this.#rows.set(url.key, {
      key: url.key,
      url: url.url,
      depth: url.depth,
      status: UrlStatus.Pending,
      bodyRef: null,
      contentHash: null,
      reason: null,
    });
    return true;
  }

  async get(key: string): Promise<UrlRecord | null> {
    return this.#rows.get(key) ?? null;
  }

  async markCrawled(key: string, bodyRef: string, contentHash: string): Promise<void> {
    const row = this.#rows.get(key);
    if (row === undefined) return;

    this.#rows.set(key, { ...row, status: UrlStatus.Crawled, bodyRef, contentHash, reason: null });
    // The first page to carry a hash keeps it, so the parse stage skips the
    // copy and not the original.
    if (!this.#byHash.has(contentHash)) this.#byHash.set(contentHash, key);
  }

  async markParsedIfCrawled(key: string): Promise<boolean> {
    const row = this.#rows.get(key);
    if (row?.status !== UrlStatus.Crawled) return false;

    this.#rows.set(key, { ...row, status: UrlStatus.Parsed });
    return true;
  }

  async markFailed(key: string, reason: string): Promise<void> {
    const row = this.#rows.get(key);
    if (row === undefined) return;

    this.#rows.set(key, { ...row, status: UrlStatus.Failed, reason });
  }

  async markIgnored(key: string, reason: string): Promise<void> {
    const row = this.#rows.get(key);
    if (row === undefined) return;

    this.#rows.set(key, { ...row, status: UrlStatus.Ignored, reason });
  }
  
  async findByHash(contentHash: string): Promise<UrlRecord | null> {
    const key = this.#byHash.get(contentHash);
    return key === undefined ? null : (this.#rows.get(key) ?? null);
  }

  async pendingRows(): Promise<readonly UrlRecord[]> {
    // A Map keeps insertion order, so this is oldest first.
    return [...this.#rows.values()].filter((row) => row.status === UrlStatus.Pending);
  }

  async countUrls(): Promise<number> {
    return this.#rows.size;
  }

  async allRows(): Promise<readonly UrlRecord[]> {
    return [...this.#rows.values()];
  }

  async close(): Promise<void> {}
}
