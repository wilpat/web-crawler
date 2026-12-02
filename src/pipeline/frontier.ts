import type { WorkQueue } from '../queue/work-queue.ts';
import type { UrlStore } from '../store/url-store.ts';
import { Outcome } from '../url/admission.ts';
import type { AdmissionPolicy } from '../url/admission.ts';
import { urlWithoutFragment, urlKey } from '../url/key.ts';
import type { Scope } from '../url/scope.ts';
import type { CrawlUnit } from './units.ts';

export interface FrontierOptions {
  readonly scope: Scope;
  readonly policy: AdmissionPolicy;
  readonly urlStore: UrlStore;
  readonly queue: WorkQueue<CrawlUnit>;
}

/**
 * The one door into the crawl.
 *
 * Nothing else may send to the crawl queue, so a URL reaches a fetch worker
 * only after it passes the scope test, the admission policy and the duplicate
 * test. A second door lets a caller forget one of those, and a crawler that
 * forgets the scope test walks off the site.
 */
export class Frontier {
  readonly #scope: Scope;
  readonly #policy: AdmissionPolicy;
  readonly #urlStore: UrlStore;
  readonly #queue: WorkQueue<CrawlUnit>;

  constructor(options: FrontierOptions) {
    this.#scope = options.scope;
    this.#policy = options.policy;
    this.#urlStore = options.urlStore;
    this.#queue = options.queue;
  }

  /**
   * The order of the four steps is the design. Scope and the policy come
   * first, so an off host URL never fills the URL table. The store admits the
   * key one time only, and only the winner of that reaches the queue.
   */
  async admit(url: URL, depth: number): Promise<Outcome> {
    if (!this.#scope.contains(url)) return Outcome.External;
    if (!this.#policy.admits(url, depth)) return Outcome.Skipped;

    const unit: CrawlUnit = { key: urlKey(url), url: urlWithoutFragment(url), depth };

    // At most once entry, which is not the queue's at least once delivery.
    // See `UrlStore`.
    if (!(await this.#urlStore.addIfNew(unit))) return Outcome.Duplicate;

    await this.#queue.send(unit);
    return Outcome.Followed;
  }

  /**
   * Puts back the URLs a dead crawler left behind, and says how many.
   */
  async requeueLostUrls(): Promise<number> {
    if ((await this.#queue.unfinishedCount()) > 0) return 0;

    const lostRows = await this.#urlStore.pendingRows();
    let requeued = 0;

    // One at a time, because the count must match what actually went back.
    for (const row of lostRows) {
      const url = URL.parse(row.url);
      // The store holds a URL the parser now refuses. Nothing can fetch it.
      if (url === null) continue;
      if (!this.#scope.contains(url)) continue;
      if (!this.#policy.admits(url, row.depth)) continue;

      await this.#queue.send({ key: row.key, url: row.url, depth: row.depth });
      requeued += 1;
    }

    return requeued;
  }
}
