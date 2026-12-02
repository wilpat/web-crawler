import { FetchKind } from '../fetch/fetcher.ts';
import type { Fetcher } from '../fetch/fetcher.ts';
import type { RateLimiter } from '../politeness/rate-limiter.ts';
import type { RobotsPolicy } from '../politeness/robots-policy.ts';
import type { Lease, WorkQueue } from '../queue/work-queue.ts';
import { NoteKind } from '../report/reporter.ts';
import type { Reporter } from '../report/reporter.ts';
import { contentHashOf } from '../store/content-hash.ts';
import type { HtmlBodyStore } from '../store/html-body-store.ts';
import type { UrlStore } from '../store/url-store.ts';
import { resolveHref } from '../url/resolve.ts';
import { jitteredBackoffMs, DEFAULT_BACKOFF } from './backoff.ts';
import type { BackoffOptions } from './backoff.ts';
import type { Worker } from './crawl.ts';
import type { Jitter } from './jitter.ts';
import { systemJitter } from './jitter.ts';
import type { Frontier } from './frontier.ts';
import type { CrawlUnit, ParseUnit } from './units.ts';

export interface FetchWorkerOptions {
  readonly queue: WorkQueue<CrawlUnit>;
  readonly parseQueue: WorkQueue<ParseUnit>;
  readonly fetcher: Fetcher;
  readonly htmlBodyStore: HtmlBodyStore;
  readonly urlStore: UrlStore;
  readonly frontier: Frontier;
  readonly reporter: Reporter;
  readonly robotsPolicy: RobotsPolicy;
  readonly rateLimiter: RateLimiter;
  readonly backoff?: BackoffOptions;
  readonly jitter?: Jitter;
}

const LONGEST_TURN_JITTER_MS = 100;

/**
 * The first stage. It turns a URL into a body.
 *
 * It parses nothing, so a slow parse and a slow network wait on different
 * pools.
 */
export class FetchWorker implements Worker {
  readonly #queue: WorkQueue<CrawlUnit>;
  readonly #parseQueue: WorkQueue<ParseUnit>;
  readonly #fetcher: Fetcher;
  readonly #htmlBodyStore: HtmlBodyStore;
  readonly #urlStore: UrlStore;
  readonly #frontier: Frontier;
  readonly #reporter: Reporter;
  readonly #robotsPolicy: RobotsPolicy;
  readonly #rateLimiter: RateLimiter;
  readonly #backoff: BackoffOptions;
  readonly #jitter: Jitter;

  constructor(options: FetchWorkerOptions) {
    this.#queue = options.queue;
    this.#parseQueue = options.parseQueue;
    this.#fetcher = options.fetcher;
    this.#htmlBodyStore = options.htmlBodyStore;
    this.#urlStore = options.urlStore;
    this.#frontier = options.frontier;
    this.#reporter = options.reporter;
    this.#robotsPolicy = options.robotsPolicy;
    this.#rateLimiter = options.rateLimiter;
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#jitter = options.jitter ?? systemJitter;
  }

  /**
   * False means the queue had nothing to give. It does not mean the crawl is
   * over; the pipeline asks `unfinishedCount` for that.
   */
  async runOnce(signal?: AbortSignal): Promise<boolean> {
    const lease = await this.#queue.receive();
    if (lease === null) return false;

    if (signal?.aborted === true) await this.#queue.defer(lease.receipt, 0, { countsAsTry: false });
    else await this.#fetchOnePage(lease);
    return true;
  }

  async #fetchOnePage(lease: Lease<CrawlUnit>): Promise<void> {
    const unit = lease.body;

