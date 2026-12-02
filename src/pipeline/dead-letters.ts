import type { WorkQueue } from '../queue/work-queue.ts';
import { NoteKind } from '../report/reporter.ts';
import type { Reporter } from '../report/reporter.ts';
import type { UrlStore } from '../store/url-store.ts';
import type { CrawlUnit, ParseUnit } from './units.ts';

export interface DeadLetterOptions {
  readonly crawlQueue: WorkQueue<CrawlUnit>;
  readonly parseQueue: WorkQueue<ParseUnit>;
  readonly urlStore: UrlStore;
  readonly reporter: Reporter;
  readonly maxReceives: number;
}

/**
 * Gives an ending to every page the queues gave up on.
 *
 * Runs once, after `crawl` returns. Both queues are drained by then, so
 * nothing joins the dead list while this reads it.
 */
export async function reportDeadLetters(options: DeadLetterOptions): Promise<void> {
  const { maxReceives } = options;

  const noAnswer = `no answer after ${maxReceives} tries`;

  for (const unit of await options.crawlQueue.deadLetters()) {
    await options.urlStore.markFailed(unit.key, noAnswer);
    await options.reporter.note({ url: unit.url, kind: NoteKind.GaveUp, detail: noAnswer });
  }

  for (const unit of await options.parseQueue.deadLetters()) {
    // The row stays `crawled`, and that is not a mistake: a worker really did
    // fetch the page and the body really got to the store. Only the links are
    // missing, and `crawled` says exactly that. A failed row would also lie to
    // the hash index, which still names this URL as the one page that carried
    // its body.
    //
    // The summary counts this row, so a page whose parse died is visible
    // beside the pages that reached `parsed`.

    await options.reporter.note({
      url: unit.url,
      kind: NoteKind.GaveUp,
      detail: `body didn't parse after ${maxReceives} tries`,
    });
  }
}
