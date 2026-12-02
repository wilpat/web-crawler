import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { admitAll, requireEveryPolicy, depthCap } from '../../src/url/admission.ts';

const url = new URL('https://a.com/x');

describe('depthCap', () => {
  test('the start url is admitted', () => {
    assert.equal(depthCap(2).admits(url, 0), true);
  });

  test('a url at the limit is admitted', () => {
    assert.equal(depthCap(2).admits(url, 2), true);
  });

  test('a url past the limit is refused', () => {
    assert.equal(depthCap(2).admits(url, 3), false);
  });

  test('a limit of zero fetches the start url only', () => {
    assert.equal(depthCap(0).admits(url, 0), true);
    assert.equal(depthCap(0).admits(url, 1), false);
  });
});

describe('requireEveryPolicy', () => {
  test('no policy admits everything', () => {
    assert.equal(requireEveryPolicy([]).admits(url, 99), true);
  });

  test('one refusal is enough', () => {
    assert.equal(requireEveryPolicy([admitAll, depthCap(1)]).admits(url, 5), false);
  });

  test('every policy must agree', () => {
    assert.equal(requireEveryPolicy([admitAll, depthCap(1)]).admits(url, 1), true);
  });
});
