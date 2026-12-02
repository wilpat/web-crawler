import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { allowAllRobots, withMinimumCrawlDelay } from '../../src/politeness/robots-policy.ts';
import { fakeRobotsPolicy } from './fake-robots-policy.ts';

const HOME = new URL('https://a.com/');

describe('allowAllRobots', () => {
  test('it allows every URL and asks for no wait', async () => {
    assert.equal(await allowAllRobots.allows(new URL('https://a.com/admin')), true);
    assert.equal(await allowAllRobots.crawlDelayMs(HOME), 0);
  });
});

describe('withMinimumCrawlDelay', () => {
  test('it raises a delay the host did not ask for', async () => {
    const policy = withMinimumCrawlDelay(fakeRobotsPolicy({ crawlDelayMs: 0 }), 500);

    assert.equal(await policy.crawlDelayMs(HOME), 500);
  });

  test('the host wins when it asks for longer', async () => {
    // A floor, not an override. A host that wants ten seconds gets ten.
    const policy = withMinimumCrawlDelay(fakeRobotsPolicy({ crawlDelayMs: 10_000 }), 500);

    assert.equal(await policy.crawlDelayMs(HOME), 10_000);
  });

  test('it does not change what the host allows', async () => {
    const policy = withMinimumCrawlDelay(fakeRobotsPolicy({ refuse: ['/admin'] }), 500);

    assert.equal(await policy.allows(new URL('https://a.com/admin')), false);
    assert.equal(await policy.allows(HOME), true);
  });

  test('a floor of zero changes nothing', async () => {
    const policy = withMinimumCrawlDelay(fakeRobotsPolicy({ crawlDelayMs: 250 }), 0);

    assert.equal(await policy.crawlDelayMs(HOME), 250);
  });
});
