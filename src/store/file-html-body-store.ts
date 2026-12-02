import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { contentHashOf } from './content-hash.ts';
import type { HtmlBodyStore } from './html-body-store.ts';

const BODY_FILE_NAME = /^[0-9a-f]{64}\.html$/;

const USABLE_AS_FILE_NAME = /^[0-9a-f]{64}$/;

const PART_SUFFIX = '.part';

export interface FileHtmlBodyStoreOptions {
  /** The store makes it when it writes the first body. */
  readonly dir: string;
}

export class FileHtmlBodyStore implements HtmlBodyStore {
  readonly #dir: string;
  /** The one attempt to make the directory. Every write waits on it. */
  #dirMade: Promise<void> | null = null;

  constructor(options: FileHtmlBodyStoreOptions) {
    this.#dir = options.dir;
  }

  async put(key: string, body: string): Promise<string> {
    const name = USABLE_AS_FILE_NAME.test(key) ? `${key}.html` : `${contentHashOf(key)}.html`;
    await this.#makeDir();

    // Write under a name of our own, then move. `rename` replaces in one step,
    // so a reader sees the old body or the new one and never half of either.
    // Two crawlers can write one page together and the file stays whole.
    const partFile = join(this.#dir, `${randomUUID()}${PART_SUFFIX}`);
    await writeFile(partFile, body, 'utf8');
    await rename(partFile, join(this.#dir, name));
    return name;
  }

  async get(ref: string): Promise<string | null> {
    if (!BODY_FILE_NAME.test(ref)) return null;

    try {
      return await readFile(join(this.#dir, ref), 'utf8');
    } catch {
      return null;
    }
  }

  async delete(ref: string): Promise<void> {
    if (!BODY_FILE_NAME.test(ref)) return;

    try {
      await unlink(join(this.#dir, ref));
    } catch {
      // The file is gone already. That is the ending this call asked for.
    }
  }

  async countBodies(): Promise<number> {
    try {
      const names = await readdir(this.#dir);
      // A part file is a write that still runs, or one that died. It is not a
      // body the store holds.
      return names.reduce((total, name) => total + (BODY_FILE_NAME.test(name) ? 1 : 0), 0);
    } catch {
      return 0;
    }
  }

  async #makeDir(): Promise<void> {
    this.#dirMade ??= mkdir(this.#dir, { recursive: true }).then(() => undefined);
    await this.#dirMade;
  }
}
