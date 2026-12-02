import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FanoutReporter } from '../../src/report/fanout-reporter.ts';
import { NoteKind } from '../../src/report/reporter.ts';
import { FakeReporter } from './fake-reporter.ts';

const HOME = 'https://a.com/';
const PAGE = { url: HOME, depth: 0, links: [] };
const NOTE = { url: HOME, kind: NoteKind.NotHtml, detail: 'application/pdf' };

describe('FanoutReporter', () => {
  test('every reporter gets the page', async () => {
    const one = new FakeReporter();
    const two = new FakeReporter();
    await new FanoutReporter([one, two]).page(PAGE);

    assert.deepEqual(one.pages, [PAGE]);
    assert.deepEqual(two.pages, [PAGE]);
  });

  test('every reporter gets the note', async () => {
    const one = new FakeReporter();
    const two = new FakeReporter();
    await new FanoutReporter([one, two]).note(NOTE);

    assert.deepEqual(one.notes, [NOTE]);
    assert.deepEqual(two.notes, [NOTE]);
  });

  test('every reporter is closed', async () => {
    const one = new FakeReporter();
    const two = new FakeReporter();
    await new FanoutReporter([one, two]).close();

    assert.equal(one.closed, true);
    assert.equal(two.closed, true);
  });

  test('the reporters run in the order they were given, one at a time', async () => {
    // Two reporters that wrote at once would cut each other's lines in half.
    const calls: string[] = [];
    const slow = (name: string): FakeReporter => {
      const reporter = new FakeReporter();
      const inner = reporter.page.bind(reporter);
      reporter.page = async (page) => {
        calls.push(`${name} in`);
        await Promise.resolve();
        calls.push(`${name} out`);
        return await inner(page);
      };
      return reporter;
    };

    await new FanoutReporter([slow('one'), slow('two')]).page(PAGE);

    assert.deepEqual(calls, ['one in', 'one out', 'two in', 'two out']);
  });

  test('no reporter at all is not an error', async () => {
    const fanout = new FanoutReporter([]);
    await fanout.page(PAGE);
    await fanout.note(NOTE);
    await fanout.close();
  });
});
