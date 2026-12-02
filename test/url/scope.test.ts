import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { hostScope } from '../../src/url/scope.ts';

const scope = hostScope(new URL('https://crawlme.example.com/'));
const holds = (href: string): boolean => scope.contains(new URL(href));

describe('hostScope', () => {
  test('a page on the start host is in scope', () => {
    assert.equal(holds('https://crawlme.example.com/about'), true);
  });

  test('http on the start host is in scope', () => {
    // The two are different keys, so the crawler can fetch both, and the site
    // answers the http one with a redirect.
    assert.equal(holds('http://crawlme.example.com/about'), true);
  });

  test('another subdomain is out of scope', () => {
    assert.equal(holds('https://community.example.com/about'), false);
  });

  test('the parent domain is out of scope', () => {
    assert.equal(holds('https://example.com/about'), false);
  });

  test('another port is out of scope', () => {
    assert.equal(holds('https://crawlme.example.com:8443/about'), false);
  });

  test('a mailto link is out of scope', () => {
    assert.equal(holds('mailto:help@example.com'), false);
  });

  test('a javascript link is out of scope', () => {
    assert.equal(holds('javascript:void(0)'), false);
  });
});
