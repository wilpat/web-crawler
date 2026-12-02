import type { Note, PageReport, Reporter } from '../../src/report/reporter.ts';

/** A reporter that keeps what it hears, so a test reads it back. */
export class FakeReporter implements Reporter {
  readonly pages: PageReport[] = [];
  readonly notes: Note[] = [];
  closed = false;

  async page(page: PageReport): Promise<void> {
    this.pages.push(page);
  }

  async note(note: Note): Promise<void> {
    this.notes.push(note);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
