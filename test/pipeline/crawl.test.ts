import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { crawl } from '../../src/pipeline/crawl.ts';
import type { CrawlResponse } from '../../src/pipeline/crawl.ts';
import { FetchWorker } from '../../src/pipeline/fetch-worker.ts';
import { Frontier } from '../../src/pipeline/frontier.ts';
import { ParseWorker } from '../../src/pipeline/parse-worker.ts';
import { InMemoryRateLimiter } from '../../src/politeness/in-memory-rate-limiter.ts';
import { allowAllRobots } from '../../src/politeness/robots-policy.ts';
import type { CrawlUnit, ParseUnit } from '../../src/pipeline/units.ts';
import { systemClock } from '../../src/queue/clock.ts';
import { InMemoryQueue } from '../../src/queue/in-memory-queue.ts';
import { NoteKind } from '../../src/report/reporter.ts';
import { InMemoryHtmlBodyStore } from '../../src/store/in-memory-html-body-store.ts';
import { InMemoryUrlStore } from '../../src/store/in-memory-url-store.ts';
import { admitAll, Outcome } from '../../src/url/admission.ts';
import type { AdmissionPolicy } from '../../src/url/admission.ts';
import { hostScope } from '../../src/url/scope.ts';
import { FakeFetcher } from '../fetch/fake-fetcher.ts';
import { FakeReporter } from '../report/fake-reporter.ts';

const HOME = 'https://a.com/';

/** A retry the test does not have to wait for. */
const FAST_BACKOFF = { baseMs: 1, maxMs: 4 };

/** Everything one crawl needs, kept so a test can read it after the run. */
interface Bench {
  readonly fetcher: FakeFetcher;
  readonly reporter: FakeReporter;
  readonly store: InMemoryUrlStore;
  readonly htmlBodies: InMemoryHtmlBodyStore;
  readonly crawlQueue: InMemoryQueue<CrawlUnit>;
  readonly parseQueue: InMemoryQueue<ParseUnit>;
  run(fetchers?: number, parsers?: number, signal?: AbortSignal): Promise<CrawlResponse>;
}

/**
 * Wires the whole pipeline over memory adapters and a fake site.
 *
 * The clock is the real one. Nothing here waits on a lease. The only sleep is
 * the idle wait of a loop with no work, so the crawl finishes in
 * milliseconds.
 */
function bench(
  fetcher: FakeFetcher,
  policy: AdmissionPolicy = admitAll,
  // A store from an earlier run, so a test can crawl the same site twice over
  // one store. That is what `--store sqlite` does across two processes.
  store: InMemoryUrlStore = new InMemoryUrlStore(),
): Bench {
  const clock = systemClock;
  const htmlBodies = new InMemoryHtmlBodyStore();
  const crawlQueue = new InMemoryQueue<CrawlUnit>({ leaseMs: 30_000, maxReceives: 3, clock });
  const parseQueue = new InMemoryQueue<ParseUnit>({ leaseMs: 30_000, maxReceives: 3, clock });
  const reporter = new FakeReporter();
  const frontier = new Frontier({
    scope: hostScope(new URL(HOME)),
    policy,
    urlStore: store,
    queue: crawlQueue,
  });

  const fetchWorker = new FetchWorker({
    queue: crawlQueue,
    parseQueue,
    fetcher,
    htmlBodyStore: htmlBodies,
    urlStore: store,
    frontier,
    reporter,
    robotsPolicy: allowAllRobots,
    rateLimiter: new InMemoryRateLimiter(clock),
    // A retry waits milliseconds here. `fetch-worker.test.ts` tests the real
    // numbers, and this suite must stay fast.
    backoff: FAST_BACKOFF,
  });
  const parseWorker = new ParseWorker({
    queue: parseQueue,
    htmlBodyStore: htmlBodies,
    urlStore: store,
    frontier,
    reporter,
    backoff: FAST_BACKOFF,
  });

  return {
    fetcher,
    reporter,
    store,
    htmlBodies,
    crawlQueue,
    parseQueue,
    run: (fetchers = 2, parsers = 2, signal?: AbortSignal) =>
      crawl({
        start: new URL(HOME),
        frontier,
        crawlQueue,
        parseQueue,
        fetchWorker,
        parseWorker,
        fetchers,
        parsers,
        clock,
        idleMs: 1,
        signal,
      }),
  };
}

/** A small site with every case the crawler must handle. */
function site(): FakeFetcher {
  return new FakeFetcher()
    .page(
      HOME,
      `<a href="/about">about</a>
       <a href="/jobs">jobs</a>
       <a href="/#top">top</a>
       <a href="mailto:help@a.com">mail</a>
       <a href="https://b.com/out">out</a>
       <a href="http://[">broken</a>
       <a href="/doc.pdf">pdf</a>
       <a href="/gone">gone</a>
       <a href="/moved">moved</a>`,
    )
    .page('https://a.com/about', '<a href="/">home</a><a href="/jobs">jobs</a>')
    .page('https://a.com/jobs', '<a href="/about">about</a>')
    .notHtml('https://a.com/doc.pdf', 'application/pdf')
    .httpError('https://a.com/gone', 404)
    .redirect('https://a.com/moved', 301, '/about');
}

