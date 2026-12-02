import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { extractUniqueHrefs } from '../../src/html/links.ts';

describe('extractUniqueHrefs', () => {
  test('a page with no links gives none', () => {
    assert.deepEqual(extractUniqueHrefs('<html><body><p>nothing</p></body></html>'), []);
  });

  test('an anchor gives its href', () => {
    assert.deepEqual(extractUniqueHrefs('<a href="/about">About</a>'), ['/about']);
  });

  test('the href comes back as the page wrote it', () => {
    // Resolving is another job. See `resolveHref`.
    assert.deepEqual(extractUniqueHrefs('<a href="  /about ">x</a>'), ['  /about ']);
  });

  test('every kind of href is kept', () => {
    const html = `
      <a href="/one">1</a>
      <a href="two">2</a>
      <a href="//other.com/three">3</a>
      <a href="https://a.com/four">4</a>
      <a href="mailto:help@a.com">5</a>
      <a href="http://[">6</a>
    `;

    assert.deepEqual(extractUniqueHrefs(html), [
      '/one',
      'two',
      '//other.com/three',
      'https://a.com/four',
      'mailto:help@a.com',
      'http://[',
    ]);
  });

  test('an area carries a link too', () => {
    const html = '<map><area href="/spot"></map>';

    assert.deepEqual(extractUniqueHrefs(html), ['/spot']);
  });

  test('an anchor with no href is not a link', () => {
    assert.deepEqual(extractUniqueHrefs('<a name="top">top</a>'), []);
  });

  test('an empty href is not a link', () => {
    assert.deepEqual(extractUniqueHrefs('<a href="">x</a><a href="   ">y</a>'), []);
  });

  test('a stylesheet and a script are not links', () => {
    const html = `
      <link rel="stylesheet" href="/style.css">
      <script src="/app.js"></script>
      <img src="/logo.png">
      <a href="/real">real</a>
    `;

    assert.deepEqual(extractUniqueHrefs(html), ['/real']);
  });

  test('the same href twice on one page gives one link', () => {
    const html = '<a href="/about">a</a><a href="/about">b</a>';

    assert.deepEqual(extractUniqueHrefs(html), ['/about']);
  });

  test('two hrefs that differ only by fragment are two links here', () => {
    // The frontier decides that they are one page. This function reports what
    // the page wrote, and the report needs both lines.
    const html = '<a href="/about">a</a><a href="/about#team">b</a>';

    assert.deepEqual(extractUniqueHrefs(html), ['/about', '/about#team']);
  });

  test('the order the page wrote is kept', () => {
    const html = '<a href="/c">c</a><a href="/a">a</a><a href="/b">b</a>';

    assert.deepEqual(extractUniqueHrefs(html), ['/c', '/a', '/b']);
  });

  test('broken html still gives its links', () => {
    // A crawler meets pages that no validator would accept.
    const html = '<html><body><a href="/one">one<a href="/two">two</body>';

    assert.deepEqual(extractUniqueHrefs(html), ['/one', '/two']);
  });

  test('an entity in an href is decoded', () => {
    assert.deepEqual(extractUniqueHrefs('<a href="/s?a=1&amp;b=2">x</a>'), ['/s?a=1&b=2']);
  });
});
