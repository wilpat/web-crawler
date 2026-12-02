import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { HtmlBodyStore } from '../../src/store/html-body-store.ts';

/** One store under test, and the way to release it. */
export interface HtmlBodyBench {
  readonly store: HtmlBodyStore;
  dispose(): Promise<void>;
}

export type MakeHtmlBodyStore = () => Promise<HtmlBodyBench>;

/**
 * The rules every body store keeps.
 *
 * This suite is the contract. It runs once for each adapter, so you write a
 * rule here one time. The memory store and the file store must both satisfy
 * it.
 */
export function describeHtmlBodyStore(name: string, makeStore: MakeHtmlBodyStore): void {
  const withStore = async (body: (store: HtmlBodyStore) => Promise<void>): Promise<void> => {
    const bench = await makeStore();
    try {
      await body(bench.store);
    } finally {
      await bench.dispose();
    }
  };

  describe(name, () => {
    test('an empty store holds nothing', async () => {
      await withStore(async (store) => {
        assert.equal(await store.countBodies(), 0);
        assert.equal(await store.get('nothing'), null);
      });
    });

    test('a body reads back through the reference it was given', async () => {
      await withStore(async (store) => {
        const ref = await store.put('https://a.com/', '<html>hello</html>');

        assert.equal(await store.get(ref), '<html>hello</html>');
        assert.equal(await store.countBodies(), 1);
      });
    });

    test('two keys keep two bodies apart', async () => {
      await withStore(async (store) => {
        const one = await store.put('https://a.com/1', 'first');
        const two = await store.put('https://a.com/2', 'second');

        assert.equal(await store.get(one), 'first');
        assert.equal(await store.get(two), 'second');
        assert.equal(await store.countBodies(), 2);
      });
    });

    test('the second write of a key wins, and adds nothing', async () => {
      // An expired lease causes a second fetch of one page. The store must
      // not grow every time that happens.
      await withStore(async (store) => {
        await store.put('k', 'first');
        const ref = await store.put('k', 'second');

        assert.equal(await store.get(ref), 'second');
        assert.equal(await store.countBodies(), 1);
      });
    });

    test('a body the crawler is finished with is deleted', async () => {
      await withStore(async (store) => {
        const ref = await store.put('k', 'first');
        await store.delete(ref);

        assert.equal(await store.get(ref), null);
        assert.equal(await store.countBodies(), 0);
      });
    });

    test('a second delete of one body is not an error', async () => {
      // The parse worker deletes after the ack. A crash between the two gives
      // the message back, and the delete runs again.
      await withStore(async (store) => {
        const ref = await store.put('k', 'first');
        await store.delete(ref);

        await store.delete(ref);
        assert.equal(await store.countBodies(), 0);
      });
    });

    test('an empty body is a body, and is not nothing', async () => {
      await withStore(async (store) => {
        const ref = await store.put('k', '');

        assert.equal(await store.get(ref), '');
      });
    });

    test('a body keeps every character it was given', async () => {
      await withStore(async (store) => {
        const body = '<p>café — 日本語</p>\n\t<br>';
        const ref = await store.put('k', body);

        assert.equal(await store.get(ref), body);
      });
    });
  });
}
