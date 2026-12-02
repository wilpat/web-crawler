import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { contentHashOf } from '../../src/store/content-hash.ts';
import { FileHtmlBodyStore } from '../../src/store/file-html-body-store.ts';
import { describeHtmlBodyStore } from './html-body-store-contract.ts';

/** A directory of its own for one test, and the way to remove it. */
async function makeDir(): Promise<{ dir: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'crawler-bodies-'));
  return { dir, remove: async () => await rm(dir, { recursive: true, force: true }) };
}

describeHtmlBodyStore('FileHtmlBodyStore', async () => {
  const { dir, remove } = await makeDir();
  return {
    store: new FileHtmlBodyStore({ dir: join(dir, 'bodies') }),
    dispose: remove,
  };
});

describe('FileHtmlBodyStore, what the files look like', () => {
  test('the content hash names the file, so a person can read the crawl on disk', async () => {
    const { dir, remove } = await makeDir();
    try {
      const store = new FileHtmlBodyStore({ dir });
      const body = '<html>one</html>';
      const hash = contentHashOf(body);

      const ref = await store.put(hash, body);

      assert.equal(ref, `${hash}.html`);
      assert.equal(await readFile(join(dir, ref), 'utf8'), body);
    } finally {
      await remove();
    }
  });

  test('a key that is not a hash still names one file, and names it every time', async () => {
    const { dir, remove } = await makeDir();
    try {
      const store = new FileHtmlBodyStore({ dir });

      const first = await store.put('https://a.com/a b?x=1', 'one');
      const second = await store.put('https://a.com/a b?x=1', 'two');

      assert.equal(first, second);
      assert.match(first, /^[0-9a-f]{64}\.html$/);
      assert.deepEqual(await readdir(dir), [first]);
    } finally {
      await remove();
    }
  });

  test('a reference that is not a file name of this store reads nothing', async () => {
    // A reference arrives in a queue message, and a queue is shared. So the
    // test names a file that exists, one step outside the store.
    const { dir, remove } = await makeDir();
    try {
      await writeFile(join(dir, 'secret.html'), 'not a body');
      const store = new FileHtmlBodyStore({ dir: join(dir, 'bodies') });
      await store.put(contentHashOf('one'), 'one');

      assert.equal(await store.get('../secret.html'), null);
      assert.equal(await store.get('..'), null);
    } finally {
      await remove();
    }
  });

  test('a write leaves no working file behind', async () => {
    const { dir, remove } = await makeDir();
    try {
      const store = new FileHtmlBodyStore({ dir });
      await store.put(contentHashOf('one'), 'one');

      const names = await readdir(dir);

      assert.deepEqual(names, [`${contentHashOf('one')}.html`]);
    } finally {
      await remove();
    }
  });

  test('a second store over one directory reads the first store bodies', async () => {
    // This is the point of the adapter. The crash demonstration reads the
    // body of a crawler that died, and the memory store dies with it.
    const { dir, remove } = await makeDir();
    try {
      const first = new FileHtmlBodyStore({ dir });
      const ref = await first.put(contentHashOf('one'), 'one');

      const second = new FileHtmlBodyStore({ dir });

      assert.equal(await second.get(ref), 'one');
      assert.equal(await second.countBodies(), 1);
    } finally {
      await remove();
    }
  });

  test('a directory that was never written to holds nothing', async () => {
    const { dir, remove } = await makeDir();
    try {
      const store = new FileHtmlBodyStore({ dir: join(dir, 'not-there') });

      assert.equal(await store.countBodies(), 0);
      assert.equal(await store.get(`${contentHashOf('one')}.html`), null);
    } finally {
      await remove();
    }
  });
});
