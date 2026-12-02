import type { TextSource } from '../../src/politeness/text-source.ts';

/**
 * A `robots.txt` that lives in the test.
 *
 * It writes down every URL it was asked for, and that is how the tests prove
 * one host costs one fetch. A URL the test never named gives null, which is
 * what a host with no `robots.txt` gives.
 *
 * `hold` makes the next answers wait. The single flight rule is about two
 * callers that meet in one turn of the event loop. Only a source that has not
 * answered yet puts them there.
 */
export class FakeTextSource {
  /** Every URL asked for, in order, repeats included. */
  readonly requested: string[] = [];
  readonly #texts = new Map<string, string>();
  #release: (() => void) | null = null;
  #held: Promise<void> | null = null;

  /** The text one URL gives. */
  give(url: string, text: string): this {
    this.#texts.set(url, text);
    return this;
  }

  /** Makes every later answer wait until the caller runs `release`. */
  hold(): this {
    this.#held = new Promise((resolve) => {
      this.#release = resolve;
    });
    return this;
  }

  /** Lets the held answers through. */
  release(): void {
    this.#release?.();
    this.#held = null;
    this.#release = null;
  }

  /** The port itself. Pass this where a `TextSource` goes. */
  readonly source: TextSource = async (url) => {
    this.requested.push(url);
    if (this.#held !== null) await this.#held;
    return this.#texts.get(url) ?? null;
  };
}
