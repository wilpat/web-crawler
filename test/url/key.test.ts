import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { urlWithoutFragment, urlKey } from '../../src/url/key.ts';

const key = (href: string): string => urlKey(new URL(href));

describe('urlKey', () => {
  test('two links that differ only by fragment are one key', () => {
    assert.equal(key('https://a.com/about#team'), key('https://a.com/about'));
  });

  test('the host case does not matter', () => {
    assert.equal(key('https://A.COM/about'), key('https://a.com/about'));
  });

  test('an empty path becomes a slash', () => {
    assert.equal(key('https://a.com'), key('https://a.com/'));
  });

  test('the default port is not part of the key', () => {
    assert.equal(key('https://a.com:443/x'), key('https://a.com/x'));
  });

  test('another port is a different key', () => {
    assert.notEqual(key('https://a.com:8443/x'), key('https://a.com/x'));
  });

  test('the query order does not matter', () => {
    assert.equal(key('https://a.com/s?b=2&a=1'), key('https://a.com/s?a=1&b=2'));
  });

  test('a different query is a different key', () => {
    // A query can select a page, so it cannot be dropped.
    assert.notEqual(key('https://a.com/s?page=1'), key('https://a.com/s?page=2'));
  });

  test('an empty query is not part of the key', () => {
    assert.equal(key('https://a.com/x?'), key('https://a.com/x'));
  });

  test('a trailing slash is a different key', () => {
    // Only the server knows whether these are one page. A redirect answers it,
    // and a redirect costs one hop.
    assert.notEqual(key('https://a.com/about/'), key('https://a.com/about'));
  });

  test('the scheme is part of the key', () => {
    assert.notEqual(key('http://a.com/x'), key('https://a.com/x'));
  });
});

describe('urlWithoutFragment', () => {
  test('the fragment goes, because the server never sees it', () => {
    assert.equal(urlWithoutFragment(new URL('https://a.com/x#top')), 'https://a.com/x');
  });

  test('the query keeps the order the page wrote', () => {
    // The key sorts the query. The request must not.
    assert.equal(urlWithoutFragment(new URL('https://a.com/s?b=2&a=1')), 'https://a.com/s?b=2&a=1');
  });
});
