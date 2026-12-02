import type { Clock } from '../queue/clock.ts';
import { UrlStatus } from '../store/url-store.ts';
import type { UrlStore } from '../store/url-store.ts';
import { Outcome } from '../url/admission.ts';
import { plural } from './line.ts';
import type { LineSink } from './line.ts';
import { NoteKind } from './reporter.ts';
import type { Note, PageReport, Reporter } from './reporter.ts';

export interface SummaryReporterOptions {
  readonly urlStore: UrlStore;
  readonly clock: Clock;
  readonly write?: LineSink;
}

/**
 * **A `Record` over `NoteKind` and not a list, and that is the whole point.**
 * The compiler refuses a `Record` with a key missing, so nobody adds a note
 * kind without a decision here. A list would take the new kind in silence, the
 * summary would stop counting it, and no test would name the reason.
 */
const COUNTED_ON_NOTES_LINE: Record<NoteKind, boolean> = {
  [NoteKind.Redirect]: true,
  [NoteKind.HttpError]: true,
  [NoteKind.NotHtml]: true,
  [NoteKind.Disallowed]: true,
  [NoteKind.TransportError]: true,
  [NoteKind.GaveUp]: true,
  // A copy has its own words on the first line, as "1 copy skipped".
  [NoteKind.Copy]: false,
};

/** The order of `NoteKind` itself, so there is one list to keep and not two. */
const NOTE_ORDER: readonly NoteKind[] = Object.values(NoteKind).filter(
  (kind) => COUNTED_ON_NOTES_LINE[kind],
);

/**
 * A `Record` over `Outcome` for the reason `COUNTED_ON_NOTES_LINE` is one. A
 * list would take a fifth outcome in silence, and the summary would print a
 * total its own parts do not add up to.
 */
const ZERO_LINK_COUNTS: Record<Outcome, number> = {
  [Outcome.Followed]: 0,
  [Outcome.Duplicate]: 0,
  [Outcome.External]: 0,
  [Outcome.Skipped]: 0,
};

const STATUS_ORDER: readonly UrlStatus[] = [
  UrlStatus.Parsed,
  UrlStatus.Crawled,
  UrlStatus.Failed,
  UrlStatus.Ignored,
  UrlStatus.Pending,
];

/**
 * The counts, written when the crawl is over.
 *
 * It is a `Reporter` and not a value `crawl` returns, so the pipeline keeps one
 * job. Put it behind a `FanoutReporter`, beside the reporter that prints pages.
 *
 * It writes to standard error while the report writes to standard output, so
 * `--format ndjson | jq` reads clean JSON and still shows the counts.
 */
export class SummaryReporter implements Reporter {
  readonly #urlStore: UrlStore;
  readonly #clock: Clock;
  readonly #write: LineSink;
  readonly #startedAt: number;
  readonly #noteCounts = new Map<NoteKind, number>();
  readonly #linkCounts: Record<Outcome, number> = { ...ZERO_LINK_COUNTS };
  #pageCount = 0;

  constructor(options: SummaryReporterOptions) {
    this.#urlStore = options.urlStore;
    this.#clock = options.clock;
    this.#write = options.write ?? ((line) => process.stderr.write(`${line}\n`));
    this.#startedAt = options.clock.now();
  }

  async page(page: PageReport): Promise<void> {
    this.#pageCount += 1;
    // The counts grow in place. A crawl of a real site reports hundreds of
    // thousands of links, and a new object for each one is work not worth
    // doing.
    for (const link of page.links) this.#linkCounts[link.outcome] += 1;
  }

  async note(note: Note): Promise<void> {
    this.#noteCounts.set(note.kind, (this.#noteCounts.get(note.kind) ?? 0) + 1);
  }

  /**
   * The rows are read here rather than counted as they go, because a row
   * changes status after the report: the parse stage reports a page, and the
   * fetch stage wrote its row before that.
   */
  async close(): Promise<void> {
    const rows = await this.#urlStore.allRows();
    const byStatus = rows.reduce(
      (tally, row) => tally.set(row.status, (tally.get(row.status) ?? 0) + 1),
      new Map<UrlStatus, number>(),
    );

    // The rows say how many bodies the crawl wrote. The store cannot: the
    // parse stage deletes each body after it acks, so it holds almost nothing
    // by the time this runs. Two urls serving one page write one body, so the
    // count is of hashes and not of rows.
    const bodies = rows.reduce(
      (hashes, row) => (row.contentHash === null ? hashes : hashes.add(row.contentHash)),
      new Set<string>(),
    ).size;

    const copies = this.#noteCounts.get(NoteKind.Copy) ?? 0;
    const seconds = ((this.#clock.now() - this.#startedAt) / 1000).toFixed(1);

    // Every status prints, a zero included: a reader must see that nothing is
    // still pending, and a missing word does not say that.
    const statusCounts = STATUS_ORDER.map((word) => `${byStatus.get(word) ?? 0} ${word}`);

    // Every outcome prints too, and the total adds up the parts, so the line
    // cannot disagree with itself.
    const links = Object.entries(this.#linkCounts);
    const linkTotal = links.reduce((total, [, count]) => total + count, 0);
    const linkCounts = links.map(([word, count]) => `${count} ${word}`);

    const lines = [
      `-- ${plural(this.#pageCount, 'page', 'pages')} read` +
        `, ${plural(copies, 'copy', 'copies')} skipped, ${seconds}s`,
      `-- ${plural(linkTotal, 'link', 'links')}: ${linkCounts.join(', ')}`,
      `-- ${plural(rows.length, 'url', 'urls')}: ${statusCounts.join(', ')}`,
      `-- ${plural(bodies, 'body', 'bodies')} written`,
    ];

    // A kind with no notes drops out, because the list is mostly zeros.
    const noteCounts = NOTE_ORDER.reduce<string[]>((parts, kind) => {
      const count = this.#noteCounts.get(kind) ?? 0;
      return count === 0 ? parts : [...parts, `${count} ${kind}`];
    }, []);
    if (noteCounts.length > 0) lines.push(`-- notes: ${noteCounts.join(', ')}`);

    // One write, for the reason in `Reporter`.
    this.#write(lines.join('\n'));
  }
}
