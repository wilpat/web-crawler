import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { plural } from '../../src/report/line.ts';

describe('plural', () => {
  test('one takes the singular', () => {
    assert.equal(plural(1, 'page', 'pages'), '1 page');
  });

  test('none takes the plural, and two do as well', () => {
    assert.equal(plural(0, 'page', 'pages'), '0 pages');
    assert.equal(plural(2, 'page', 'pages'), '2 pages');
  });

  test('a word whose plural is not the singular with an s', () => {
    // This is why both words are given.
    assert.equal(plural(2, 'body', 'bodies'), '2 bodies');
    assert.equal(plural(2, 'copy', 'copies'), '2 copies');
  });
});
