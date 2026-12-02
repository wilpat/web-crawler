import type { Clock } from '../queue/clock.ts';
import type { DnsAnswer, DnsCache, DnsLookup } from './dns-cache.ts';

export interface InMemoryDnsCacheOptions {
  readonly lookup: DnsLookup;
  readonly clock: Clock;
  readonly ttlMs: number;
}

interface CachedLookup {
  readonly answer: Promise<DnsAnswer>;
  readonly expiresAt: number;
}

/**
 * **It holds the promise and not the address**, for the reason
 * `HttpRobotsPolicy` does. Eight workers can meet a new host in one turn of the
 * event loop. A cache of addresses is empty for all eight and makes eight
 * resolver calls; a cache of promises makes one.
 *
 * The time to live is this crawler's own, not the record's. Reading the real
 * TTL needs a resolver that reports it, and `dns.lookup` does not.
 */
export class InMemoryDnsCache implements DnsCache {
  readonly #lookup: DnsLookup;
  readonly #clock: Clock;
  readonly #ttlMs: number;
  readonly #byHost = new Map<string, CachedLookup>();

  constructor(options: InMemoryDnsCacheOptions) {
    this.#lookup = options.lookup;
    this.#clock = options.clock;
    this.#ttlMs = options.ttlMs;
  }

  async lookup(hostname: string): Promise<DnsAnswer> {
    const found = this.#byHost.get(hostname);
    if (found !== undefined && found.expiresAt > this.#clock.now()) return await found.answer;

    const entry: CachedLookup = {
      answer: this.#lookup(hostname),
      expiresAt: this.#clock.now() + this.#ttlMs,
    };
    this.#byHost.set(hostname, entry);

    try {
      return await entry.answer;
    } catch (cause) {
      // A failure is not kept, or a resolver that is briefly down stays down
      // for the whole crawl. Only this entry goes: a later caller can have
      // started a new lookup whose answer is still on its way.
      if (this.#byHost.get(hostname) === entry) this.#byHost.delete(hostname);
      throw cause;
    }
  }

  get size(): number {
    return this.#byHost.size;
  }

  async close(): Promise<void> {
    this.#byHost.clear();
  }
}
