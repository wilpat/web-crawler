import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { UrlStatus } from '../../src/store/url-store.ts';
import type { UrlStore } from '../../src/store/url-store.ts';

/** One store under test, and the way to release it. */
export interface StoreBench {
  readonly store: UrlStore;
  dispose(): Promise<void>;
}

export type MakeStore = () => Promise<StoreBench>;

/** A new URL whose key and URL are the same. Most rules ignore that. */
const page = (key: string, depth = 0) => ({ key, url: key, depth });

/**
 * The rules every URL store keeps.
 *
 * This suite is the contract. It runs once for each adapter, so you write a
 * rule here one time and both stores must satisfy it. An adapter that drifts
 * from the port fails here, not in a crawl.
 */
export function describeUrlStore(name: string, makeStore: MakeStore): void {
  const withStore = async (body: (store: UrlStore) => Promise<void>): Promise<void> => {
    const bench = await makeStore();
    try {
      await body(bench.store);
    } finally {
      await bench.dispose();
    }
  };

  describe(name, () => {
    test('an empty store knows nothing', async () => {
      await withStore(async (store) => {
        assert.equal(await store.get('https://a.com/'), null);
        assert.equal(await store.countUrls(), 0);
        assert.deepEqual(await store.allRows(), []);
      });
    });

    test('a new key is written, and the write is reported', async () => {
      await withStore(async (store) => {
        assert.equal(await store.addIfNew(page('https://a.com/')), true);
        assert.equal(await store.countUrls(), 1);
      });
    });

    test('a row starts pending, with nothing fetched yet', async () => {
      await withStore(async (store) => {
        await store.addIfNew({ key: 'k', url: 'https://a.com/x', depth: 3 });

        assert.deepEqual(await store.get('k'), {
          key: 'k',
          url: 'https://a.com/x',
          depth: 3,
          status: UrlStatus.Pending,
          bodyRef: null,
          contentHash: null,
          reason: null,
        });
      });
    });

    test('a crawled row stays crawled until the parse stage says otherwise', async () => {
      // The fetch stage writes the body and marks the row crawled. Crawled
      // means the parse stage still owes this URL work.
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markCrawled('k', 'body/1', 'hash-1');
        assert.equal((await store.get('k'))?.status, UrlStatus.Crawled);

        assert.equal(await store.markParsedIfCrawled('k'), true);
        assert.equal((await store.get('k'))?.status, UrlStatus.Parsed);
      });
    });

    test('the second parse of one key is refused', async () => {
      // The report follows this call, so a second true would report one page
      // twice.
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markCrawled('k', 'body/1', 'hash-1');
        await store.markParsedIfCrawled('k');

        assert.equal(await store.markParsedIfCrawled('k'), false);
        assert.equal((await store.get('k'))?.status, UrlStatus.Parsed);
      });
    });

    test('a row that was never crawled cannot be parsed', async () => {
      // Parsed says the parse stage read a body. A pending row has none, so
      // this ending would name work that never happened.
      await withStore(async (store) => {
        await store.addIfNew(page('k'));

        assert.equal(await store.markParsedIfCrawled('k'), false);
        assert.equal((await store.get('k'))?.status, UrlStatus.Pending);
      });
    });

    test('exactly one of many parsers of one key wins', async () => {
      // A lease expires, so two workers can hold one parse message together.
      // The winner of this call is the one that reports the page.
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markCrawled('k', 'body/1', 'hash-1');

        const results = await Promise.all(
          Array.from({ length: 20 }, () => store.markParsedIfCrawled('k')),
        );

        assert.equal(results.filter(Boolean).length, 1);
      });
    });

    test('a parsed row keeps its body reference and its hash', async () => {
      // The hash index still names this URL as the page that carried the body,
      // so `findByHash` must go on finding it after the parse.
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markCrawled('k', 'body/1', 'hash-1');
        await store.markParsedIfCrawled('k');

        const row = await store.get('k');
        assert.equal(row?.bodyRef, 'body/1');
        assert.equal(row?.contentHash, 'hash-1');
        assert.equal((await store.findByHash('hash-1'))?.key, 'k');
      });
    });

    test('marking a key the store does not hold does nothing', async () => {
      await withStore(async (store) => {
        assert.equal(await store.markParsedIfCrawled('missing'), false);

        assert.equal(await store.countUrls(), 0);
      });
    });

    test('a parsed row is not pending, so nothing requeues it', async () => {
      // Parsed is an ending. `Frontier.requeueLostUrls` reads pending rows, and
      // a page whose links are read must never go back to the crawl queue.
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markCrawled('k', 'body/1', 'hash-1');
        await store.markParsedIfCrawled('k');

        assert.deepEqual(await store.pendingRows(), []);
      });
    });

    test('the second write of a key is refused', async () => {
      // This rule stops one page from being fetched twice, however many
      // pages link to it.
      await withStore(async (store) => {
        assert.equal(await store.addIfNew(page('k')), true);
        assert.equal(await store.addIfNew(page('k')), false);
        assert.equal(await store.countUrls(), 1);
      });
    });

    test('the refused write changes nothing', async () => {
      await withStore(async (store) => {
        await store.addIfNew({ key: 'k', url: 'https://a.com/first', depth: 1 });
        await store.addIfNew({ key: 'k', url: 'https://a.com/second', depth: 9 });

        const row = await store.get('k');
        assert.equal(row?.url, 'https://a.com/first');
        assert.equal(row?.depth, 1);
      });
    });

    test('exactly one of many writers of one key wins', async () => {
      // The test and the write are one step. Two workers that ask together
      // must not both be told to queue the URL.
      await withStore(async (store) => {
        const results = await Promise.all(
          Array.from({ length: 20 }, () => store.addIfNew(page('k'))),
        );

        assert.equal(results.filter(Boolean).length, 1);
        assert.equal(await store.countUrls(), 1);
      });
    });

    test('a crawled row carries its body and its hash', async () => {
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markCrawled('k', 'body/1', 'hash-1');

        const row = await store.get('k');
        assert.equal(row?.status, UrlStatus.Crawled);
        assert.equal(row?.bodyRef, 'body/1');
        assert.equal(row?.contentHash, 'hash-1');
      });
    });

    test('a failed row carries its reason', async () => {
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markFailed('k', 'status 500');

        const row = await store.get('k');
        assert.equal(row?.status, UrlStatus.Failed);
        assert.equal(row?.reason, 'status 500');
      });
    });

    test('an ignored row carries its reason', async () => {
      // The crawler fetches a PDF and never parses it. The row still needs
      // an ending, or the summary reads the crawl as unfinished.
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markIgnored('k', 'application/pdf');

        const row = await store.get('k');
        assert.equal(row?.status, UrlStatus.Ignored);
        assert.equal(row?.reason, 'application/pdf');
        assert.equal(row?.bodyRef, null);
      });
    });

    test('marking an unknown key does nothing', async () => {
      await withStore(async (store) => {
        await store.markCrawled('missing', 'b', 'h');
        await store.markFailed('missing', 'e');
        await store.markIgnored('missing', 'r');

        assert.equal(await store.countUrls(), 0);
      });
    });

    test('a hash finds the page that was stored under it', async () => {
      await withStore(async (store) => {
        await store.addIfNew(page('k'));
        await store.markCrawled('k', 'body/1', 'hash-1');

        assert.equal((await store.findByHash('hash-1'))?.key, 'k');
        assert.equal(await store.findByHash('hash-2'), null);
      });
    });

    test('a hash gives back the first page that carried it', async () => {
      // The parse stage reads this to find a copy, so the answer must name
      // the page whose links are already in the crawl.
      await withStore(async (store) => {
        await store.addIfNew(page('first'));
        await store.addIfNew(page('second'));
        await store.markCrawled('first', 'body/1', 'same');
        await store.markCrawled('second', 'body/2', 'same');

        assert.equal((await store.findByHash('same'))?.key, 'first');
      });
    });

    test('the first page to carry a hash keeps it, whatever order the rows were added', async () => {
      // The order the rows arrived and the order they were fetched are two
      // different orders. An expired lease, or a slow host, crawls a later row
      // first. The index must name the page whose links are in the crawl, so
      // it follows the fetch and not the row.
      await withStore(async (store) => {
        await store.addIfNew(page('added-first'));
        await store.addIfNew(page('added-second'));
        await store.markCrawled('added-second', 'body/2', 'same');
        await store.markCrawled('added-first', 'body/1', 'same');

        assert.equal((await store.findByHash('same'))?.key, 'added-second');
      });
    });

    test('a pending row has no hash to find', async () => {
      await withStore(async (store) => {
        await store.addIfNew(page('k'));

        assert.equal(await store.findByHash('hash-1'), null);
      });
    });

    test('an empty store has nothing pending', async () => {
      await withStore(async (store) => {
        assert.deepEqual(await store.pendingRows(), []);
      });
    });

    test('a new row is pending until a worker finishes it', async () => {
      await withStore(async (store) => {
        await store.addIfNew(page('a', 2));

        const pending = await store.pendingRows();
        assert.equal(pending.length, 1);
        assert.equal(pending[0]?.key, 'a');
        // The depth comes back, because a resumed URL keeps its place in the
        // crawl. Without it every recovered page restarts at the top.
        assert.equal(pending[0]?.depth, 2);
      });
    });

    test('every ending takes a row off the pending list', async () => {
      await withStore(async (store) => {
        await store.addIfNew(page('crawled'));
        await store.addIfNew(page('failed'));
        await store.addIfNew(page('ignored'));
        await store.addIfNew(page('untouched'));

        await store.markCrawled('crawled', 'body/1', 'hash-1');
        await store.markFailed('failed', 'status 404');
        await store.markIgnored('ignored', 'application/pdf');

        const keys = (await store.pendingRows()).map((row) => row.key);
        assert.deepEqual(keys, ['untouched']);
      });
    });

    test('the pending list is oldest first', async () => {
      await withStore(async (store) => {
        await store.addIfNew(page('first'));
        await store.addIfNew(page('second'));
        await store.addIfNew(page('third'));

        const keys = (await store.pendingRows()).map((row) => row.key);
        assert.deepEqual(keys, ['first', 'second', 'third']);
      });
    });

    test('every row is listed', async () => {
      await withStore(async (store) => {
        await store.addIfNew(page('a'));
        await store.addIfNew(page('b'));

        const keys = (await store.allRows()).map((row) => row.key);
        assert.deepEqual(keys.toSorted(), ['a', 'b']);
      });
    });
  });
}
