import { FetchKind } from '../../src/fetch/fetcher.ts';
import type { FetchResult, Fetcher } from '../../src/fetch/fetcher.ts';

/**
 * A site that lives in the test.
 *
 * Every rule of the fetch worker is a rule about one of the five results. A
 * test that needs a real server to make a 301 is slow and flaky. This fetcher
 * gives any of the five in one line, and it records what the crawler asked
 * for.
 *
 * A URL with more than one answer gives them in turn, and repeats the last
 * one. That is how you write a server that fails once and then works.
 */
export class FakeFetcher implements Fetcher {
  /** Every URL the crawler asked for, in order, repeats included. */
  readonly requested: string[] = [];
  readonly #answers = new Map<string, FetchResult[]>();

  /** An HTML page. */
  page(url: string, body: string): this {
    return this.#add(url, {
      kind: FetchKind.Page,
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body,
    });
  }

  /** A body the crawler will not read, such as a PDF. */
  notHtml(url: string, contentType: string): this {
    return this.#add(url, { kind: FetchKind.NotHtml, status: 200, contentType });
  }

  /** A `Location` header. The location can be relative, like a real one. */
  redirect(url: string, status: number, location: string): this {
    return this.#add(url, { kind: FetchKind.Redirect, status, location });
  }

  /** A failure status from a server that answered. */
  httpError(url: string, status: number): this {
    return this.#add(url, { kind: FetchKind.HttpError, status });
  }

  /** No answer at all. */
  transportError(url: string, error: string): this {
    return this.#add(url, { kind: FetchKind.TransportError, error });
  }

  async fetch(url: string): Promise<FetchResult> {
    this.requested.push(url);

    const answers = this.#answers.get(url);
    // A URL the test never named is a page that is not there.
    if (answers === undefined || answers[0] === undefined) {
      return { kind: FetchKind.HttpError, status: 404 };
    }

    return answers.length > 1 ? (answers.shift() as FetchResult) : answers[0];
  }

  #add(url: string, result: FetchResult): this {
    this.#answers.set(url, [...(this.#answers.get(url) ?? []), result]);
    return this;
  }
}
