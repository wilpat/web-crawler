/**
 * Where a page body waits between a page fetch and a parse.
 */
export interface HtmlBodyStore {
  /**
   * The key names the body, and the adapter may use it to name what it writes.
   * A caller must use the reference it is given, and must never build one from
   * the key.
   *
   * The crawler passes the hash of the body, so two URLs that serve one page
   * write one object. The cost is that a URL whose content changes mid crawl
   * writes a second object and orphans the first. That is rarer than one page
   * under several URLs.
   */
  put(key: string, body: string): Promise<string>;

  get(ref: string): Promise<string | null>;

  /**
   * The crawler is finished with the body. A reference the store does not hold
   * is not an error: a body is deleted after the parse is acked, so a crash
   * between the two leaves a delete that runs a second time or never.
   */
  delete(ref: string): Promise<void>;

  countBodies(): Promise<number>;
}
