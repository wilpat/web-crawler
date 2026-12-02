import type { Outcome } from '../url/admission.ts';

/**
 * Why the fetch stage has something to say about a page that never reached the
 * parser. The order here is the order the summary prints them in.
 */
export const NoteKind = {
  Redirect: 'redirect',
  HttpError: 'http-error',
  NotHtml: 'not-html',
  Disallowed: 'disallowed',
  TransportError: 'transport-error',
  /**
   * The body is a copy of a page already read, under another URL.
   *
   * This is not `Outcome.Duplicate`, and the two stay apart on purpose. A link
   * is a duplicate when another page already queued that URL, which the
   * crawler knows before it asks for anything. A page is a copy when its body
   * turns out to be one already read, and nothing knows that until the body is
   * here. A full crawl of the test site reports 298066 duplicate links
   * and one copy.
   */
  Copy: 'copy',
  GaveUp: 'gave-up',
} as const;

export type NoteKind = (typeof NoteKind)[keyof typeof NoteKind];

export interface LinkReport {
  /** The href exactly as the page wrote it. */
  readonly href: string;
  /** Null when the URL parser refused the href. */
  readonly url: string | null;
  readonly outcome: Outcome;
}

export interface PageReport {
  readonly url: string;
  readonly depth: number;
  readonly links: readonly LinkReport[];
}

/** One page that never reached the parser, and why. */
export interface Note {
  readonly url: string;
  readonly kind: NoteKind;
  /** The rest of the story: the target, the status, or the error. */
  readonly detail: string;
}

/**
 * Where the crawl says what it found.
 *
 * The parse stage owns the page line and the fetch stage owns the notes, so
 * the two kinds of output interleave.
 *
 * An adapter must write one report in one call, and must not wait in the
 * middle of one. If it waits, two workers cut each other's lines in half.
 */
export interface Reporter {
  page(page: PageReport): Promise<void>;
  note(note: Note): Promise<void>;
  close(): Promise<void>;
}
