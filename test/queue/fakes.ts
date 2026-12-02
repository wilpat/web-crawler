import type { Clock } from '../../src/queue/clock.ts';
import type { WorkQueue } from '../../src/queue/work-queue.ts';

/**
 * A clock the test moves by hand.
 *
 * Every rule about a lease is a rule about time. With this clock a test steps
 * past a lease in one line. So the lease tests need no timer, and they always
 * agree.
 */
export class TestClock implements Clock {
  #now: number;

  constructor(start = 1_000_000) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  /** A sleep moves this clock, so code under test that waits moves it too. */
  async sleep(ms: number): Promise<void> {
    this.#now += ms;
  }

  /** Moves the clock forward. */
  advance(ms: number): void {
    this.#now += ms;
  }
}

/**
 * A queue that writes down when it was sent to and when it was acked.
 *
 * Two rules of the pipeline are rules about order, not about the result. The
 * next message goes before the ack of this one. Both orders leave the same
 * counts behind, so only the order itself is testable.
 */
export function recordingQueue<T>(
  queue: WorkQueue<T>,
  label: string,
  calls: string[],
): WorkQueue<T> {
  return {
    send: async (body, delayMs) => {
      calls.push(`${label}.send`);
      return await queue.send(body, delayMs);
    },
    ack: async (receipt) => {
      calls.push(`${label}.ack`);
      return await queue.ack(receipt);
    },
    receive: () => queue.receive(),
    defer: (receipt, delayMs, options) => queue.defer(receipt, delayMs, options),
    unfinishedCount: () => queue.unfinishedCount(),
    stats: () => queue.stats(),
    deadLetters: () => queue.deadLetters(),
    close: () => queue.close(),
  };
}

/**
 * Takes and acks every message the queue can give now, in order.
 *
 * A test that reads what a worker queued needs the messages out of the queue,
 * and the worker is not the subject. Delayed and leased messages stay where
 * they are, because `receive` does not offer them.
 */
export async function drain<T>(queue: WorkQueue<T>): Promise<T[]> {
  const bodies: T[] = [];
  for (let lease = await queue.receive(); lease !== null; lease = await queue.receive()) {
    bodies.push(lease.body);
    await queue.ack(lease.receipt);
  }
  return bodies;
}
