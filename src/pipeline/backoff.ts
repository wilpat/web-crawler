import type { Jitter } from './jitter.ts';

export interface BackoffOptions {
  /** The longest wait after the first failure. Each failure doubles it. */
  readonly baseMs: number;
  readonly maxMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 250, maxMs: 10_000 };

/**
 * A host that drops fifty requests fails fifty messages in one millisecond,
 * and an exact wait brings all fifty back in one millisecond, on every later
 * try. A near-zero wait is still polite, because the retry asks the rate
 * limiter for a turn like any other fetch.
 */
export function jitteredBackoffMs(
  triesSoFar: number,
  backoff: BackoffOptions,
  jitter: Jitter,
): number {
  const ceilingMs = Math.min(backoff.maxMs, backoff.baseMs * 2 ** (triesSoFar - 1));
  return jitter.msUpTo(ceilingMs);
}
