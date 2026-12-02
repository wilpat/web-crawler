import type { Note, PageReport, Reporter } from './reporter.ts';

/**
 * One reporter that is several reporters.
 *
 * This is how the summary is counted. The summary is a `Reporter` that counts
 * what it hears, not a value `crawl` returns, so the pipeline keeps one job.
 *
 * The reporters run one at a time, for the rule in `Reporter`.
 */
export class FanoutReporter implements Reporter {
  readonly #reporters: readonly Reporter[];

  constructor(reporters: readonly Reporter[]) {
    this.#reporters = reporters;
  }

  async page(page: PageReport): Promise<void> {
    for (const reporter of this.#reporters) await reporter.page(page);
  }

  async note(note: Note): Promise<void> {
    for (const reporter of this.#reporters) await reporter.note(note);
  }

  async close(): Promise<void> {
    for (const reporter of this.#reporters) await reporter.close();
  }
}
