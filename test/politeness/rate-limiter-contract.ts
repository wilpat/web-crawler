import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { RateLimiter } from '../../src/politeness/rate-limiter.ts';
import type { TestClock } from '../queue/fakes.ts';

/** One limiter under test, the clock that drives it, and the way to release it. */
export interface LimiterBench {
  readonly limiter: RateLimiter;
  readonly clock: TestClock;
  dispose(): Promise<void>;
}

export type MakeLimiter = () => Promise<LimiterBench>;

/**
 * The rules every rate limiter keeps.
 *
 * This suite is the contract. It runs once for each adapter, so you write a
 * rule here one time. The memory limiter and a later Redis limiter must both
 * satisfy it.
 *
 * Every rule is a rule about time, so the clock is part of the bench. A test
 * that waits for a real gap is slow and flaky.
 */
export function describeRateLimiter(name: string, makeLimiter: MakeLimiter): void {
  const withLimiter = async (
    body: (limiter: RateLimiter, clock: TestClock) => Promise<void>,
  ): Promise<void> => {
    const bench = await makeLimiter();
    try {
      await body(bench.limiter, bench.clock);
    } finally {
      await bench.dispose();
    }
  };

  describe(name, () => {
    test('the first caller gets the turn', async () => {
      await withLimiter(async (limiter) => {
        assert.equal(await limiter.waitMsForTurn('a.test', 1000), 0);
      });
    });

    test('the second caller is told the whole gap', async () => {
      await withLimiter(async (limiter) => {
        await limiter.waitMsForTurn('a.test', 1000);

        assert.equal(await limiter.waitMsForTurn('a.test', 1000), 1000);
      });
    });

    test('the wait shrinks as the clock moves', async () => {
      await withLimiter(async (limiter, clock) => {
        await limiter.waitMsForTurn('a.test', 1000);
        clock.advance(400);

        assert.equal(await limiter.waitMsForTurn('a.test', 1000), 600);
      });
    });

    test('the turn comes back when the gap has passed', async () => {
      await withLimiter(async (limiter, clock) => {
        await limiter.waitMsForTurn('a.test', 1000);
        clock.advance(1000);

        assert.equal(await limiter.waitMsForTurn('a.test', 1000), 0);
      });
    });

    test('a refused caller takes no place in a line', async () => {
      // Two callers refused at one moment hear the same wait, and neither
      // pushes the host further away.
      await withLimiter(async (limiter) => {
        await limiter.waitMsForTurn('a.test', 1000);

        assert.equal(await limiter.waitMsForTurn('a.test', 1000), 1000);
        assert.equal(await limiter.waitMsForTurn('a.test', 1000), 1000);
      });
    });

    test('hosts are counted apart', async () => {
      await withLimiter(async (limiter) => {
        await limiter.waitMsForTurn('a.test', 1000);

        assert.equal(await limiter.waitMsForTurn('b.test', 1000), 0);
        assert.equal(await limiter.waitMsForTurn('a.test', 1000), 1000);
      });
    });

    test('a gap of zero always gives the turn', async () => {
      await withLimiter(async (limiter) => {
        assert.equal(await limiter.waitMsForTurn('a.test', 0), 0);
        assert.equal(await limiter.waitMsForTurn('a.test', 0), 0);
      });
    });

    test('the gap given now is the gap that is kept', async () => {
      // The gap comes from the host's robots.txt, so it is an argument and
      // not a setting. A caller that asks for a longer gap gets it from now
      // on.
      await withLimiter(async (limiter, clock) => {
        await limiter.waitMsForTurn('a.test', 100);
        clock.advance(100);
        await limiter.waitMsForTurn('a.test', 5000);

        assert.equal(await limiter.waitMsForTurn('a.test', 5000), 5000);
      });
    });

    test('one turn is given out once, however many callers ask together', async () => {
      await withLimiter(async (limiter) => {
        const asked = await Promise.all([
          limiter.waitMsForTurn('a.test', 1000),
          limiter.waitMsForTurn('a.test', 1000),
          limiter.waitMsForTurn('a.test', 1000),
        ]);

        assert.deepEqual(asked, [0, 1000, 1000]);
      });
    });
  });
}
