import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { RedisRateLimiter } from '../../src/politeness/redis-rate-limiter.ts';
import { TestClock } from '../queue/fakes.ts';
import { describeRateLimiter } from './rate-limiter-contract.ts';

const url = process.env['REDIS_URL'];

if (url === undefined) {
  // The default suite runs with no server and no network. To get this run,
  // start Redis and set REDIS_URL. See README.md.
  describe('RedisRateLimiter', () => {
    test('skipped, REDIS_URL is not set', { skip: true }, () => {});
  });
} else {
  const redisUrl = url;

  describeRateLimiter('RedisRateLimiter', async () => {
    const clock = new TestClock();
    // A new name for each test, so one test never sees another's hosts.
    const limiter = new RedisRateLimiter({ url: redisUrl, clock, name: randomUUID() });

    return { limiter, clock, dispose: () => limiter.close() };
  });

  /**
   * The rule the contract cannot hold this adapter to.
   *
   * Two memory limiters are two maps, so the rule is false there by design.
   * Here it is the whole reason the adapter exists, and it stands for the two
   * crawler processes that cannot share anything else.
   */
  describe('RedisRateLimiter, shared between crawlers', () => {
    const withTwoLimiters = async (
      body: (one: RedisRateLimiter, two: RedisRateLimiter) => Promise<void>,
    ): Promise<void> => {
      const clock = new TestClock();
      const name = randomUUID();
      const one = new RedisRateLimiter({ url: redisUrl, clock, name });
      const two = new RedisRateLimiter({ url: redisUrl, clock, name });

      try {
        await body(one, two);
      } finally {
        await Promise.all([one.close(), two.close()]);
      }
    };

    test('the turn one limiter takes is a turn the other cannot take', async () => {
      await withTwoLimiters(async (one, two) => {
        assert.equal(await one.waitMsForTurn('a.test', 1000), 0);

        assert.equal(await two.waitMsForTurn('a.test', 1000), 1000);
      });
    });

    test('one turn is given out once, however many limiters ask together', async () => {
      await withTwoLimiters(async (one, two) => {
        const asked = await Promise.all([
          one.waitMsForTurn('a.test', 1000),
          two.waitMsForTurn('a.test', 1000),
          one.waitMsForTurn('a.test', 1000),
          two.waitMsForTurn('a.test', 1000),
        ]);

        assert.deepEqual(asked.toSorted(), [0, 1000, 1000, 1000]);
      });
    });
  });
}
