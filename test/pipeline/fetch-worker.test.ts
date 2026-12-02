import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { FetchWorker } from '../../src/pipeline/fetch-worker.ts';
import { Frontier } from '../../src/pipeline/frontier.ts';
import { InMemoryRateLimiter } from '../../src/politeness/in-memory-rate-limiter.ts';
import { allowAllRobots } from '../../src/politeness/robots-policy.ts';
import type { RobotsPolicy } from '../../src/politeness/robots-policy.ts';
import type { CrawlUnit, ParseUnit } from '../../src/pipeline/units.ts';
import { InMemoryQueue } from '../../src/queue/in-memory-queue.ts';
import { NoteKind } from '../../src/report/reporter.ts';
import { contentHashOf } from '../../src/store/content-hash.ts';
import { InMemoryHtmlBodyStore } from '../../src/store/in-memory-html-body-store.ts';
import { InMemoryUrlStore } from '../../src/store/in-memory-url-store.ts';
import { UrlStatus } from '../../src/store/url-store.ts';
import { admitAll, depthCap } from '../../src/url/admission.ts';
import type { AdmissionPolicy } from '../../src/url/admission.ts';
import { hostScope } from '../../src/url/scope.ts';
import { FakeFetcher } from '../fetch/fake-fetcher.ts';
import type { Jitter } from '../../src/pipeline/jitter.ts';
import { drain, recordingQueue, TestClock } from '../queue/fakes.ts';
import { jitterFraction, noJitter } from './fakes.ts';
import { recordingUrlStore } from '../store/fakes.ts';
import { fakeRobotsPolicy } from '../politeness/fake-robots-policy.ts';
import { FakeReporter } from '../report/fake-reporter.ts';

const HOME = 'https://a.com/';

