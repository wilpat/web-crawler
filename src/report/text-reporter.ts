import { plural } from './line.ts';
import type { LineSink } from './line.ts';
import type { Note, PageReport, Reporter } from './reporter.ts';

const OUTCOME_WIDTH = 'transport-error'.length;

/**
 * The report a person reads.
 *
 * It builds one string and writes it in one call. Two workers report at the
 * same time, so a page written one line at a time comes out cut in half.
 */
export class TextReporter implements Reporter {
  readonly #write: LineSink;

  constructor(write: LineSink = (line) => process.stdout.write(`${line}\n`)) {
    this.#write = write;
  }

  async page(page: PageReport): Promise<void> {
    const links = page.links.map(
      (link) =>
        `  ${padToOutcomeWidth(link.outcome)}  ${link.href}` +
        resolvedUrlSuffix(link.href, link.url),
    );

    const count = plural(page.links.length, 'link', 'links');

    this.#write([`${page.url}  (depth ${page.depth}, ${count})`, ...links].join('\n'));
  }

  async note(note: Note): Promise<void> {
    this.#write(`! ${padToOutcomeWidth(note.kind)}  ${note.url}  ${note.detail}`);
  }

  async close(): Promise<void> {
    // The sink is not this reporter's to close.
  }
}

function padToOutcomeWidth(word: string): string {
  return word.padEnd(OUTCOME_WIDTH);
}

/** A page that already wrote the absolute URL does not need it twice. */
function resolvedUrlSuffix(href: string, url: string | null): string {
  if (url === null || url === href) return '';
  return ` -> ${url}`;
}
