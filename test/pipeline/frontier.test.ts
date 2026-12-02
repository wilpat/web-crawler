import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { InMemoryQueue } from '../../src/queue/in-memory-queue.ts';
import { InMemoryUrlStore } from '../../src/store/in-memory-url-store.ts';
import { Frontier } from '../../src/pipeline/frontier.ts';
import type { CrawlUnit } from '../../src/pipeline/units.ts';
import { admitAll, depthCap, Outcome } from '../../src/url/admission.ts';
import { hostScope } from '../../src/url/scope.ts';
import { TestClock } from '../queue/fakes.ts';

const START = 'https://a.com/';

describe('Frontier', () => {
  let store: InMemoryUrlStore;
  let queue: InMemoryQueue<CrawlUnit>;

  /** Builds a frontier over a fresh store and a fresh queue. */
  const frontierWith = (limit?: number): Frontier => {
    store = new InMemoryUrlStore();
    queue = new InMemoryQueue<CrawlUnit>({
      leaseMs: 10,
      maxReceives: 5,
      clock: new TestClock(),
    });

    return new Frontier({
      scope: hostScope(new URL(START)),
      policy: limit === undefined ? admitAll : depthCap(limit),
      urlStore: store,
      queue,
    });
  };

  /** Every unit the queue holds, in order. */
  const queued = async (): Promise<CrawlUnit[]> => {
    const units: CrawlUnit[] = [];
    for (let lease = await queue.receive(); lease !== null; lease = await queue.receive()) {
      units.push(lease.body);
      await queue.ack(lease.receipt);
    }
    return units;
  };

  let frontier: Frontier;
  beforeEach(() => {
    frontier = frontierWith();
  });

  test('a new page in scope is followed', async () => {
    assert.equal(await frontier.admit(new URL(START), 0), Outcome.Followed);
    assert.equal(await store.countUrls(), 1);
    assert.deepEqual(await queued(), [{ key: 'https://a.com/', url: START, depth: 0 }]);
  });

  test('the same page twice is a duplicate, and it is queued once', async () => {
    await frontier.admit(new URL('https://a.com/about'), 0);

    assert.equal(await frontier.admit(new URL('https://a.com/about'), 1), Outcome.Duplicate);
    assert.equal(await store.countUrls(), 1);
    assert.equal((await queued()).length, 1);
  });

  test('two links that differ only by fragment are one page', async () => {
    await frontier.admit(new URL('https://a.com/about'), 0);

    assert.equal(await frontier.admit(new URL('https://a.com/about#team'), 0), Outcome.Duplicate);
    assert.equal((await queued()).length, 1);
  });

  test('the queued url has no fragment', async () => {
    await frontier.admit(new URL('https://a.com/about#team'), 0);

    assert.deepEqual(await queued(), [
      { key: 'https://a.com/about', url: 'https://a.com/about', depth: 0 },
    ]);
  });

  test('another host is external, and nothing is written', async () => {
    assert.equal(await frontier.admit(new URL('https://b.com/x'), 0), Outcome.External);
    assert.equal(await store.countUrls(), 0);
    assert.equal(await queue.unfinishedCount(), 0);
  });

  test('a mailto link is external', async () => {
    assert.equal(await frontier.admit(new URL('mailto:help@a.com'), 0), Outcome.External);
    assert.equal(await queue.unfinishedCount(), 0);
  });

  test('a page past the depth cap is skipped, and nothing is written', async () => {
    frontier = frontierWith(1);

    assert.equal(await frontier.admit(new URL('https://a.com/deep'), 2), Outcome.Skipped);
    assert.equal(await store.countUrls(), 0);
    assert.equal(await queue.unfinishedCount(), 0);
  });

  test('a page at the depth cap is followed', async () => {
    frontier = frontierWith(1);

    assert.equal(await frontier.admit(new URL('https://a.com/deep'), 1), Outcome.Followed);
  });

  test('the queued unit carries the depth it was admitted at', async () => {
    await frontier.admit(new URL('https://a.com/deep'), 3);

    assert.equal((await queued())[0]?.depth, 3);
  });

  test('the scope is tested before the store is written', async () => {
    // An off host link must not fill the URL table with rows the crawler
    // never fetches.
    await frontier.admit(new URL('https://b.com/x'), 0);
    await frontier.admit(new URL('mailto:help@a.com'), 0);

    assert.deepEqual(await store.allRows(), []);
  });

  test('the queue keeps the order the pages were admitted in', async () => {
    await frontier.admit(new URL('https://a.com/1'), 0);
    await frontier.admit(new URL('https://a.com/2'), 0);
    await frontier.admit(new URL('https://a.com/3'), 0);

    // First in first out makes the crawl breadth first, so the first sighting
    // of a page is also the shallowest.
    assert.deepEqual((await queued()).map((unit) => unit.depth), [0, 0, 0]);
    assert.equal(await store.countUrls(), 3);
  });

  test('many callers admitting one page queue it once', async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () => frontier.admit(new URL('https://a.com/x'), 0)),
    );

    assert.equal(outcomes.filter((word) => word === Outcome.Followed).length, 1);
    assert.equal(outcomes.filter((word) => word === Outcome.Duplicate).length, 9);
    assert.equal((await queued()).length, 1);
  });

  describe('resume', () => {
    test('an empty store has nothing to put back', async () => {
      assert.equal(await frontier.requeueLostUrls(), 0);
      assert.deepEqual(await queued(), []);
    });

    test('a pending row with an empty queue goes back on it', async () => {
      // The store keeps a row that a dead crawler left behind. Its queue died
      // with it, which is what a memory queue does.
      await store.addIfNew({ key: 'https://a.com/lost', url: 'https://a.com/lost', depth: 3 });

      assert.equal(await frontier.requeueLostUrls(), 1);
      assert.deepEqual(await queued(), [
        { key: 'https://a.com/lost', url: 'https://a.com/lost', depth: 3 },
      ]);
    });

    test('a resumed url keeps the depth it entered at', async () => {
      await store.addIfNew({ key: 'https://a.com/deep', url: 'https://a.com/deep', depth: 7 });

      await frontier.requeueLostUrls();

      assert.equal((await queued())[0]?.depth, 7);
    });

    test('a row that already ended stays off the queue', async () => {
      await store.addIfNew({ key: 'https://a.com/done', url: 'https://a.com/done', depth: 0 });
      await store.markCrawled('https://a.com/done', 'body/1', 'hash-1');

      assert.equal(await frontier.requeueLostUrls(), 0);
      assert.deepEqual(await queued(), []);
    });

    test('a queue that still holds the work is left alone', async () => {
      // This is the crash on Redis. BullMQ kept the message, so putting the
      // row back would fetch one page twice.
      await frontier.admit(new URL('https://a.com/held'), 0);

      assert.equal(await frontier.requeueLostUrls(), 0);
      assert.equal((await queued()).length, 1);
    });

    test('resuming twice over does not queue a url twice', async () => {
      await store.addIfNew({ key: 'https://a.com/lost', url: 'https://a.com/lost', depth: 0 });

      assert.equal(await frontier.requeueLostUrls(), 1);
      // The first resume filled the queue, so the second one sees work
      // pending and stops. Nothing counts the tries, and nothing needs to.
      assert.equal(await frontier.requeueLostUrls(), 0);
      assert.equal((await queued()).length, 1);
    });

    test('a row on another host does not go back', async () => {
      // A second crawler can point the same --db at a different start URL, and
      // the scope is built from that URL. The rows are the old host. The
      // frontier tests the scope on the way back in, so this crawler cannot be
      // made to walk off its own site by a store somebody else wrote.
      await store.addIfNew({ key: 'https://b.com/x', url: 'https://b.com/x', depth: 1 });

      assert.equal(await frontier.requeueLostUrls(), 0);
      assert.deepEqual(await queued(), []);
    });

    test('a row deeper than the cap does not go back', async () => {
      // The policy is read from this run's command line, not the last one. A
      // restart with a smaller --max-depth means the smaller cap.
      frontier = frontierWith(2);
      await store.addIfNew({ key: 'https://a.com/deep', url: 'https://a.com/deep', depth: 5 });
      await store.addIfNew({ key: 'https://a.com/near', url: 'https://a.com/near', depth: 1 });

      assert.equal(await frontier.requeueLostUrls(), 1);
      assert.deepEqual(await queued(), [
        { key: 'https://a.com/near', url: 'https://a.com/near', depth: 1 },
      ]);
    });

    test('the url the page wrote is what goes back, not the key', async () => {
      // The key drops the query order. The server must still be asked for
      // what the page wrote. See `UrlRecord`.
      await store.addIfNew({
        key: 'https://a.com/x?a=1&b=2',
        url: 'https://a.com/x?b=2&a=1',
        depth: 1,
      });

      await frontier.requeueLostUrls();

      assert.equal((await queued())[0]?.url, 'https://a.com/x?b=2&a=1');
    });
  });
});
