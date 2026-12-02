/**
 * The source of time for the whole crawl.
 *
 * It is a port because a test that waits for a real lease is slow and flaky. A
 * test clock steps forward by hand, so the lease tests run in microseconds.
 */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
