import type { HtmlBodyStore } from '../../src/store/html-body-store.ts';
import type { UrlStore } from '../../src/store/url-store.ts';

/**
 * The stores, wrapped so a test reads the order of the writes.
 *
 * They push into the same list `recordingQueue` pushes into, so one assertion
 * covers a store write and a queue call together. Only the calls whose order
 * carries a rule are recorded. The rest pass straight through.
 */
export function recordingUrlStore(store: UrlStore, calls: string[]): UrlStore {
  return {
    markCrawled: async (key, bodyRef, contentHash) => {
      calls.push('url.markCrawled');
      return await store.markCrawled(key, bodyRef, contentHash);
    },
    markParsedIfCrawled: async (key) => {
      calls.push('url.markParsedIfCrawled');
      return await store.markParsedIfCrawled(key);
    },
    addIfNew: (url) => store.addIfNew(url),
    get: (key) => store.get(key),
    markFailed: (key, reason) => store.markFailed(key, reason),
    markIgnored: (key, reason) => store.markIgnored(key, reason),
    findByHash: (contentHash) => store.findByHash(contentHash),
    pendingRows: () => store.pendingRows(),
    countUrls: () => store.countUrls(),
    allRows: () => store.allRows(),
    close: () => store.close(),
  };
}

export function recordingHtmlBodyStore(store: HtmlBodyStore, calls: string[]): HtmlBodyStore {
  return {
    delete: async (ref) => {
      calls.push('body.delete');
      return await store.delete(ref);
    },
    put: (key, body) => store.put(key, body),
    get: (ref) => store.get(ref),
    countBodies: () => store.countBodies(),
  };
}
