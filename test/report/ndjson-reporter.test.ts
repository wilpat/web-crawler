import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NdjsonReporter } from '../../src/report/ndjson-reporter.ts';
import { NoteKind } from '../../src/report/reporter.ts';
import { Outcome } from '../../src/url/admission.ts';

const HOME = 'https://a.com/';

/** A reporter that keeps its lines, and the lines it wrote. */
function bench(): { reporter: NdjsonReporter; lines: string[] } {
  const lines: string[] = [];
  return { reporter: new NdjsonReporter((line) => lines.push(line)), lines };
}

describe('NdjsonReporter', () => {
  test('one page is one line, however many links it has', async () => {
    const { reporter, lines } = bench();
    await reporter.page({
      url: HOME,
      depth: 0,
      links: [
        { href: '/about', url: 'https://a.com/about', outcome: Outcome.Followed },
        { href: '/jobs', url: 'https://a.com/jobs', outcome: Outcome.Duplicate },
      ],
    });

    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0] ?? ''), {
      type: 'page',
      url: HOME,
      depth: 0,
      links: [
        { href: '/about', url: 'https://a.com/about', outcome: 'followed' },
        { href: '/jobs', url: 'https://a.com/jobs', outcome: 'duplicate' },
      ],
    });
  });

  test('a note is one line, and says which kind it is', async () => {
    const { reporter, lines } = bench();
    await reporter.note({ url: HOME, kind: NoteKind.HttpError, detail: 'status 404' });

    assert.deepEqual(JSON.parse(lines[0] ?? ''), {
      type: 'note',
      kind: 'http-error',
      url: HOME,
      detail: 'status 404',
    });
  });

  test('an href the url parser refused keeps its null, and is not dropped', async () => {
    const { reporter, lines } = bench();
    await reporter.page({
      url: HOME,
      depth: 0,
      links: [{ href: 'http://[', url: null, outcome: Outcome.Skipped }],
    });

    assert.deepEqual(JSON.parse(lines[0] ?? '').links, [
      { href: 'http://[', url: null, outcome: 'skipped' },
    ]);
  });

  test('a line holds no newline, so one report cannot become two', async () => {
    // The whole format rests on this. A page whose href held a newline would
    // otherwise write a second line that no reader could parse.
    const { reporter, lines } = bench();
    await reporter.page({
      url: HOME,
      depth: 0,
      links: [{ href: '/a\nb', url: 'https://a.com/ab', outcome: Outcome.Followed }],
    });

    assert.equal(lines[0]?.includes('\n'), false);
    assert.equal(JSON.parse(lines[0] ?? '').links[0].href, '/a\nb');
  });

  test('every line stands alone, so a reader can sort them', async () => {
    const { reporter, lines } = bench();
    await reporter.page({ url: HOME, depth: 0, links: [] });
    await reporter.note({ url: 'https://a.com/x', kind: NoteKind.NotHtml, detail: 'application/pdf' });

    assert.deepEqual(
      lines.map((line) => JSON.parse(line).type),
      ['page', 'note'],
    );
  });
});
