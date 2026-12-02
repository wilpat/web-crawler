import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { NoteKind } from '../../src/report/reporter.ts';
import { TextReporter } from '../../src/report/text-reporter.ts';
import { Outcome } from '../../src/url/admission.ts';

describe('TextReporter', () => {
  let lines: string[];
  let reporter: TextReporter;

  beforeEach(() => {
    lines = [];
    reporter = new TextReporter((line) => lines.push(line));
  });

  test('a page names its url, its depth and how many links it has', async () => {
    await reporter.page({ url: 'https://a.com/', depth: 0, links: [] });

    assert.deepEqual(lines, ['https://a.com/  (depth 0, 0 links)']);
  });

  test('every link is printed under its page, with its outcome', async () => {
    await reporter.page({
      url: 'https://a.com/',
      depth: 1,
      links: [
        { href: '/about', url: 'https://a.com/about', outcome: Outcome.Followed },
        { href: 'mailto:x@a.com', url: 'mailto:x@a.com', outcome: Outcome.External },
        { href: 'http://[', url: null, outcome: Outcome.Skipped },
      ],
    });

    assert.deepEqual(lines[0]?.split('\n'), [
      'https://a.com/  (depth 1, 3 links)',
      '  followed         /about -> https://a.com/about',
      '  external         mailto:x@a.com',
      '  skipped          http://[',
    ]);
  });

  test('a page is written in one call, so two workers cannot cut it in half', async () => {
    await reporter.page({
      url: 'https://a.com/',
      depth: 0,
      links: [{ href: '/x', url: 'https://a.com/x', outcome: Outcome.Followed }],
    });

    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /1 link\)/);
  });

  test('a note names the url and what happened', async () => {
    await reporter.note({
      url: 'https://a.com/moved',
      kind: NoteKind.Redirect,
      detail: '301 to https://a.com/about',
    });

    assert.deepEqual(lines, [
      '! redirect         https://a.com/moved  301 to https://a.com/about',
    ]);
  });

  test('a duplicate link and a copy note are two different words', async () => {
    // A link is a duplicate when another page already queued that URL. A page
    // is a copy when its body is one the crawler has already read. The report
    // must not use one word for both.
    await reporter.page({
      url: 'https://a.com/',
      depth: 0,
      links: [{ href: '/x', url: 'https://a.com/x', outcome: Outcome.Duplicate }],
    });
    await reporter.note({
      url: 'https://a.com/team/index.html',
      kind: NoteKind.Copy,
      detail: 'same page as https://a.com/team',
    });

    assert.deepEqual(lines, [
      'https://a.com/  (depth 0, 1 link)\n  duplicate        /x -> https://a.com/x',
      '! copy             https://a.com/team/index.html  same page as https://a.com/team',
    ]);
  });

  test('the words line up, so the urls start in one column', async () => {
    await reporter.note({ url: 'https://a.com/x', kind: NoteKind.NotHtml, detail: 'application/pdf' });
    await reporter.note({ url: 'https://a.com/y', kind: NoteKind.HttpError, detail: 'status 404' });

    const starts = lines.map((line) => line.indexOf('https://a.com/'));
    assert.equal(starts[0], starts[1]);
  });
});
