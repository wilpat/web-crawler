import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { Frontier } from '../../src/pipeline/frontier.ts';
import { ParseWorker } from '../../src/pipeline/parse-worker.ts';
import type { CrawlUnit, ParseUnit } from '../../src/pipeline/units.ts';
import { InMemoryQueue } from '../../src/queue/in-memory-queue.ts';
import { NoteKind } from '../../src/report/reporter.ts';
import { contentHashOf } from '../../src/store/content-hash.ts';
import { InMemoryHtmlBodyStore } from '../../src/store/in-memory-html-body-store.ts';
import { InMemoryUrlStore } from '../../src/store/in-memory-url-store.ts';
import { UrlStatus } from '../../src/store/url-store.ts';
import { admitAll, depthCap, Outcome } from '../../src/url/admission.ts';
import type { AdmissionPolicy } from '../../src/url/admission.ts';
import { hostScope } from '../../src/url/scope.ts';
import { drain, recordingQueue, TestClock } from '../queue/fakes.ts';
import { noJitter } from './fakes.ts';
import { recordingHtmlBodyStore, recordingUrlStore } from '../store/fakes.ts';
import { FakeReporter } from '../report/fake-reporter.ts';

const HOME = 'https://a.com/';

describe('ParseWorker', () => {
  let clock: TestClock;
  let store: InMemoryUrlStore;
  let htmlBodyStore: InMemoryHtmlBodyStore;
  let crawlQueue: InMemoryQueue<CrawlUnit>;
  let parseQueue: InMemoryQueue<ParseUnit>;
  let reporter: FakeReporter;
  let frontier: Frontier;
  let worker: ParseWorker;
  let calls: string[];

  const build = (policy: AdmissionPolicy = admitAll): void => {
    clock = new TestClock();
    store = new InMemoryUrlStore();
    htmlBodyStore = new InMemoryHtmlBodyStore();
    crawlQueue = new InMemoryQueue<CrawlUnit>({ leaseMs: 10_000, maxReceives: 3, clock });
    parseQueue = new InMemoryQueue<ParseUnit>({ leaseMs: 10_000, maxReceives: 3, clock });
    reporter = new FakeReporter();
    calls = [];
    frontier = new Frontier({
      scope: hostScope(new URL(HOME)),
      policy,
      urlStore: store,
      queue: recordingQueue(crawlQueue, 'crawl', calls),
    });
    worker = new ParseWorker({
      queue: recordingQueue(parseQueue, 'parse', calls),
      htmlBodyStore: recordingHtmlBodyStore(htmlBodyStore, calls),
      urlStore: recordingUrlStore(store, calls),
      frontier,
      reporter,
      backoff: { baseMs: 100, maxMs: 1000 },
      jitter: noJitter,
    });
  };

  /**
   * Puts one fetched page in front of the worker.
   *
   * It does what the fetch stage does. It admits the URL, names the body by
   * its hash, marks the row crawled, then sends the parse message. It empties
   * the crawl queue after the admit, so a test reads only the links this page
   * adds.
   */
  const givePage = async (url: string, depth: number, html: string): Promise<void> => {
    await frontier.admit(new URL(url), depth);
    await drain(crawlQueue);

    const contentHash = contentHashOf(html);
    const bodyRef = await htmlBodyStore.put(contentHash, html);
    await store.markCrawled(url, bodyRef, contentHash);
    await parseQueue.send({ key: url, url, depth, bodyRef, contentHash });
  };

  beforeEach(() => build());

  test('an empty queue gives no work', async () => {
    assert.equal(await worker.runOnce(), false);
  });

  test('a link on the page enters the crawl at one more depth', async () => {
    await givePage(HOME, 0, '<a href="/about">about</a>');

    assert.equal(await worker.runOnce(), true);
    assert.deepEqual(await drain(crawlQueue), [
      { key: 'https://a.com/about', url: 'https://a.com/about', depth: 1 },
    ]);
  });

  test('the page and its links are reported', async () => {
    await givePage(HOME, 0, '<a href="/about">a</a><a href="/jobs">b</a>');
    await worker.runOnce();

    assert.deepEqual(reporter.pages, [
      {
        url: HOME,
        depth: 0,
        links: [
          { href: '/about', url: 'https://a.com/about', outcome: Outcome.Followed },
          { href: '/jobs', url: 'https://a.com/jobs', outcome: Outcome.Followed },
        ],
      },
    ]);
  });

  test('a page with no links is still reported', async () => {
    await givePage(HOME, 0, '<p>nothing here</p>');
    await worker.runOnce();

    assert.deepEqual(reporter.pages, [{ url: HOME, depth: 0, links: [] }]);
  });

  test('the message is acked, so no worker reads the page again', async () => {
    await givePage(HOME, 0, '');
    await worker.runOnce();

    assert.equal(await parseQueue.unfinishedCount(), 0);
  });

  test('the body is deleted once the page is parsed', async () => {
    // Nothing reads a body after its parse. Holding every page of a crawl
    // costs a gigabyte of memory on a large site and buys nothing.
    await givePage(HOME, 0, '<a href="/x">x</a>');
    await worker.runOnce();

    assert.equal(await htmlBodyStore.countBodies(), 0);
  });

  test('the page is marked parsed before the message is acked', async () => {
    // The queue gives at least once, so an ack can fail and the page can come
    // back. A mark written after the ack is lost when that happens, and the
    // worker reads the page a second time.
    await givePage(HOME, 0, '<a href="/x">x</a>');
    calls.length = 0;
    await worker.runOnce();

    assert.deepEqual(calls.slice(-3), ['url.markParsedIfCrawled', 'parse.ack', 'body.delete']);
  });

  test('the body is deleted after the ack, and not before', async () => {
    // A crash between the parse and the ack gives the message back. Delete
    // first and the queue redelivers a message whose body is gone. Four defers
    // later a healthy page is a dead letter.
    await givePage(HOME, 0, '<a href="/x">x</a>');
    calls.length = 0;
    await worker.runOnce();

    assert.deepEqual(calls.slice(-2), ['parse.ack', 'body.delete']);
  });

  test('a link to another host is external, and is not queued', async () => {
    await givePage(HOME, 0, '<a href="https://b.com/x">out</a>');
    await worker.runOnce();

    assert.deepEqual(reporter.pages[0]?.links, [
      { href: 'https://b.com/x', url: 'https://b.com/x', outcome: Outcome.External },
    ]);
    assert.equal(await crawlQueue.unfinishedCount(), 0);
  });

  test('a mailto link is external', async () => {
    await givePage(HOME, 0, '<a href="mailto:help@a.com">mail</a>');
    await worker.runOnce();

    assert.equal(reporter.pages[0]?.links[0]?.outcome, Outcome.External);
  });

  test('an href the url parser refuses is skipped, and has no url', async () => {
    await givePage(HOME, 0, '<a href="http://[">broken</a>');
    await worker.runOnce();

    assert.deepEqual(reporter.pages[0]?.links, [
      { href: 'http://[', url: null, outcome: Outcome.Skipped },
    ]);
  });

  test('a link past the depth cap is skipped', async () => {
    build(depthCap(1));
    await givePage(HOME, 1, '<a href="/deep">deep</a>');
    await worker.runOnce();

    assert.equal(reporter.pages[0]?.links[0]?.outcome, Outcome.Skipped);
    assert.equal(await crawlQueue.unfinishedCount(), 0);
  });

  test('a link back to the page itself is a duplicate', async () => {
    await givePage(HOME, 0, '<a href="/">home</a>');
    await worker.runOnce();

    assert.equal(reporter.pages[0]?.links[0]?.outcome, Outcome.Duplicate);
    assert.equal(await crawlQueue.unfinishedCount(), 0);
  });

  test('a link that differs only by fragment is a duplicate', async () => {
    await givePage(HOME, 0, '<a href="/#top">top</a>');
    await worker.runOnce();

    assert.equal(reporter.pages[0]?.links[0]?.outcome, Outcome.Duplicate);
  });

  test('two links to one page give one followed and one duplicate, in order', async () => {
    // This is why the links go one at a time. In parallel the two words land
    // in either order.
    await givePage(HOME, 0, '<a href="/x">1</a><a href="/x?">2</a>');
    await worker.runOnce();

    assert.deepEqual(
      reporter.pages[0]?.links.map((link) => link.outcome),
      [Outcome.Followed, Outcome.Duplicate],
    );
  });

  test('a relative href resolves against the page it was found on', async () => {
    await givePage('https://a.com/docs/one', 2, '<a href="two">two</a>');
    await worker.runOnce();

    assert.equal(reporter.pages[0]?.links[0]?.url, 'https://a.com/docs/two');
  });

  test('every link is admitted before the message is acked', async () => {
    // The crawl ends when both queues are empty. An ack first leaves that
    // true with links still to send.
    await givePage(HOME, 0, '<a href="/one">1</a><a href="/two">2</a>');
    calls.length = 0;
    await worker.runOnce();

    assert.deepEqual(calls, [
      'crawl.send',
      'crawl.send',
      'url.markParsedIfCrawled',
      'parse.ack',
      'body.delete',
    ]);
    assert.equal(await crawlQueue.unfinishedCount(), 2);
    assert.equal(await parseQueue.unfinishedCount(), 0);
  });

  test('a copy is reported, and its links are not read again', async () => {
    const html = '<a href="/x">x</a>';
    await givePage(HOME, 0, html);
    await givePage('https://a.com/copy', 1, html);

    await worker.runOnce();
    await worker.runOnce();

    assert.deepEqual(reporter.pages.map((page) => page.url), [HOME]);
    assert.deepEqual(reporter.notes, [
      { url: 'https://a.com/copy', kind: NoteKind.Copy, detail: `same page as ${HOME}` },
    ]);
    // The original admitted `/x` once. The copy admitted nothing.
    assert.deepEqual((await drain(crawlQueue)).map((unit) => unit.key), ['https://a.com/x']);
  });

  test('the url that was marked crawled first is the one that is read', async () => {
    // The rule is first past `markCrawled`. It is not the shallower page and
    // it is not the start URL. Two fetch workers finish in either order.
    const html = '<a href="/x">x</a>';
    await givePage('https://a.com/copy', 1, html);
    await givePage(HOME, 0, html);

    await worker.runOnce();
    await worker.runOnce();

    assert.deepEqual(reporter.pages.map((page) => page.url), ['https://a.com/copy']);
  });

  test('a copy is acked, so no worker reads it again', async () => {
    const html = '<a href="/x">x</a>';
    await givePage(HOME, 0, html);
    await givePage('https://a.com/copy', 1, html);
    await worker.runOnce();
    await worker.runOnce();

    assert.equal(await parseQueue.unfinishedCount(), 0);
  });

  test('a copy ends parsed, because the parse stage owes it nothing', async () => {
    // Crawled means the parse stage still owes this URL work. A copy is not
    // owed work: the original carries the same body, so it carries the links.
    // Left crawled, a copy would read as a page whose parse died.
    const html = '<a href="/x">x</a>';
    const copyUrl = 'https://a.com/copy';
    await givePage(HOME, 0, html);
    await givePage(copyUrl, 1, html);
    calls.length = 0;
    await worker.runOnce();
    await worker.runOnce();

    assert.equal((await store.get(copyUrl))?.status, UrlStatus.Parsed);
    // The mark goes in before the ack here for the reason it does on the read
    // path: after the ack, a crash loses the fact.
    assert.deepEqual(calls.slice(-2), ['url.markParsedIfCrawled', 'parse.ack']);
  });

  test('a copy leaves the body, because the original has not read it yet', async () => {
    // Two urls serving one page share one body, and nothing counts the
    // references to it. The copy acks without reading, so it must not delete.
    // Here its message runs first.
    const html = '<a href="/x">x</a>';
    const copyUrl = 'https://a.com/copy';
    const contentHash = contentHashOf(html);
    const bodyRef = await htmlBodyStore.put(contentHash, html);

    // The original is the first url past `markCrawled`, and not the first
    // message in the queue.
    await store.addIfNew({ key: HOME, url: HOME, depth: 0 });
    await store.markCrawled(HOME, bodyRef, contentHash);
    await store.addIfNew({ key: copyUrl, url: copyUrl, depth: 1 });
    await store.markCrawled(copyUrl, bodyRef, contentHash);

    await parseQueue.send({ key: copyUrl, url: copyUrl, depth: 1, bodyRef, contentHash });
    await parseQueue.send({ key: HOME, url: HOME, depth: 0, bodyRef, contentHash });

    await worker.runOnce();
    await worker.runOnce();

    assert.deepEqual(reporter.pages.map((page) => page.url), [HOME]);
    assert.deepEqual((await drain(crawlQueue)).map((unit) => unit.key), ['https://a.com/x']);
    // Marking the copy parsed must not turn its ack into a delete. The one
    // delete belongs to the original, and it runs after the original's ack.
    assert.deepEqual(calls, [
      'url.markParsedIfCrawled',
      'parse.ack',
      'crawl.send',
      'url.markParsedIfCrawled',
      'parse.ack',
      'body.delete',
    ]);
  });

  test('two pages with different bodies are both read', async () => {
    await givePage(HOME, 0, '<a href="/x">x</a>');
    await givePage('https://a.com/other', 1, '<a href="/y">y</a>');

    await worker.runOnce();
    await worker.runOnce();

    assert.equal(reporter.pages.length, 2);
    assert.deepEqual(reporter.notes, []);
  });

  test('a second delivery of a parsed page is acked, and the page is reported once', async () => {
    // The queue gives at least once. An expired lease puts a page back, and by
    // then its parse acked and deleted the body. Without the parsed mark the
    // worker reads that as a lost body, defers three times, and calls a page
    // that parsed cleanly a dead letter.
    const html = '<a href="/x">x</a>';
    await givePage(HOME, 0, html);
    await worker.runOnce();

    const row = await store.get(HOME);
    await parseQueue.send({
      key: HOME,
      url: HOME,
      depth: 0,
      bodyRef: row?.bodyRef ?? '',
      contentHash: row?.contentHash ?? '',
    });

    for (let tries = 0; tries < 4; tries += 1) {
      await worker.runOnce();
      clock.advance(1000);
    }

    assert.equal(reporter.pages.length, 1);
    assert.equal(await parseQueue.unfinishedCount(), 0);
    assert.deepEqual(await parseQueue.deadLetters(), []);
  });

  test('a second delivery is not read again, even with its body still there', async () => {
    // The other order. The lease expired before the delete ran, so the body is
    // still in the store. This one used to pass quietly and report the page
    // twice, which inflated the page and the link counts.
    const html = '<a href="/x">x</a>';
    await givePage(HOME, 0, html);
    await worker.runOnce();

    const row = await store.get(HOME);
    await htmlBodyStore.put(row?.contentHash ?? '', html);
    await parseQueue.send({
      key: HOME,
      url: HOME,
      depth: 0,
      bodyRef: row?.bodyRef ?? '',
      contentHash: row?.contentHash ?? '',
    });
    await worker.runOnce();

    assert.equal(reporter.pages.length, 1);
    assert.equal(await parseQueue.unfinishedCount(), 0);
    // The first delivery marked the row and then lost its delete. Nothing
    // reads this body again, so the second delivery is what must remove it.
    assert.equal(await htmlBodyStore.countBodies(), 0);
  });

  test('two workers holding one message together report the page once', async () => {
    // The hardest of the three. Both deliveries are live at the same time, so
    // the parsed check cannot separate them: each one reads the row before the
    // other writes it. `markParsedIfCrawled` is what picks the reporter, and
    // the loser reports nothing.
    const second = new ParseWorker({
      queue: recordingQueue(parseQueue, 'parse', calls),
      htmlBodyStore: recordingHtmlBodyStore(htmlBodyStore, calls),
      urlStore: recordingUrlStore(store, calls),
      frontier,
      reporter,
      backoff: { baseMs: 100, maxMs: 1000 },
      jitter: noJitter,
    });

    await givePage(HOME, 0, '<a href="/x">x</a>');

    // The first worker takes the message and stops at its first await. The
    // lease then expires, so the queue hands the same message to the second.
    const firstRun = worker.runOnce();
    clock.advance(20_000);
    const secondRun = second.runOnce();

    await Promise.all([firstRun, secondRun]);

    assert.equal(reporter.pages.length, 1);
    assert.equal((await store.get(HOME))?.status, UrlStatus.Parsed);
    // One winner, and the link it found entered the crawl one time.
    assert.deepEqual((await drain(crawlQueue)).map((unit) => unit.key), ['https://a.com/x']);
  });

  test('a body the store lost is given back to the queue, not dropped', async () => {
    await parseQueue.send({ key: HOME, url: HOME, depth: 0, bodyRef: 'gone', contentHash: 'h' });

    assert.equal(await worker.runOnce(), true);
    assert.equal(await parseQueue.unfinishedCount(), 1);
    assert.deepEqual(reporter.pages, []);
  });

  test('a body the store lost reaches the dead list, and stops', async () => {
    await parseQueue.send({ key: HOME, url: HOME, depth: 0, bodyRef: 'gone', contentHash: 'h' });

    for (let tries = 0; tries < 4; tries += 1) {
      await worker.runOnce();
      clock.advance(1000);
    }

    assert.equal(await parseQueue.unfinishedCount(), 0);
    assert.equal((await parseQueue.deadLetters()).length, 1);
  });

  test('a stopped worker gives its body back untouched', async () => {
    // The same rule as the fetch worker. The worker reads no links, and the
    // body goes back to the front of the queue with no try spent on it.
    await givePage(HOME, 0, '<a href="/x">x</a>');

    assert.equal(await worker.runOnce(AbortSignal.abort()), true);

    assert.deepEqual(reporter.pages, []);
    assert.deepEqual(await parseQueue.stats(), { visible: 1, leased: 0, delayed: 0, dead: 0 });

    const lease = await parseQueue.receive();
    assert.equal(lease?.receiveCount, 1);
  });
});
