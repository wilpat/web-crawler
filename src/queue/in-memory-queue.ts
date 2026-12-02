import { randomUUID } from 'node:crypto';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { DeferOptions, Lease, QueueOptions, QueueStats, WorkQueue } from './work-queue.ts';

interface QueuedMessage<T> {
  readonly body: T;
  /** No worker may take the message before this time. */
  visibleAt: number;
  /** Null when no worker holds the message. */
  receipt: string | null;
  /** Only read while a worker holds the message. */
  leaseUntil: number;
  receiveCount: number;
}

/**
 * Keeps every rule of the port, the lease and the dead list included, so a
 * default crawl behaves like a crawl on Redis. Only a crash costs more.
 */
export class InMemoryQueue<T> implements WorkQueue<T> {
  /** Insertion order is the queue order. */
  readonly #entries = new Map<string, QueuedMessage<T>>();
  /** The ids a worker holds now. Expiry reads only these. */
  readonly #leased = new Set<string>();
  /** The current receipt of each held message, so a stale one finds nothing. */
  readonly #idByReceipt = new Map<string, string>();
  readonly #dead: T[] = [];
  readonly #leaseMs: number;
  readonly #maxReceives: number;
  readonly #clock: Clock;

  constructor(options: QueueOptions & { readonly clock?: Clock }) {
    this.#leaseMs = options.leaseMs;
    this.#maxReceives = options.maxReceives;
    this.#clock = options.clock ?? systemClock;
  }

  async send(body: T, delayMs = 0): Promise<void> {
    this.#entries.set(randomUUID(), {
      body,
      visibleAt: this.#clock.now() + delayMs,
      receipt: null,
      leaseUntil: 0,
      receiveCount: 0,
    });
  }

  async receive(): Promise<Lease<T> | null> {
    const now = this.#clock.now();
    this.#releaseExpiredLeases(now);

    // The scan steps over the messages a delay hides, which costs one pass
    // when many messages wait on a crawl delay. A real queue keeps a separate
    // delayed set for this. See CONTEXT.md.
    for (const [id, entry] of this.#entries) {
      if (this.#leased.has(id) || entry.visibleAt > now) continue;

      entry.receiveCount += 1;
      if (entry.receiveCount > this.#maxReceives) {
        // A page the crawler can never fetch stops moving here, so it cannot
        // spin for ever.
        this.#dead.push(entry.body);
        this.#entries.delete(id);
        continue;
      }

      const receipt = randomUUID();
      entry.receipt = receipt;
      entry.leaseUntil = now + this.#leaseMs;
      this.#leased.add(id);
      this.#idByReceipt.set(receipt, id);
      return { body: entry.body, receipt, receiveCount: entry.receiveCount };
    }

    return null;
  }

  async ack(receipt: string): Promise<void> {
    const id = this.#idByReceipt.get(receipt);
    // A stale receipt finds nothing. The lease expired, so another worker owns
    // the message and this ack would delete work in progress.
    if (id === undefined) return;

    this.#idByReceipt.delete(receipt);
    this.#leased.delete(id);
    this.#entries.delete(id);
  }

  async defer(receipt: string, delayMs: number, options: DeferOptions = {}): Promise<void> {
    const id = this.#idByReceipt.get(receipt);
    if (id === undefined) return;

    const entry = this.#entries.get(id);
    if (entry === undefined) return;

    // A delivery the worker never tried comes off the count `receive` put on,
    // so a crawl delay can hold a page as long as the host asks and the page
    // still ends in the report. Nothing spins for ever on this: a wait always
    // ends by itself, and only a try can fail again.
    if (options.countsAsTry === false) entry.receiveCount -= 1;

    this.#endLease(id, entry);
    // The entry keeps its place in the map, so a worker that gives back work
    // it did not do loses nothing.
    entry.visibleAt = this.#clock.now() + delayMs;
  }

  async unfinishedCount(): Promise<number> {
    return this.#entries.size;
  }

  async stats(): Promise<QueueStats> {
    const now = this.#clock.now();
    this.#releaseExpiredLeases(now);

    return [...this.#entries].reduce<QueueStats>(
      (counts, [id, entry]) => {
        if (this.#leased.has(id)) return { ...counts, leased: counts.leased + 1 };
        if (entry.visibleAt > now) return { ...counts, delayed: counts.delayed + 1 };
        return { ...counts, visible: counts.visible + 1 };
      },
      { visible: 0, leased: 0, delayed: 0, dead: this.#dead.length },
    );
  }

  async deadLetters(): Promise<readonly T[]> {
    return [...this.#dead];
  }

  async close(): Promise<void> {}

  /**
   * The fault tolerance of the crawler in four lines. Nothing asks whether a
   * worker is alive: a worker finishes in time or loses the message, and a
   * worker that died does neither.
   */
  #releaseExpiredLeases(now: number): void {
    for (const id of this.#leased) {
      const entry = this.#entries.get(id);
      if (entry === undefined || entry.leaseUntil > now) continue;

      this.#endLease(id, entry);
      entry.visibleAt = now;
    }
  }

  #endLease(id: string, entry: QueuedMessage<T>): void {
    if (entry.receipt !== null) this.#idByReceipt.delete(entry.receipt);
    entry.receipt = null;
    this.#leased.delete(id);
  }
}
