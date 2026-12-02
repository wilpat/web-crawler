import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HttpRobotsPolicy } from '../../src/politeness/http-robots-policy.ts';
import { FakeTextSource } from './fake-text-source.ts';

const ROBOTS = 'https://a.test/robots.txt';

const policyOn = (
  text: string | null,
): { policy: HttpRobotsPolicy; texts: FakeTextSource } => {
  const texts = new FakeTextSource();
  if (text !== null) texts.give(ROBOTS, text);
  return { policy: new HttpRobotsPolicy({ textSource: texts.source }), texts };
};

describe('HttpRobotsPolicy, reading the file', () => {
  test('it asks for robots.txt at the root of the host', async () => {
    const { policy, texts } = policyOn('User-agent: *\nDisallow: /admin');

    await policy.allows(new URL('https://a.test/deep/page'));

    assert.deepEqual(texts.requested, [ROBOTS]);
  });

  test('a disallowed path is refused', async () => {
    const { policy } = policyOn('User-agent: *\nDisallow: /admin');

    assert.equal(await policy.allows(new URL('https://a.test/admin/users')), false);
    assert.equal(await policy.allows(new URL('https://a.test/help')), true);
  });

  test('the query counts, because a rule may name one', async () => {
    const { policy } = policyOn('User-agent: *\nDisallow: /search?q=');

    assert.equal(await policy.allows(new URL('https://a.test/search?q=cats')), false);
    assert.equal(await policy.allows(new URL('https://a.test/search')), true);
  });

  test('the crawl delay comes from the same file', async () => {
    const { policy } = policyOn('User-agent: *\nCrawl-delay: 2');

    assert.equal(await policy.crawlDelayMs(new URL('https://a.test/')), 2000);
  });

  test('a host with no robots.txt allows everything', async () => {
    const { policy } = policyOn(null);

    assert.equal(await policy.allows(new URL('https://a.test/anything')), true);
    assert.equal(await policy.crawlDelayMs(new URL('https://a.test/')), 0);
  });

  test('it answers to its own name over the star group', async () => {
    const { policy } = policyOn(
      'User-agent: *\nDisallow: /\n\nUser-agent: web-crawler\nDisallow: /private',
    );

    assert.equal(await policy.allows(new URL('https://a.test/public')), true);
    assert.equal(await policy.allows(new URL('https://a.test/private')), false);
  });

  test('the name it answers to can be changed', async () => {
    const texts = new FakeTextSource().give(ROBOTS, 'User-agent: other-bot\nDisallow: /x');
    const policy = new HttpRobotsPolicy({ textSource: texts.source, userAgent: 'other-bot' });

    assert.equal(await policy.allows(new URL('https://a.test/x')), false);
  });
});

describe('HttpRobotsPolicy, one fetch per host', () => {
  test('many questions about one host cost one fetch', async () => {
    const { policy, texts } = policyOn('User-agent: *\nCrawl-delay: 1');

    await policy.allows(new URL('https://a.test/one'));
    await policy.allows(new URL('https://a.test/two'));
    await policy.crawlDelayMs(new URL('https://a.test/three'));

    assert.deepEqual(texts.requested, [ROBOTS]);
  });

  test('questions asked together cost one fetch', async () => {
    // The rule that matters. Ten workers can meet a new host in one turn of
    // the event loop. The cache holds the promise, so nine wait on the fetch
    // the tenth started. A cache of rules fetches ten times.
    const { policy, texts } = policyOn('User-agent: *\nDisallow: /admin');
    texts.hold();

    const asked = Promise.all([
      policy.allows(new URL('https://a.test/one')),
      policy.allows(new URL('https://a.test/admin')),
      policy.crawlDelayMs(new URL('https://a.test/two')),
    ]);
    texts.release();

    assert.deepEqual(await asked, [true, false, 0]);
    assert.deepEqual(texts.requested, [ROBOTS]);
  });

  test('another host costs another fetch', async () => {
    const texts = new FakeTextSource()
      .give(ROBOTS, 'User-agent: *\nDisallow: /x')
      .give('https://b.test/robots.txt', 'User-agent: *\nDisallow: /y');
    const policy = new HttpRobotsPolicy({ textSource: texts.source });

    assert.equal(await policy.allows(new URL('https://a.test/x')), false);
    assert.equal(await policy.allows(new URL('https://b.test/x')), true);
    assert.equal(await policy.allows(new URL('https://b.test/y')), false);

    assert.deepEqual(texts.requested, [ROBOTS, 'https://b.test/robots.txt']);
    assert.equal(policy.hostCount, 2);
  });

  test('another port is another host', async () => {
    // The origin is the key, and a port is part of an origin. So two servers
    // on one machine publish two files.
    const { policy, texts } = policyOn('User-agent: *\nDisallow: /x');

    await policy.allows(new URL('https://a.test/x'));
    await policy.allows(new URL('https://a.test:8443/x'));

    assert.deepEqual(texts.requested, [ROBOTS, 'https://a.test:8443/robots.txt']);
  });

  test('a file it could not read is cached like any other answer', async () => {
    // The honest cost of caching every answer. One failed request turns
    // robots off for that host for the whole crawl.
    const { policy, texts } = policyOn(null);

    await policy.allows(new URL('https://a.test/one'));
    await policy.allows(new URL('https://a.test/two'));

    assert.deepEqual(texts.requested, [ROBOTS]);
  });
});
