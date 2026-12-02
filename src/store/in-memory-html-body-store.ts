import type { HtmlBodyStore } from './html-body-store.ts';

/**
 * Keeps every rule of the port. It holds every page of the crawl in memory and
 * dies with the process. `FileHtmlBodyStore` answers both.
 */
export class InMemoryHtmlBodyStore implements HtmlBodyStore {
  readonly #bodies = new Map<string, string>();

  async put(key: string, body: string): Promise<string> {
    // The key is the reference here, so the second fetch an expired lease
    // causes replaces the first body instead of growing the store.
    this.#bodies.set(key, body);
    return key;
  }

  async get(ref: string): Promise<string | null> {
    return this.#bodies.get(ref) ?? null;
  }

  async delete(ref: string): Promise<void> {
    this.#bodies.delete(ref);
  }

  async countBodies(): Promise<number> {
    return this.#bodies.size;
  }
}
