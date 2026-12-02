/**
 * The two messages the pipeline sends, and nothing else.
 *
 * Neither carries a body. A real queue caps the size of a message, so the body
 * goes to the `HtmlBodyStore` and the message carries the reference.
 */

export interface CrawlUnit {
  /** The canonical form, which names the row in the URL store. */
  readonly key: string;
  readonly url: string;
  readonly depth: number;
}

export interface ParseUnit {
  readonly key: string;
  /** The URL the page was fetched from. Every href resolves against this. */
  readonly url: string;
  readonly depth: number;
  readonly bodyRef: string;
  readonly contentHash: string;
}
