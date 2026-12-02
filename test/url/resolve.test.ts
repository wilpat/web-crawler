import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resolveHref } from '../../src/url/resolve.ts';

const page = new URL('https://a.com/docs/guide');
const absolute = (href: string): string | null => resolveHref(href, page)?.href ?? null;

describe('resolveHref', () => {
  test('a relative href joins the page directory', () => {
    assert.equal(absolute('intro'), 'https://a.com/docs/intro');
  });

  test('a root relative href replaces the path', () => {
    assert.equal(absolute('/about'), 'https://a.com/about');
  });

  test('an absolute href stands alone', () => {
    assert.equal(absolute('https://b.com/x'), 'https://b.com/x');
  });

  test('a scheme relative href takes the scheme of the page', () => {
    assert.equal(absolute('//b.com/x'), 'https://b.com/x');
  });

  test('a fragment href points back at the page', () => {
    assert.equal(absolute('#top'), 'https://a.com/docs/guide#top');
  });

  test('an href the parser refuses gives null', () => {
    assert.equal(absolute('http://['), null);
  });

  test('the space and the newlines inside an href do not matter', () => {
    // HTML lets an author break an href over two lines.
    assert.equal(absolute('  /a\n/b  '), 'https://a.com/a/b');
  });

  test('a mailto href resolves, and the scope refuses it later', () => {
    // Resolution has one job. See src/url/resolve.ts.
    assert.equal(absolute('mailto:help@a.com'), 'mailto:help@a.com');
  });
});
