import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { reportDeadLetters } from '../../src/pipeline/dead-letters.ts';
import type { CrawlUnit, ParseUnit } from '../../src/pipeline/units.ts';
import { InMemoryQueue } from '../../src/queue/in-memory-queue.ts';
import { NoteKind } from '../../src/report/reporter.ts';
import { InMemoryUrlStore } from '../../src/store/in-memory-url-store.ts';
import { UrlStatus } from '../../src/store/url-store.ts';
import { TestClock } from '../queue/fakes.ts';
import { FakeReporter } from '../report/fake-reporter.ts';

const HOME = 'https://a.com/';
const MAX_RECEIVES = 3;

describe('reportDeadLetters', () => {
  let clock: TestClock;
  let urlStore: InMemoryUrlStore;
  let crawlQueue: InMemoryQueue<CrawlUnit>;
  let parseQueue: InMemoryQueue<ParseUnit>;
  let reporter: FakeReporter;

  beforeEach(() => {
    clock = new TestClock();
    urlStore = new InMemoryUrlStore();
    crawlQueue = new InMemoryQueue<CrawlUnit>({ leaseMs: 1000, maxReceives: MAX_RECEIVES, clock });
    parseQueue = new InMemoryQueue<ParseUnit>({ leaseMs: 1000, maxReceives: MAX_RECEIVES, clock });
    reporter = new FakeReporter();
  });

  const run = (): Promise<void> =>
    reportDeadLetters({ crawlQueue, parseQueue, urlStore, reporter, maxReceives: MAX_RECEIVES });

  /**
   * Takes every message the queue holds, again and again, until the queue
   * stops on all of them. Each pass hides what it took, so one pass is one try
   * for each message.
   */
  const wearOut = async <T>(queue: InMemoryQueue<T>): Promise<void> => {
    for (let pass = 0; pass <= MAX_RECEIVES && (await queue.unfinishedCount()) > 0; pass += 1) {
      for (let lease = await queue.receive(); lease !== null; lease = await queue.receive()) {
        await queue.defer(lease.receipt, 1000);
      }
      clock.advance(2000);
    }
  };

  test('a crawl with nothing dead reports nothing', async () => {
    await run();

    assert.deepEqual(reporter.notes, []);
  });

  test('a page the crawl queue gave up on is marked failed, and is not left pending', async () => {
    // Without this the row stays pending for ever, because the worker that
    // would finish it never gets the message again.
    await urlStore.addIfNew({ key: HOME, url: HOME, depth: 0 });
    await crawlQueue.send({ key: HOME, url: HOME, depth: 0 });
    await wearOut(crawlQueue);
    await run();

    const row = await urlStore.get(HOME);
    assert.equal(row?.status, UrlStatus.Failed);
    assert.equal(row?.reason, `no answer after ${MAX_RECEIVES} tries`);
  });

  test('a page the crawl queue gave up on is reported', async () => {
    await urlStore.addIfNew({ key: HOME, url: HOME, depth: 0 });
    await crawlQueue.send({ key: HOME, url: HOME, depth: 0 });
    await wearOut(crawlQueue);
    await run();

    assert.deepEqual(reporter.notes, [
      { url: HOME, kind: NoteKind.GaveUp, detail: `no answer after ${MAX_RECEIVES} tries` },
    ]);
  });

  test('a page the parse queue gave up on stays crawled, and is not marked failed', async () => {
    // A worker really did fetch the page, and the body really is in the
    // store. Only the links are missing. A failed row also lies to the hash
    // index, which names this URL as the one page that carried its body.
    await urlStore.addIfNew({ key: HOME, url: HOME, depth: 0 });
    await urlStore.markCrawled(HOME, 'ref', 'hash');
    await parseQueue.send({ key: HOME, url: HOME, depth: 0, bodyRef: 'ref', contentHash: 'hash' });
    await wearOut(parseQueue);
    await run();

    const row = await urlStore.get(HOME);
    assert.equal(row?.status, UrlStatus.Crawled);
    assert.equal(row?.bodyRef, 'ref');
    assert.deepEqual(reporter.notes, [
      { url: HOME, kind: NoteKind.GaveUp, detail: `body didn't parse after ${MAX_RECEIVES} tries` },
    ]);
  });

  test('a row the crawler never wrote is not created by the report', async () => {
    // `markFailed` does nothing when the key is unknown, and that is right.
    // A dead message with no row comes from another crawl.
    await crawlQueue.send({ key: HOME, url: HOME, depth: 0 });
    await wearOut(crawlQueue);
    await run();

    assert.equal(await urlStore.countUrls(), 0);
    assert.equal(reporter.notes.length, 1);
  });

  test('every dead page is reported, from both queues', async () => {
    await crawlQueue.send({ key: HOME, url: HOME, depth: 0 });
    await crawlQueue.send({ key: 'https://a.com/x', url: 'https://a.com/x', depth: 1 });
    await wearOut(crawlQueue);
    await parseQueue.send({ key: 'https://a.com/y', url: 'https://a.com/y', depth: 1, bodyRef: 'r', contentHash: 'h' });
    await wearOut(parseQueue);
    await run();

    assert.deepEqual(reporter.notes.map((note) => note.url), [
      HOME,
      'https://a.com/x',
      'https://a.com/y',
    ]);
  });
});
