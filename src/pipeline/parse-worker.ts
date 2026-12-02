import { extractUniqueHrefs } from '../html/links.ts';
import type { Lease, WorkQueue } from '../queue/work-queue.ts';
import { NoteKind } from '../report/reporter.ts';
import type { LinkReport, Reporter } from '../report/reporter.ts';
import type { HtmlBodyStore } from '../store/html-body-store.ts';
import { UrlStatus } from '../store/url-store.ts';
import type { UrlStore } from '../store/url-store.ts';
import { Outcome } from '../url/admission.ts';
import { resolveHref } from '../url/resolve.ts';
import { jitteredBackoffMs, DEFAULT_BACKOFF } from './backoff.ts';
import type { BackoffOptions } from './backoff.ts';
import type { Worker } from './crawl.ts';
import type { Jitter } from './jitter.ts';
import { systemJitter } from './jitter.ts';
import type { Frontier } from './frontier.ts';
import type { ParseUnit } from './units.ts';

export interface ParseWorkerOptions {
  readonly queue: WorkQueue<ParseUnit>;
  readonly htmlBodyStore: HtmlBodyStore;
  readonly urlStore: UrlStore;
  readonly frontier: Frontier;
  readonly reporter: Reporter;
  readonly backoff?: BackoffOptions;
  readonly jitter?: Jitter;
}

/**
 * The second stage. It turns a body into links.
 *
 * Every link goes through the frontier, so this worker cannot walk off the
 * site whatever a page writes in an href.
 */
export class ParseWorker implements Worker {
  readonly #queue: WorkQueue<ParseUnit>;
  readonly #htmlBodyStore: HtmlBodyStore;
  readonly #urlStore: UrlStore;
  readonly #frontier: Frontier;
  readonly #reporter: Reporter;
  readonly #backoff: BackoffOptions;
  readonly #jitter: Jitter;

  constructor(options: ParseWorkerOptions) {
    this.#queue = options.queue;
    this.#htmlBodyStore = options.htmlBodyStore;
    this.#urlStore = options.urlStore;
    this.#frontier = options.frontier;
    this.#reporter = options.reporter;
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#jitter = options.jitter ?? systemJitter;
  }

  /** See `FetchWorker.runOnce`. */
  async runOnce(signal?: AbortSignal): Promise<boolean> {
    const lease = await this.#queue.receive();
    if (lease === null) return false;

    if (signal?.aborted === true) await this.#queue.defer(lease.receipt, 0, { countsAsTry: false });
    else await this.#parseOnePage(lease);
    return true;
  }

  async #parseOnePage(lease: Lease<ParseUnit>): Promise<void> {
    const unit = lease.body;

    const existingUrlWithSameBody = await this.#firstUrlWithSameBody(unit);
    if (existingUrlWithSameBody !== null) {
      // Parsed, and not left crawled. The original carries the same body, so
      // it carries the same links, and this URL is owed no more work. A copy
      // left crawled would read as a page whose parse died.
      //
      // The mark claims the note, so it goes in first. See the read path below.
      if (await this.#urlStore.markParsedIfCrawled(unit.key)) {
        await this.#reporter.note({
          url: unit.url,
          kind: NoteKind.Copy,
          detail: `same page as ${existingUrlWithSameBody}`,
        });
      }

      // It must not delete the body. The original may not have read it yet,
      // and the rule is in `a copy leaves the body`.
      await this.#queue.ack(lease.receipt);
      return;
    }

    // A second delivery of work that is done. The queue gives at least once, so
    // an expired lease puts a parsed page back, and its body is gone by then.
    // Without this the worker reads that as a lost body and gives up on a page
    // it already reported.
    if ((await this.#urlStore.get(unit.key))?.status === UrlStatus.Parsed) {
      await this.#queue.ack(lease.receipt);

      // The first delivery marked the row and then lost its delete, so this
      // delivery does it. The copy branch ran first, so this URL owns its
      // hash, and no other message reads this body.
      await this.#htmlBodyStore.delete(unit.bodyRef);
      return;
    }

    const body = await this.#htmlBodyStore.get(unit.bodyRef);

    // The fetch stage writes the body before it sends this message, so a
    // missing body means the store lost it. Give the message back and let the
    // queue decide when to stop.
    if (body === null) {
      await this.#queue.defer(
        lease.receipt,
        jitteredBackoffMs(lease.receiveCount, this.#backoff, this.#jitter),
      );
      return;
    }

    const links = await this.#admitEveryLink(body, unit);

    // The mark claims the report, so it goes in before the report.
    //
    // A lease expires, so the queue can give this one message to two workers
    // at once. The parsed check above cannot stop that. It reads the row, and
    // the whole parse runs before either worker writes it, so both workers
    // pass it and one page is reported twice. This call ends the row in one
    // step, and only the winner reports.
    //
    // Both workers read the same body and admit the same links, and that costs
    // nothing. The frontier refuses every link the other one already took.
    //
    // The price is one window, two statements wide. A crash between this mark
    // and the report loses that one line, because the redelivery reads the row
    // as parsed. The old order had no such window, and reported a page twice
    // for the whole width of a parse.
    if (!(await this.#urlStore.markParsedIfCrawled(unit.key))) {
      // The other worker reports this page, and deletes the body after it.
      await this.#queue.ack(lease.receipt);
      return;
    }

    // Every link is admitted before the ack, for the reason in
    // `FetchWorker.#storeAndQueueForParse`.
    await this.#reporter.page({ url: unit.url, depth: unit.depth, links });
    await this.#queue.ack(lease.receipt);

    // Nothing reads the body after this so it can be deleted.
    await this.#htmlBodyStore.delete(unit.bodyRef);
  }

  async #firstUrlWithSameBody(unit: ParseUnit): Promise<string | null> {
    const first = await this.#urlStore.findByHash(unit.contentHash);
    if (first === null || first.key === unit.key) return null;
    return first.url;
  }

  async #admitEveryLink(body: string, unit: ParseUnit): Promise<LinkReport[]> {
    const pageUrl = new URL(unit.url);
    const reports: LinkReport[] = [];

    // One at a time, not through `Promise.all`. Two links to one page must
    // give one `followed` and one `duplicate`, and the report must name them
    // in the order the page wrote them.
    for (const href of extractUniqueHrefs(body)) {
      const url = resolveHref(href, pageUrl);

      // The URL parser refused the href, such as `http://[`. The crawler
      // cannot name that link, so it is skipped and not external.
      if (url === null) {
        reports.push({ href, url: null, outcome: Outcome.Skipped });
        continue;
      }

      reports.push({ href, url: url.href, outcome: await this.#frontier.admit(url, unit.depth + 1) });
    }

    return reports;
  }
}