describe('FetchWorker', () => {
  let clock: TestClock;
  let store: InMemoryUrlStore;
  let htmlBodies: InMemoryHtmlBodyStore;
  let crawlQueue: InMemoryQueue<CrawlUnit>;
  let parseQueue: InMemoryQueue<ParseUnit>;
  let fetcher: FakeFetcher;
  let reporter: FakeReporter;
  let frontier: Frontier;
  let worker: FetchWorker;
  let calls: string[];
  let rateLimiter: InMemoryRateLimiter;

  /**
   * Builds a worker over fresh queues and fresh stores. The default jitter adds
   * nothing, so a test asserts the delay it asks for.
   */
  const build = (
    policy: AdmissionPolicy = admitAll,
    robotsPolicy: RobotsPolicy = allowAllRobots,
    jitter: Jitter = noJitter,
  ): void => {
    clock = new TestClock();
    store = new InMemoryUrlStore();
    htmlBodies = new InMemoryHtmlBodyStore();
    crawlQueue = new InMemoryQueue<CrawlUnit>({ leaseMs: 10_000, maxReceives: 3, clock });
    parseQueue = new InMemoryQueue<ParseUnit>({ leaseMs: 10_000, maxReceives: 3, clock });
    fetcher = new FakeFetcher();
    reporter = new FakeReporter();
    calls = [];
    rateLimiter = new InMemoryRateLimiter(clock);
    frontier = new Frontier({ scope: hostScope(new URL(HOME)), policy, urlStore: store, queue: crawlQueue });
    worker = new FetchWorker({
      queue: recordingQueue(crawlQueue, 'crawl', calls),
      parseQueue: recordingQueue(parseQueue, 'parse', calls),
      fetcher,
      htmlBodyStore: htmlBodies,
      urlStore: recordingUrlStore(store, calls),
      frontier,
      reporter,
      robotsPolicy,
      rateLimiter,
      backoff: { baseMs: 100, maxMs: 1000 },
      jitter,
    });
  };

  /** Every unit the parse queue holds, in order. */
  const parseUnits = async (): Promise<ParseUnit[]> => drain(parseQueue);

  /** Every unit the crawl queue holds, in order. */
  const crawlUnits = async (): Promise<CrawlUnit[]> => drain(crawlQueue);

  beforeEach(() => build());

  test('an empty queue gives no work', async () => {
    assert.equal(await worker.runOnce(), false);
  });

  test('a page is fetched, stored, and handed to the parse stage', async () => {
    fetcher.page(HOME, '<a href="/x">x</a>');
    await frontier.admit(new URL(HOME), 0);

    assert.equal(await worker.runOnce(), true);

    assert.deepEqual(fetcher.requested, [HOME]);

    const units = await parseUnits();
    assert.equal(units.length, 1);
    assert.equal(units[0]?.key, HOME);
    assert.equal(units[0]?.url, HOME);
    assert.equal(units[0]?.depth, 0);
    assert.equal(units[0]?.contentHash, contentHashOf('<a href="/x">x</a>'));

    // The test reads the body through the store. It does not compare the
    // reference with the key or with the hash. Only the store makes a
    // reference, and each adapter makes a different one. A file store names a
    // file, and an S3 store names an object. A test that read the reference
    // itself would test the adapter and not the worker.
    assert.equal(await htmlBodies.get(units[0]?.bodyRef ?? ''), '<a href="/x">x</a>');
  });

  test('the body reaches the body store, whole', async () => {
    fetcher.page(HOME, '<html>hello</html>');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    const [unit] = await parseUnits();
    assert.equal(await htmlBodies.get(unit?.bodyRef ?? ''), '<html>hello</html>');
  });

  test('the row is marked crawled, with a body reference and a hash', async () => {
    fetcher.page(HOME, '<html>hello</html>');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    const row = await store.get(HOME);
    assert.equal(row?.status, UrlStatus.Crawled);
    // The row holds a reference the store can read, whatever the adapter.
    assert.equal(await htmlBodies.get(row?.bodyRef ?? ''), '<html>hello</html>');
    assert.equal(row?.contentHash, contentHashOf('<html>hello</html>'));
  });

  test('two pages with one body get one hash', async () => {
    fetcher.page(HOME, 'same').page('https://a.com/copy', 'same');
    await frontier.admit(new URL(HOME), 0);
    await frontier.admit(new URL('https://a.com/copy'), 1);
    await worker.runOnce();
    await worker.runOnce();

    const first = await store.get(HOME);
    const second = await store.get('https://a.com/copy');
    assert.equal(first?.contentHash, second?.contentHash);
  });

  test('two urls with one body write one object, and share one reference', async () => {
    // The hash names the body, so the second write lands on the first object.
    // That is the whole saving. Nothing here builds the name.
    fetcher.page(HOME, 'same').page('https://a.com/copy', 'same');
    await frontier.admit(new URL(HOME), 0);
    await frontier.admit(new URL('https://a.com/copy'), 1);
    await worker.runOnce();
    await worker.runOnce();

    assert.equal(await htmlBodies.countBodies(), 1);
    assert.equal((await store.get(HOME))?.bodyRef, (await store.get('https://a.com/copy'))?.bodyRef);
  });

  test('a body another url already owns is not written again', async () => {
    // The parse stage deletes the body once it acks. A copy fetched after that
    // used to write the object a second time, and nothing deleted it again.
    fetcher.page(HOME, 'same').page('https://a.com/copy', 'same');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    // The parse stage does this once it has read the links.
    const owned = (await store.get(HOME))?.bodyRef ?? '';
    await htmlBodies.delete(owned);

    await frontier.admit(new URL('https://a.com/copy'), 1);
    await worker.runOnce();

    assert.equal(await htmlBodies.countBodies(), 0);
    assert.equal((await store.get('https://a.com/copy'))?.bodyRef, owned);
  });

  test('one url whose body changed writes a second object, and the row moves to it', async () => {
    // The honest cost of naming a body after itself. An expired lease causes
    // a second fetch. A page that changed between the two leaves the first
    // body with nothing that points at it. See `HtmlBodyStore.put`.
    fetcher.page(HOME, 'first').page(HOME, 'second');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();
    // The page comes round again. A lease that expired mid fetch does this,
    // and the store's "second write of a key wins" rule covers it.
    await crawlQueue.send({ key: HOME, url: HOME, depth: 0 });
    await worker.runOnce();

    assert.equal(await htmlBodies.countBodies(), 2);
    assert.equal(await htmlBodies.get((await store.get(HOME))?.bodyRef ?? ''), 'second');
  });

  test('a page that is done leaves the crawl queue empty', async () => {
    fetcher.page(HOME, '');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    assert.equal(await crawlQueue.unfinishedCount(), 0);
  });

  test('the parse message is sent before the crawl message is acked', async () => {
    // The crawl ends when both queues are empty. The other order leaves a
    // moment when both are empty and the page is not yet parsed.
    fetcher.page(HOME, '');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    assert.deepEqual(calls, ['url.markCrawled', 'parse.send', 'crawl.ack']);
    assert.equal(await parseQueue.unfinishedCount(), 1);
  });

  test('the row is marked crawled before the parse message is sent', async () => {
    // The parse stage deletes the body after it acks, and the copy branch acks
    // without reading. That is safe only because the hash index already names
    // an owner when any parse runs. The order here is what makes it true.
    fetcher.page(HOME, '');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    assert.deepEqual(calls.slice(0, 2), ['url.markCrawled', 'parse.send']);
  });

  test('the depth of the page travels to the parse stage', async () => {
    fetcher.page('https://a.com/deep', '');
    await frontier.admit(new URL('https://a.com/deep'), 4);
    await worker.runOnce();

    assert.equal((await parseUnits())[0]?.depth, 4);
  });

  test('a body that is not html is ignored, and never parsed', async () => {
    fetcher.notHtml('https://a.com/doc.pdf', 'application/pdf');
    await frontier.admit(new URL('https://a.com/doc.pdf'), 1);
    await worker.runOnce();

    assert.equal(await parseQueue.unfinishedCount(), 0);
    assert.equal(await htmlBodies.countBodies(), 0);

    const row = await store.get('https://a.com/doc.pdf');
    assert.equal(row?.status, UrlStatus.Ignored);
    assert.equal(row?.reason, 'application/pdf');
  });

  test('a body that is not html is reported', async () => {
    fetcher.notHtml('https://a.com/doc.pdf', 'application/pdf');
    await frontier.admit(new URL('https://a.com/doc.pdf'), 1);
    await worker.runOnce();

    assert.deepEqual(reporter.notes, [
      { url: 'https://a.com/doc.pdf', kind: NoteKind.NotHtml, detail: 'application/pdf' },
    ]);
  });

  test('a redirect admits its target, and it costs a hop', async () => {
    fetcher.redirect('https://a.com/about', 301, '/about/');
    await frontier.admit(new URL('https://a.com/about'), 2);
    await worker.runOnce();

    assert.deepEqual(await crawlUnits(), [
      { key: 'https://a.com/about/', url: 'https://a.com/about/', depth: 3 },
    ]);
  });

  test('a redirect at the depth cap loses its target', async () => {
    // The crawler treats a redirect as an ordinary link. That is the cost of
    // giving it no special case.
    build(depthCap(2));
    fetcher.redirect('https://a.com/about', 301, '/about/');
    await frontier.admit(new URL('https://a.com/about'), 2);
    await worker.runOnce();

    assert.equal(await crawlQueue.unfinishedCount(), 0);
  });

  test('a redirect off the host is not followed', async () => {
    fetcher.redirect(HOME, 302, 'https://b.com/');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    assert.equal(await crawlQueue.unfinishedCount(), 0);
    assert.equal(await store.countUrls(), 1);
  });

  test('a redirect is reported with the target it resolved to', async () => {
    fetcher.redirect('https://a.com/about', 301, '/about/');
    await frontier.admit(new URL('https://a.com/about'), 0);
    await worker.runOnce();

    assert.deepEqual(reporter.notes, [
      {
        url: 'https://a.com/about',
        kind: NoteKind.Redirect,
        detail: '301 to https://a.com/about/',
      },
    ]);
  });

  test('a redirect ends the row it came from', async () => {
    fetcher.redirect('https://a.com/about', 301, '/about/');
    await frontier.admit(new URL('https://a.com/about'), 0);
    await worker.runOnce();

    const row = await store.get('https://a.com/about');
    assert.equal(row?.status, UrlStatus.Ignored);
    assert.equal(row?.reason, '301 to /about/');
  });

  test('a failure status is recorded and reported, and not retried', async () => {
    fetcher.httpError('https://a.com/gone', 404);
    await frontier.admit(new URL('https://a.com/gone'), 1);
    await worker.runOnce();

    const row = await store.get('https://a.com/gone');
    assert.equal(row?.status, UrlStatus.Failed);
    assert.equal(row?.reason, 'status 404');
    assert.equal(await crawlQueue.unfinishedCount(), 0);
    assert.equal(await parseQueue.unfinishedCount(), 0);
    assert.deepEqual(reporter.notes, [
      { url: 'https://a.com/gone', kind: NoteKind.HttpError, detail: 'status 404' },
    ]);
  });

  test('a transport error keeps the page in the queue', async () => {
    fetcher.transportError(HOME, 'ECONNREFUSED');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    assert.equal(await crawlQueue.unfinishedCount(), 1);
    assert.deepEqual(reporter.notes, [
      { url: HOME, kind: NoteKind.TransportError, detail: 'ECONNREFUSED (try 1)' },
    ]);
  });

  test('a transport error makes the worker wait before it asks again', async () => {
    // Halfway up a first ceiling of 100 is a wait of 50.
    build(admitAll, allowAllRobots, jitterFraction(0.5));
    fetcher.transportError(HOME, 'ECONNREFUSED').page(HOME, '');
    await frontier.admit(new URL(HOME), 0);
    await worker.runOnce();

    // The backoff hides the message, so no worker takes it now.
    assert.equal(await worker.runOnce(), false);

    clock.advance(50);
    assert.equal(await worker.runOnce(), true);
    assert.deepEqual(fetcher.requested, [HOME, HOME]);
    assert.equal(await parseQueue.unfinishedCount(), 1);
  });

  test('each try waits twice as long as the last', async () => {
    // The ceiling doubles, so one point on it doubles too.
    build(admitAll, allowAllRobots, jitterFraction(0.5));
    fetcher.transportError(HOME, 'down').transportError(HOME, 'down').page(HOME, '');
    await frontier.admit(new URL(HOME), 0);

    await worker.runOnce();
    clock.advance(50);
    await worker.runOnce();

    // The second wait is 100, so 50 is not enough.
    clock.advance(50);
    assert.equal(await worker.runOnce(), false);
    clock.advance(50);
    assert.equal(await worker.runOnce(), true);
  });

  test('a page that never answers stops after the queue gives up', async () => {
    fetcher.transportError(HOME, 'down');
    await frontier.admit(new URL(HOME), 0);

    for (let tries = 0; tries < 4; tries += 1) {
      await worker.runOnce();
      clock.advance(1000);
    }

    assert.equal(await crawlQueue.unfinishedCount(), 0);
    assert.deepEqual(await crawlQueue.deadLetters(), [{ key: HOME, url: HOME, depth: 0 }]);
  });
  test('a url robots.txt refuses is ignored, not failed', async () => {
    // Nothing failed. The crawler asked for nothing, and the host works
    // exactly as it asked to.
    build(admitAll, fakeRobotsPolicy({ refuse: ['/admin'] }));
    await frontier.admit(new URL('https://a.com/admin'), 0);

    await worker.runOnce();

    const row = await store.get('https://a.com/admin');
    assert.equal(row?.status, UrlStatus.Ignored);
    assert.equal(row?.reason, 'robots.txt');
  });

  test('a url robots.txt refuses is reported and never parsed', async () => {
    build(admitAll, fakeRobotsPolicy({ refuse: ['/admin'] }));
    await frontier.admit(new URL('https://a.com/admin'), 0);

    await worker.runOnce();

    assert.deepEqual(reporter.notes, [
      { url: 'https://a.com/admin', kind: NoteKind.Disallowed, detail: 'robots.txt' },
    ]);
    assert.equal(await parseQueue.unfinishedCount(), 0);
    assert.equal(await crawlQueue.unfinishedCount(), 0);
  });

  test('a url robots.txt allows is fetched as usual', async () => {
    build(admitAll, fakeRobotsPolicy({ refuse: ['/admin'] }));
    fetcher.page(HOME, '<p>home</p>');
    await frontier.admit(new URL(HOME), 0);

    await worker.runOnce();

    assert.deepEqual(reporter.notes, []);
    assert.equal(await parseQueue.unfinishedCount(), 1);
  });

  test('a host that is not ready gets its page back, delayed', async () => {
    // The rule the stage rests on. The worker does not sleep. It gives the
    // message back with the wait on it, and it is free at once.
    build(admitAll, fakeRobotsPolicy({ crawlDelayMs: 1000 }));
    fetcher.page(HOME, '').page('https://a.com/x', '');
    await frontier.admit(new URL(HOME), 0);
    await frontier.admit(new URL('https://a.com/x'), 0);

    await worker.runOnce();
    await worker.runOnce();

    // The worker fetched one page. It deferred the second, which still
    // counts.
    assert.deepEqual(fetcher.requested, [HOME]);
    assert.equal(await crawlQueue.unfinishedCount(), 1);
    assert.deepEqual(await crawlQueue.stats(), { visible: 0, leased: 0, delayed: 1, dead: 0 });
  });

  test('the page comes back when the crawl delay has passed', async () => {
    build(admitAll, fakeRobotsPolicy({ crawlDelayMs: 1000 }));
    fetcher.page(HOME, '').page('https://a.com/x', '');
    await frontier.admit(new URL(HOME), 0);
    await frontier.admit(new URL('https://a.com/x'), 0);
    await worker.runOnce();
    await worker.runOnce();

    // Not yet. The host asked for a whole second.
    clock.advance(999);
    assert.equal(await worker.runOnce(), false);

    clock.advance(1);
    assert.equal(await worker.runOnce(), true);
    assert.deepEqual(fetcher.requested, [HOME, 'https://a.com/x']);
  });

  test('a wait for a turn gets a little added to it', async () => {
    // Workers told the same wait would otherwise all wake at one instant.
    build(admitAll, fakeRobotsPolicy({ crawlDelayMs: 1000 }), jitterFraction(0.5));
    fetcher.page(HOME, '').page('https://a.com/x', '');
    await frontier.admit(new URL(HOME), 0);
    await frontier.admit(new URL('https://a.com/x'), 0);
    await worker.runOnce();
    await worker.runOnce();

    // Half of the 100 a worker may add, and it never takes any away.
    clock.advance(1049);
    assert.equal(await worker.runOnce(), false);

    clock.advance(1);
    assert.equal(await worker.runOnce(), true);
  });

  test('a page held by a crawl delay never reaches the dead list', async () => {
    // A crawl delay is not a failure. The queue stops after three tries here,
    // so a page that waits four turns dies if a wait counts. See
    // `DeferOptions.countsAsTry`.
    build(admitAll, fakeRobotsPolicy({ crawlDelayMs: 1000 }));
    fetcher.page(HOME, '').page('https://a.com/x', '');
    await frontier.admit(new URL(HOME), 0);
    await frontier.admit(new URL('https://a.com/x'), 0);
    await worker.runOnce();

    // `/x` is refused its turn again and again while the clock crawls.
    for (let turn = 0; turn < 5; turn += 1) {
      clock.advance(100);
      await worker.runOnce();
    }

    assert.deepEqual(await crawlQueue.deadLetters(), []);
    assert.deepEqual(reporter.notes, []);

    // And it is still fetched once the host is ready.
    clock.advance(500);
    assert.equal(await worker.runOnce(), true);
    assert.deepEqual(fetcher.requested, [HOME, 'https://a.com/x']);
  });

  test('a host with no crawl delay is fetched at once', async () => {
    build(admitAll, fakeRobotsPolicy({ crawlDelayMs: 0 }));
    fetcher.page(HOME, '').page('https://a.com/x', '');
    await frontier.admit(new URL(HOME), 0);
    await frontier.admit(new URL('https://a.com/x'), 0);

    await worker.runOnce();
    await worker.runOnce();

    assert.deepEqual(fetcher.requested, [HOME, 'https://a.com/x']);
  });

  test('robots is asked before the rate limiter takes a turn', async () => {
    // A refused URL must not spend the host's turn. The next page then waits
    // a crawl delay for a request nobody made.
    build(admitAll, fakeRobotsPolicy({ refuse: ['/admin'], crawlDelayMs: 1000 }));
    fetcher.page(HOME, '');
    await frontier.admit(new URL('https://a.com/admin'), 0);
    await frontier.admit(new URL(HOME), 0);

    await worker.runOnce();
    await worker.runOnce();

    assert.deepEqual(fetcher.requested, [HOME]);
  });

  test('a stopped worker gives its page back untouched', async () => {
    // The signal arrives after `receive` took the lease. The worker never
    // asks the server, and the page goes back to the front of the queue. So a
    // second crawler takes it now, not after the lease expires.
    fetcher.page(HOME, '');
    await frontier.admit(new URL(HOME), 0);

    assert.equal(await worker.runOnce(AbortSignal.abort()), true);

    assert.deepEqual(fetcher.requested, []);
    assert.deepEqual(await crawlQueue.stats(), { visible: 1, leased: 0, delayed: 0, dead: 0 });
  });

  test('a stopped worker does not spend a try on the page it gives back', async () => {
    // A signal is not a try. The worker touched nothing, so the delivery must
    // not count towards the dead list. Otherwise four restarts kill a healthy
    // page. See `DeferOptions`.
    fetcher.page(HOME, '');
    await frontier.admit(new URL(HOME), 0);

    await worker.runOnce(AbortSignal.abort());

    const lease = await crawlQueue.receive();
    assert.equal(lease?.receiveCount, 1);
  });
});
