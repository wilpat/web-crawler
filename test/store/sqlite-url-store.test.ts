import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { SqliteUrlStore } from '../../src/store/sqlite-url-store.ts';
import { UrlStatus } from '../../src/store/url-store.ts';
import { describeUrlStore } from './url-store-contract.ts';

/** A database file of its own for one test, and the way to remove it. */
async function makeFile(): Promise<{ file: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'crawler-urls-'));
  return {
    file: join(dir, 'crawl.db'),
    remove: async () => await rm(dir, { recursive: true, force: true }),
  };
}

describeUrlStore('SqliteUrlStore', async () => {
  const { file, remove } = await makeFile();
  const store = new SqliteUrlStore({ file });
  return {
    store,
    dispose: async () => {
      await store.close();
      await remove();
    },
  };
});

describe('SqliteUrlStore, what the file holds', () => {
  test('the rows outlive the process that wrote them', async () => {
    // This is the point of the adapter. A second crawler must not fetch again
    // what the dead crawler already read.
    const { file, remove } = await makeFile();
    try {
      const first = new SqliteUrlStore({ file });
      await first.addIfNew({ key: 'k', url: 'https://a.com/x', depth: 2 });
      await first.markCrawled('k', 'body/1', 'hash-1');
      await first.close();

      const second = new SqliteUrlStore({ file });
      try {
        const row = await second.get('k');

        assert.equal(row?.status, UrlStatus.Crawled);
        assert.equal(row?.depth, 2);
        assert.equal((await second.findByHash('hash-1'))?.key, 'k');
      } finally {
        await second.close();
      }
    } finally {
      await remove();
    }
  });

  test('two stores over one file admit a URL once', async () => {
    // Two crawlers dedup against one table, so only one queues the page. Two
    // stores in one process is the nearest test to two processes.
    const { file, remove } = await makeFile();
    const first = new SqliteUrlStore({ file });
    const second = new SqliteUrlStore({ file });
    try {
      assert.equal(await first.addIfNew({ key: 'k', url: 'https://a.com/', depth: 0 }), true);
      assert.equal(await second.addIfNew({ key: 'k', url: 'https://a.com/', depth: 0 }), false);
      assert.equal(await second.countUrls(), 1);
    } finally {
      await first.close();
      await second.close();
      await remove();
    }
  });

  test('a reader sees the writer rows while both are open', async () => {
    const { file, remove } = await makeFile();
    const writer = new SqliteUrlStore({ file });
    const reader = new SqliteUrlStore({ file });
    try {
      await writer.addIfNew({ key: 'k', url: 'https://a.com/', depth: 0 });

      assert.equal((await reader.get('k'))?.key, 'k');
    } finally {
      await writer.close();
      await reader.close();
      await remove();
    }
  });

  test('the rows are listed in the order they were added', async () => {
    const { file, remove } = await makeFile();
    const store = new SqliteUrlStore({ file });
    try {
      await store.addIfNew({ key: 'b', url: 'https://a.com/b', depth: 0 });
      await store.addIfNew({ key: 'a', url: 'https://a.com/a', depth: 1 });

      assert.deepEqual((await store.allRows()).map((row) => row.key), ['b', 'a']);
    } finally {
      await store.close();
      await remove();
    }
  });
});