    // Both politeness rules live here because both need the lease. Only the
    // holder of a lease can end a URL or give it back, and the fetcher below
    // holds neither.
    const target = URL.parse(unit.url);
    if (target !== null) {
      if (!(await this.#robotsPolicy.allows(target))) return await this.#endDisallowed(lease);

      const waitMs = await this.#rateLimiter.waitMsForTurn(
        target.host,
        await this.#robotsPolicy.crawlDelayMs(target),
      );

      // The worker never sleeps for politeness. A host that is not ready gets
      // its message back with the wait on it, and this worker takes the next
      // message
      if (waitMs > 0) {
        return await this.#queue.defer(lease.receipt, this.#turnWaitWithJitterMs(waitMs), {
          countsAsTry: false,
        });
      }
    }

    const result = await this.#fetcher.fetch(unit.url);

    switch (result.kind) {
      case FetchKind.Page:
        return await this.#storeAndQueueForParse(lease, result.body);

      case FetchKind.NotHtml:
        await this.#urlStore.markIgnored(unit.key, contentTypeForReport(result.contentType));
        await this.#reporter.note({
          url: unit.url,
          kind: NoteKind.NotHtml,
          detail: contentTypeForReport(result.contentType),
        });
        return await this.#queue.ack(lease.receipt);

      case FetchKind.Redirect:
        return await this.#admitRedirectTarget(lease, result.status, result.location);

      case FetchKind.HttpError:
        // Acked, not retried. A 404 does not get better, and a 500 that does
        // is not worth a second crawl of the whole site.
        await this.#urlStore.markFailed(unit.key, `status ${result.status}`);
        await this.#reporter.note({
          url: unit.url,
          kind: NoteKind.HttpError,
          detail: `status ${result.status}`,
        });
        return await this.#queue.ack(lease.receipt);

      case FetchKind.TransportError:
        return await this.#deferAfterFailure(lease, result.error);

      default:
        return unhandledFetchResult(result);
    }
  }

  /**
   * Nothing failed: the crawler asked for nothing and the server answered
   * nothing.
   */
  async #endDisallowed(lease: Lease<CrawlUnit>): Promise<void> {
    const unit = lease.body;

    await this.#urlStore.markIgnored(unit.key, 'robots.txt');
    await this.#reporter.note({
      url: unit.url,
      kind: NoteKind.Disallowed,
      detail: 'robots.txt',
    });
    await this.#queue.ack(lease.receipt);
  }

  async #storeAndQueueForParse(lease: Lease<CrawlUnit>, htmlBody: string): Promise<void> {
    const unit = lease.body;
    const contentHash = contentHashOf(htmlBody);

    const bodyRef = await this.#refToStoredBody(unit, contentHash, htmlBody);

    await this.#urlStore.markCrawled(unit.key, bodyRef, contentHash);

    await this.#parseQueue.send({
      key: unit.key,
      url: unit.url,
      depth: unit.depth,
      bodyRef,
      contentHash,
    });
    await this.#queue.ack(lease.receipt);
  }

  async #refToStoredBody(unit: CrawlUnit, contentHash: string, htmlBody: string): Promise<string> {
    const existingUrlRecord = await this.#urlStore.findByHash(contentHash);

    // Only store the html body if it's new or key is the same (this results in an overwrite)
    if (!existingUrlRecord || existingUrlRecord.key === unit.key || existingUrlRecord.bodyRef === null) {
      return await this.#htmlBodyStore.put(contentHash, htmlBody);
    }
    return existingUrlRecord.bodyRef;
  }

  async #admitRedirectTarget(
    lease: Lease<CrawlUnit>,
    status: number,
    location: string,
  ): Promise<void> {
    const unit = lease.body;
    const target = resolveHref(location, new URL(unit.url));

    if (target !== null) await this.#frontier.admit(target, unit.depth + 1);
    await this.#urlStore.markIgnored(unit.key, `${status} to ${location}`);
    await this.#reporter.note({
      url: unit.url,
      kind: NoteKind.Redirect,
      detail: `${status} to ${target?.href ?? location}`,
    });
    await this.#queue.ack(lease.receipt);
  }

  /**
   * Every worker waiting on one host is told the same wait, so without the
   * jitter they wake together and all but one waste a round trip. It only ever
   * adds, because a worker that wakes early wastes that round trip anyway.
   */
  #turnWaitWithJitterMs(waitMs: number): number {
    return waitMs + this.#jitter.msUpTo(LONGEST_TURN_JITTER_MS);
  }

  /**
   * The worker does not sleep. It defers and takes the next message, so a slow
   * server costs the crawl no worker. The queue counts the tries and gives up
   * eventually, so this cannot spin for ever.
   *
   * The URL row stays pending when that happens, and `reportDeadLetters` gives
   * it an ending once the crawl is over.
   */
  async #deferAfterFailure(lease: Lease<CrawlUnit>, error: string): Promise<void> {
    await this.#reporter.note({
      url: lease.body.url,
      kind: NoteKind.TransportError,
      detail: `${error} (try ${lease.receiveCount})`,
    });
    await this.#queue.defer(
      lease.receipt,
      jitteredBackoffMs(lease.receiveCount, this.#backoff, this.#jitter),
    );
  }
}

function unhandledFetchResult(result: never): never {
  throw new Error(`unhandled fetch result: ${JSON.stringify(result)}`);
}

function contentTypeForReport(contentType: string): string {
  return contentType === '' ? 'no content type' : contentType;
}
