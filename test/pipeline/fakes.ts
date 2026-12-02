import type { Jitter } from '../../src/pipeline/jitter.ts';

/**
 * A test that asserts a range says less than one that asserts a number, so the
 * range is tested only where it is made, in `backoff.test.ts`.
 */
export function jitterFraction(fraction: number): Jitter {
  return { msUpTo: (ceilingMs) => Math.floor(ceilingMs * fraction) };
}

/** For a test about the wait itself, which jitter would only disturb. */
export const noJitter: Jitter = jitterFraction(0);
