import type { LineSink } from './line.ts';
import type { Note, PageReport, Reporter } from './reporter.ts';

/**
 * The report a program reads: one JSON object on each line.
 *
 * The two stages interleave their output, so every line must stand alone.
 * `sort`, `jq` and `grep` all work on it. `type` comes first, so a reader
 * tells the two shapes apart without reading the rest.
 */
export class NdjsonReporter implements Reporter {
  readonly #write: LineSink;

  constructor(write: LineSink = (line) => process.stdout.write(`${line}\n`)) {
    this.#write = write;
  }

  async page(page: PageReport): Promise<void> {
    // One page is one line, however many links it has. A line for each link
    // is smaller, but it loses which page the links came from.
    this.#write(
      JSON.stringify({
        type: 'page',
        url: page.url,
        depth: page.depth,
        links: page.links,
      }),
    );
  }

  async note(note: Note): Promise<void> {
    this.#write(
      JSON.stringify({ type: 'note', kind: note.kind, url: note.url, detail: note.detail }),
    );
  }

  async close(): Promise<void> {
    // The sink is not this reporter's to close.
  }
}