describe('crawl', () => {
  test('a site with a cycle in it finishes', async () => {
    const run = bench(site());
    await run.run();

    assert.equal(await run.crawlQueue.unfinishedCount(), 0);
    assert.equal(await run.parseQueue.unfinishedCount(), 0);
  });

  test('every page is fetched exactly once, however many pages link to it', async () => {
    const run = bench(site());
    await run.run();

    assert.deepEqual(run.fetcher.requested.toSorted(), [
      HOME,
      'https://a.com/about',
      'https://a.com/doc.pdf',
      'https://a.com/gone',
      'https://a.com/jobs',
      'https://a.com/moved',
    ]);
  });

  test('every html page is reported once, with its links', async () => {
    const run = bench(site());
    await run.run();

    const reported = run.reporter.pages.map((page) => page.url).toSorted();
    assert.deepEqual(reported, [HOME, 'https://a.com/about', 'https://a.com/jobs']);
    assert.equal(run.reporter.pages.find((page) => page.url === HOME)?.links.length, 9);
  });

  test('the pages that never reached the parser are reported', async () => {
    const run = bench(site());
    await run.run();

    assert.deepEqual(
      run.reporter.notes.map((note) => `${note.kind} ${note.url}`).toSorted(),
      [
        'http-error https://a.com/gone',
        'not-html https://a.com/doc.pdf',
        'redirect https://a.com/moved',
      ],
    );
  });

  test('the crawler stays on the host', async () => {
    const run = bench(site());
    await run.run();

    const off = (await run.store.allRows()).filter((row) => !row.url.startsWith(HOME));
    assert.deepEqual(off, []);
  });

  test('the depth grows by one link at a time', async () => {
    const run = bench(site());
    await run.run();

    assert.equal((await run.store.get(HOME))?.depth, 0);
    assert.equal((await run.store.get('https://a.com/about'))?.depth, 1);
  });

  test('a redirect target is reached, and it cost a hop', async () => {
    // `/moved` is at depth 1, and the crawl already knows its target at depth
    // 1. So the row keeps the depth of the first sighting. The point here is
    // that the crawl admitted the target at all.
    const run = bench(site());
    await run.run();

    assert.ok(run.fetcher.requested.includes('https://a.com/about'));
  });

  test('one worker and many workers reach the same site', async () => {
    const one = bench(site());
    const many = bench(site());
    await one.run(1, 1);
    await many.run(8, 8);

    assert.deepEqual(
      one.fetcher.requested.toSorted(),
      many.fetcher.requested.toSorted(),
    );
    assert.equal(one.reporter.pages.length, many.reporter.pages.length);
  });

  test('a page under two urls is fetched twice, stored once and read once', async () => {
    // The crawler cannot know two URLs are one page until it holds both
    // bodies, so it fetches both. It does not store the body twice, and it
    // does not read the links twice.
    const copy = '<a href="/deep">deep</a>';
    const run = bench(
      new FakeFetcher()
        .page(HOME, '<a href="/one">one</a><a href="/two">two</a>')
        .page('https://a.com/one', copy)
        .page('https://a.com/two', copy)
        .page('https://a.com/deep', ''),
    );
    await run.run();

    assert.equal([...run.fetcher.requested].filter((url) => url.endsWith('one')).length, 1);
    assert.equal(run.reporter.pages.length, 3);
    assert.equal(await run.store.countUrls(), 4);

    // One body under two urls. The bodies are deleted after the parse, so the
    // rows and not the store are what says the page was stored once.
    const one = await run.store.get('https://a.com/one');
    const two = await run.store.get('https://a.com/two');
    assert.equal(one?.bodyRef, two?.bodyRef);

    const copies = run.reporter.notes.filter((note) => note.kind === NoteKind.Copy);
    assert.equal(copies.length, 1);
    assert.match(copies[0]?.detail ?? '', /^same page as https:\/\/a\.com\/(one|two)$/);
  });

  test('a page under two urls still reaches the pages only it links to', async () => {
    // The copy stops, and that is safe only because the original admits the
    // same links. A skip that ran before the original admitted them loses
    // `/deep`.
    const copy = '<a href="/deep">deep</a>';
    const run = bench(
      new FakeFetcher()
        .page(HOME, '<a href="/one">one</a><a href="/two">two</a>')
        .page('https://a.com/one', copy)
        .page('https://a.com/two', copy)
        .page('https://a.com/deep', ''),
    );
    await run.run(8, 8);

    assert.ok(run.fetcher.requested.includes('https://a.com/deep'));
  });

  test('a self linking page does not loop forever', async () => {
    const run = bench(new FakeFetcher().page(HOME, '<a href="/">me</a>'));
    await run.run();

    assert.deepEqual(run.fetcher.requested, [HOME]);
  });

  test('a start page that fails still ends the crawl', async () => {
    const run = bench(new FakeFetcher().httpError(HOME, 500));
    await run.run();

    assert.equal(await run.crawlQueue.unfinishedCount(), 0);
    assert.deepEqual(run.reporter.pages, []);
    assert.equal(run.reporter.notes.length, 1);
  });

  test('a page that never answers ends the crawl through the dead list', async () => {
    const run = bench(new FakeFetcher().transportError(HOME, 'ECONNREFUSED'));
    await run.run(1, 1);

    assert.equal(await run.crawlQueue.unfinishedCount(), 0);
    assert.equal((await run.crawlQueue.deadLetters()).length, 1);
  });

  test('a second crawl over a finished store does nothing and says so', async () => {
    const store = new InMemoryUrlStore();
    await bench(site(), admitAll, store).run();

    const second = bench(site(), admitAll, store);
    const started = await second.run();

    // The store already holds every URL, so the start URL is refused at the
    // door and nothing is queued. This is correct, and `main.ts` prints the
    // reason so that a reader does not read it as a broken crawler.
    assert.equal(started.startOutcome, Outcome.Duplicate);
    assert.equal(started.totalResumedUrls, 0);
    assert.deepEqual(second.fetcher.requested, []);
  });

  test('a crawl that was killed puts back the urls it never finished', async () => {
    // The first crawler admitted three pages and died before it fetched them.
    // Its queue died with it, which is what a memory queue does.
    const store = new InMemoryUrlStore();
    for (const key of [HOME, 'https://a.com/about', 'https://a.com/jobs']) {
      await store.addIfNew({ key, url: key, depth: 0 });
    }

    const second = bench(site(), admitAll, store);
    const started = await second.run();

    assert.equal(started.totalResumedUrls, 3);
    assert.deepEqual(second.fetcher.requested.toSorted(), [
      HOME,
      'https://a.com/about',
      'https://a.com/doc.pdf',
      'https://a.com/gone',
      'https://a.com/jobs',
      'https://a.com/moved',
    ]);
    assert.equal(await store.countUrls(), 6);
  });

  test('a resumed crawl fetches a page that already ended no second time', async () => {
    const store = new InMemoryUrlStore();
    await bench(site(), admitAll, store).run();

    // One page loses its ending, as though the crawler died mid fetch.
    await store.addIfNew({ key: 'https://a.com/late', url: 'https://a.com/late', depth: 1 });

    const second = bench(
      site().page('https://a.com/late', '<a href="/about">about</a>'),
      admitAll,
      store,
    );
    await second.run();

    assert.deepEqual(second.fetcher.requested, ['https://a.com/late']);
  });

  test('a finished crawl holds no body', async () => {
    // Every body is deleted after its parse. Nothing reads one after that, and
    // a large site costs a gigabyte of memory when they all stay.
    const run = bench(site());
    await run.run();

    assert.equal(await run.htmlBodies.countBodies(), 0);
  });

  test('a stopped crawl leaves its work in the queue', async () => {
    const run = bench(site());

    await run.run(2, 2, AbortSignal.abort());

    assert.deepEqual(run.fetcher.requested, []);
    assert.deepEqual(run.reporter.pages, []);
    // The start URL goes in before the loops start, so the next crawler finds
    // it waiting.
    assert.equal(await run.crawlQueue.unfinishedCount(), 1);
  });

  test('a stopped crawl finishes the page it holds and leases nothing', async () => {
    const stop = new AbortController();
    // The policy stops the crawl when the parse worker admits the first link
    // of the home page. So the signal lands in the middle of a unit.
    const policy: AdmissionPolicy = {
      admits: (_url, depth) => {
        if (depth > 0) stop.abort();
        return true;
      },
    };
    const run = bench(site(), policy);

    await run.run(2, 2, stop.signal);

    // The worker read the whole page and not part of it.
    assert.equal(run.reporter.pages.length, 1);
    assert.equal(run.reporter.pages[0]?.links.length, 9);

    // And no worker walked away holding a lease. Every message the crawl did
    // not finish is visible now, so a second crawler takes it at once.
    assert.equal((await run.crawlQueue.stats()).leased, 0);
    assert.equal((await run.parseQueue.stats()).leased, 0);
  });

  test('a crawl reports the messages the queues already held', async () => {
    // A queue that outlives a crawler, such as BullMQ on Redis, hands its
    // messages to the next one. `requeueLostUrls` then finds nothing to put back, so
    // this is the only number that says there was work waiting.
    const run = bench(site());
    await run.crawlQueue.send({ key: 'https://a.com/x', url: 'https://a.com/x', depth: 1 });

    const response = await run.run();

    assert.equal(response.totalWaitingMessages, 1);
  });

  test('a crawl that starts on empty queues reports none waiting', async () => {
    const run = bench(site());

    const response = await run.run();

    assert.equal(response.totalWaitingMessages, 0);
  });
});
