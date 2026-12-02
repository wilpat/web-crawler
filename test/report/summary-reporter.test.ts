import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { NoteKind } from '../../src/report/reporter.ts';
import { SummaryReporter } from '../../src/report/summary-reporter.ts';
import { InMemoryHtmlBodyStore } from '../../src/store/in-memory-html-body-store.ts';
import { InMemoryUrlStore } from '../../src/store/in-memory-url-store.ts';
import { Outcome } from '../../src/url/admission.ts';
import { TestClock } from '../queue/fakes.ts';

const HOME = 'https://a.com/';

/** One link with the outcome under test. Nothing else about it matters. */
const link = (outcome: Outcome) => ({ href: '/x', url: 'https://a.com/x', outcome });

describe('SummaryReporter', () => {
  let clock: TestClock;
  let urlStore: InMemoryUrlStore;
  let htmlBodyStore: InMemoryHtmlBodyStore;
  let lines: string[];
  let reporter: SummaryReporter;

  beforeEach(() => {
    clock = new TestClock();
    urlStore = new InMemoryUrlStore();
    htmlBodyStore = new InMemoryHtmlBodyStore();
    lines = [];
    reporter = new SummaryReporter({
      urlStore,
      clock,
      write: (line) => lines.push(line),
    });
  });

  /** The summary, as the lines a reader sees. */
  const summary = async (): Promise<string[]> => {
    await reporter.close();
    return (lines[0] ?? '').split('\n');
  };

  /** One crawled row, with a body under the given hash. */
  const crawled = async (url: string, hash: string): Promise<void> => {
    await urlStore.addIfNew({ key: url, url, depth: 0 });
    await urlStore.markCrawled(url, await htmlBodyStore.put(hash, 'body'), hash);
  };

  test('the counts start at zero', async () => {
    assert.deepEqual(await summary(), [
      '-- 0 pages read, 0 copies skipped, 0.0s',
      '-- 0 links: 0 followed, 0 duplicate, 0 external, 0 skipped',
      '-- 0 urls: 0 parsed, 0 crawled, 0 failed, 0 ignored, 0 pending',
      '-- 0 bodies written',
    ]);
  });

  test('the pages and the links are counted', async () => {
    const followed = link(Outcome.Followed);
    await reporter.page({ url: HOME, depth: 0, links: [followed, followed] });
    await reporter.page({ url: 'https://a.com/x', depth: 1, links: [followed] });

    const written = await summary();
    assert.match(written[0] ?? '', /^-- 2 pages read, 0 copies skipped/);
    assert.match(written[1] ?? '', /^-- 3 links: 3 followed/);
  });

  test('the links are counted by outcome, and a zero is still printed', async () => {
    // A crawl of a real site prints the word `duplicate` on most of its link
    // lines. That count belongs in the summary. It is not the copies skipped,
    // which counts one page served under two URLs.
    await reporter.page({
      url: HOME,
      depth: 0,
      links: [
        link(Outcome.Followed),
        link(Outcome.Duplicate),
        link(Outcome.Duplicate),
        link(Outcome.External),
      ],
    });

    assert.equal((await summary())[1], '-- 4 links: 1 followed, 2 duplicate, 1 external, 0 skipped');
  });

  test('the copies skipped and the duplicate links are two different counts', async () => {
    // The two used to share the word `duplicate`, and they answer different
    // questions. A link is a duplicate when another page already queued that
    // URL. A page is a copy when its body is one the crawler already read.
    const copy = link(Outcome.Duplicate);
    await reporter.page({ url: HOME, depth: 0, links: [copy, copy, copy] });
    await reporter.note({ url: HOME, kind: NoteKind.Copy, detail: 'same page as x' });

    const written = await summary();
    assert.match(written[0] ?? '', /1 copy skipped/);
    assert.match(written[1] ?? '', /3 duplicate/);
  });

  test('a copy is counted apart from the other notes', async () => {
    // The skip is what this stage is for, so the number gets its own place.
    await reporter.note({ url: HOME, kind: NoteKind.Copy, detail: 'same page as x' });
    const written = await summary();

    assert.match(written[0] ?? '', /1 copy skipped/);
    assert.equal(written.some((line) => line.includes('notes:')), false);
  });

  test('the rows are counted by status, and a zero is still printed', async () => {
    await crawled(HOME, 'h1');
    await urlStore.addIfNew({ key: 'https://a.com/gone', url: 'https://a.com/gone', depth: 1 });
    await urlStore.markFailed('https://a.com/gone', 'status 404');
    await urlStore.addIfNew({ key: 'https://a.com/p.pdf', url: 'https://a.com/p.pdf', depth: 1 });
    await urlStore.markIgnored('https://a.com/p.pdf', 'application/pdf');

    // The zero prints, because a reader must see that nothing is pending.
    assert.equal(
      (await summary())[2],
      '-- 3 urls: 0 parsed, 1 crawled, 1 failed, 1 ignored, 0 pending',
    );
  });

  test('a page whose parse died shows as crawled, beside the pages that parsed', async () => {
    // This is what the fifth status buys. Crawled means the parse stage still
    // owes this URL work, so a page whose parse reached the dead list cannot
    // hide inside a count of pages that finished.
    await crawled(HOME, 'h1');
    await crawled('https://a.com/x', 'h2');
    await urlStore.markParsedIfCrawled(HOME);

    assert.equal(
      (await summary())[2],
      '-- 2 urls: 1 parsed, 1 crawled, 0 failed, 0 ignored, 0 pending',
    );
  });

  test('a row still pending shows, so an unfinished crawl cannot hide', async () => {
    await urlStore.addIfNew({ key: HOME, url: HOME, depth: 0 });

    assert.equal(
      (await summary())[2],
      '-- 1 url: 0 parsed, 0 crawled, 0 failed, 0 ignored, 1 pending',
    );
  });

  test('two urls with one body count as two urls and one body', async () => {
    // This is the saving, in one line. The hash names the body, so the copy
    // wrote nothing.
    await crawled(HOME, 'same');
    await crawled('https://a.com/copy', 'same');

    const written = await summary();
    assert.match(written[2] ?? '', /^-- 2 urls: 0 parsed, 2 crawled/);
    assert.equal(written[3], '-- 1 body written');
  });

  test('the bodies line counts what was written, and not what is held', async () => {
    await crawled(HOME, 'h1');
    await crawled('https://a.com/x', 'h2');

    // The parse stage deletes every body after it acks. A line that asked the
    // store would report zero on every crawl.
    for (const row of await urlStore.allRows()) {
      if (row.bodyRef !== null) await htmlBodyStore.delete(row.bodyRef);
    }

    assert.equal(await htmlBodyStore.countBodies(), 0);
    assert.equal((await summary())[3], '-- 2 bodies written');
  });

  test('the notes are counted by kind, and a kind with none is left out', async () => {
    await reporter.note({ url: HOME, kind: NoteKind.HttpError, detail: 'status 404' });
    await reporter.note({ url: HOME, kind: NoteKind.HttpError, detail: 'status 500' });
    await reporter.note({ url: HOME, kind: NoteKind.GaveUp, detail: 'no answer' });

    assert.equal((await summary())[4], '-- notes: 2 http-error, 1 gave-up');
  });

  test('a crawl with no notes has no notes line', async () => {
    assert.equal((await summary()).length, 4);
  });

  test('the time is how long the reporter was open', async () => {
    clock.advance(2500);

    assert.match((await summary())[0] ?? '', /2\.5s$/);
  });

  test('the whole summary is one write, so no worker can cut it in half', async () => {
    await reporter.note({ url: HOME, kind: NoteKind.HttpError, detail: 'status 404' });
    await reporter.close();

    assert.equal(lines.length, 1);
  });
});
