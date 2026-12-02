import type { Clock } from '../queue/clock.ts';
import type { RateLimiter } from './rate-limiter.ts';

export class InMemoryRateLimiter implements RateLimiter {
  readonly #clock: Clock;
  readonly #readyAt = new Map<string, number>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  async waitMsForTurn(host: string, minGapMs: number): Promise<number> {
    const now = this.#clock.now();
    const readyAt = this.#readyAt.get(host) ?? 0;

    if (readyAt > now) return readyAt - now;

    // The claim happens here, and only here. Nothing awaits between the read
    // above and this write, so no second caller reads the old value.
    this.#readyAt.set(host, now + minGapMs);
    return 0;
  }

  async close(): Promise<void> {}
}
