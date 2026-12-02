export const UrlStatus = {
  /** The crawl admitted the URL. No worker has fetched it yet. */
  Pending: 'pending',
  /**
   * The fetch stage wrote the body, and **the parse stage still owes this URL
   * work.**.
   */
  Crawled: 'crawled',
  /**
   * Links from crawled url has been pulled out. Terminal.
   */
  Parsed: 'parsed',
  Failed: 'failed',
  /**
   * Nothing failed, and there is nothing to parse. The body is not HTML, or
   * `robots.txt` refused the URL. The row's reason says which.
   */
  Ignored: 'ignored',
} as const;

export type UrlStatus = (typeof UrlStatus)[keyof typeof UrlStatus];

export interface UrlRecord {
  readonly key: string;
  readonly url: string;
  readonly depth: number;
  readonly status: UrlStatus;
  readonly bodyRef: string | null;
  readonly contentHash: string | null;
  /** The failure, or the content type the crawler will not read. */
  readonly reason: string | null;
}

export interface NewUrl {
  readonly key: string;
  readonly url: string;
  readonly depth: number;
}

/**
 * Which URLs the crawl knows, and where each one got to.
 *
 * This store, and not the queue, stops a page from being fetched twice.
 */
export interface UrlStore {
  /**
   * True for the caller that wrote the row, false for every caller after that.
   *
   * The test and the write must be one step, or two crawlers that ask together
   * both get true. A memory Map runs in one turn of the event loop, SQLite has
   * `INSERT OR IGNORE`, and DynamoDB has a conditional put.
   */
  addIfNew(url: NewUrl): Promise<boolean>;

  get(key: string): Promise<UrlRecord | null>;

  markCrawled(key: string, bodyRef: string, contentHash: string): Promise<void>;

  /**
   * True for a single caller that ended a record, false for every potentially
   * colliding or subsequent caller.
   *
   * A row that is not crawled is refused. Parsed is the ending that follows
   * the crawl, and nothing else may reach it.
   */
  markParsedIfCrawled(key: string): Promise<boolean>;

  markFailed(key: string, reason: string): Promise<void>;

  /**
   * The row needs an ending that is neither crawled nor failed. Without one a
   * PDF stays pending for ever, and the summary reads as an unfinished crawl.
   */
  markIgnored(key: string, reason: string): Promise<void>;

  /**
   * The hash index. The parse stage asks before it reads any links: a known
   * hash means the page is a copy whose links are already in the crawl.
   */
  findByHash(contentHash: string): Promise<UrlRecord | null>;

  /**
   * Oldest first. A pending row is a URL the store admitted and no worker
   * finished. When the crawl queue is also empty, those two facts together
   * mean the queue lost the messages. See `Frontier.requeueLostUrls`.
   */
  pendingRows(): Promise<readonly UrlRecord[]>;

  countUrls(): Promise<number>;

  allRows(): Promise<readonly UrlRecord[]>;

  close(): Promise<void>;
}
