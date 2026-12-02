import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { DnsAnswer, DnsLookup } from '../../src/fetch/dns-cache.ts';
import { InMemoryDnsCache } from '../../src/fetch/in-memory-dns-cache.ts';
import { TestClock } from '../queue/fakes.ts';

/** A resolver in the test. It writes down every name it was asked for. */
function fakeLookup(answers: Record<string, string>): DnsLookup & { asked: string[] } {
  const asked: string[] = [];
  const made = async (hostname: string): Promise<DnsAnswer> => {
    asked.push(hostname);
    const address = answers[hostname];
    if (address === undefined) throw new Error(`ENOTFOUND ${hostname}`);
    return { address, family: 4 };
  };
  return Object.assign(made, { asked });
}

/** A cache over a fake resolver, and the parts a test needs to steer it. */
function bench(answers: Record<string, string>, ttlMs = 1000) {
  const clock = new TestClock();
  const lookup = fakeLookup(answers);
  return { cache: new InMemoryDnsCache({ lookup, clock, ttlMs }), clock, lookup };
}

describe('InMemoryDnsCache', () => {
  test('it gives the address the resolver gave', async () => {
    const { cache } = bench({ 'a.com': '10.0.0.1' });

    assert.deepEqual(await cache.lookup('a.com'), { address: '10.0.0.1', family: 4 });
  });

  test('a second question costs no resolver call', async () => {
    const { cache, lookup } = bench({ 'a.com': '10.0.0.1' });

    await cache.lookup('a.com');
    await cache.lookup('a.com');

    assert.deepEqual(lookup.asked, ['a.com']);
  });

  test('questions asked together cost one resolver call', async () => {
    // The same rule as `HttpRobotsPolicy`. The cache holds the promise, so
    // callers that meet in one turn of the event loop share one call.
    const { cache, lookup } = bench({ 'a.com': '10.0.0.1' });

    await Promise.all([cache.lookup('a.com'), cache.lookup('a.com'), cache.lookup('a.com')]);

    assert.deepEqual(lookup.asked, ['a.com']);
  });

  test('another name costs another call', async () => {
    const { cache, lookup } = bench({ 'a.com': '10.0.0.1', 'b.com': '10.0.0.2' });

    await cache.lookup('a.com');
    await cache.lookup('b.com');

    assert.deepEqual(lookup.asked, ['a.com', 'b.com']);
    assert.equal(cache.size, 2);
  });

  test('an answer is asked for again once it goes stale', async () => {
    const { cache, clock, lookup } = bench({ 'a.com': '10.0.0.1' }, 1000);

    await cache.lookup('a.com');
    clock.advance(999);
    await cache.lookup('a.com');
    assert.deepEqual(lookup.asked, ['a.com']);

    clock.advance(1);
    await cache.lookup('a.com');
    assert.deepEqual(lookup.asked, ['a.com', 'a.com']);
  });

  test('a name that did not resolve throws', async () => {
    const { cache } = bench({});

    await assert.rejects(cache.lookup('gone.com'), /ENOTFOUND/);
  });

  test('a name that did not resolve is not kept', async () => {
    // A failure in the cache turns into a resolver outage that lasts the
    // whole crawl. The next caller must be free to ask again.
    const { cache, lookup } = bench({});

    await assert.rejects(cache.lookup('gone.com'));
    await assert.rejects(cache.lookup('gone.com'));

    assert.deepEqual(lookup.asked, ['gone.com', 'gone.com']);
    assert.equal(cache.size, 0);
  });

  test('closing it drops what it holds', async () => {
    const { cache } = bench({ 'a.com': '10.0.0.1' });
    await cache.lookup('a.com');

    await cache.close();

    assert.equal(cache.size, 0);
  });
});
