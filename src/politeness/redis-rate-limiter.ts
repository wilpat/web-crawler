import { Redis } from 'ioredis';
import type { Clock } from '../queue/clock.ts';
import type { RateLimiter } from './rate-limiter.ts';

/**
 * The turn, as one step.
 *
 * The read and the claim are one script, so Redis runs them with nothing in
 * between.
 */
const CLAIM_TURN = `
local readyAt = tonumber(redis.call('GET', KEYS[1]))
local now = tonumber(ARGV[1])
local minGapMs = tonumber(ARGV[2])

if readyAt and readyAt > now then
  return readyAt - now
end

redis.call('SET', KEYS[1], now + minGapMs, 'PX', math.max(minGapMs, 1))
return 0
`;

export interface RedisRateLimiterOptions {
  readonly url: string;
  readonly clock: Clock;
  /** Every crawler of one crawl passes the same name, and no other crawl does. */
  readonly name: string;
}

/**
 * The rate limiter for when many processes crawl one site. They hold one gap
 * per host between them, where a limiter in each process holds one gap each
 * and none of them knows about the others.
 */
export class RedisRateLimiter implements RateLimiter {
  readonly #connection: Redis;
  readonly #clock: Clock;
  readonly #name: string;

  constructor(options: RedisRateLimiterOptions) {
    // The adapter opens the connection it closes, as `BullmqQueue` does.
    this.#connection = new Redis(options.url);
    this.#clock = options.clock;
    this.#name = options.name;
  }

  async waitMsForTurn(host: string, minGapMs: number): Promise<number> {
    const waitMs = await this.#connection.eval(
      CLAIM_TURN,
      1,
      `rate-limiter:${this.#name}:${host}`,
      this.#clock.now(),
      minGapMs,
    );

    // A Lua number comes back as an integer, and the script returns nothing
    // else.
    return waitMs as number;
  }

  async close(): Promise<void> {
    await this.#connection.quit();
  }
}
