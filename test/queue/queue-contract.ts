import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WorkQueue } from '../../src/queue/work-queue.ts';

/** What the suite asks an adapter to build. */
export interface QueueSetup {
  /** How often the queue sends one message before it stops. */
  readonly maxReceives: number;
}

/** One queue under test, and the way to move time forward for it. */
export interface QueueBench {
  readonly queue: WorkQueue<string>;

  /**
   * How long to wait until a lease on this queue is certainly reclaimable.
   *
   * The adapter names this, and the suite does not. The memory queue steps a
   * test clock, so any value costs nothing. A queue on Redis waits for real
   * time, and it does not see an expired lock at the moment it expires. A
   * periodic check finds it. So the value there covers the lock and the check
   * together, and only the adapter knows both.
   */
  readonly leaseMs: number;

  /** Moves time forward, however this adapter does it. */
  passTime(ms: number): Promise<void>;

  dispose(): Promise<void>;
}

export type MakeQueue = (setup: QueueSetup) => Promise<QueueBench>;

/**
 * A delay long enough that no reader mistakes it for a lease that ran out. A
 * deferred message waits because a worker asked it to, not because a worker
 * vanished.
 */
const chosenDelay = (bench: QueueBench): number => bench.leaseMs * 2;

/**
 * The rules every work queue keeps.
 *
 * This suite is the contract. It runs once for each adapter, so you write a
 * rule here one time and every adapter must satisfy it. An adapter that drifts
 * from the port fails here, not in a crawl.
 *
 * The suite gives the rules. It gives no durations, because a duration belongs
 * to the adapter. The memory queue fakes time and a queue on Redis cannot, so
 * a number that costs nothing in one costs seconds in the other.
 */
export function describeWorkQueue(name: string, makeQueue: MakeQueue): void {
  /** Builds a queue, runs the body, and always releases the adapter. */
  const withQueue = async (
    setup: Partial<QueueSetup>,
    body: (bench: QueueBench) => Promise<void>,
  ): Promise<void> => {
    const bench = await makeQueue({ maxReceives: 5, ...setup });
    try {
      await body(bench);
    } finally {
      await bench.dispose();
    }
  };

  describe(name, () => {
    test('an empty queue hands out nothing', async () => {
      await withQueue({}, async ({ queue }) => {
        assert.equal(await queue.receive(), null);
        assert.equal(await queue.unfinishedCount(), 0);
      });
    });

    test('a sent message comes back with its body', async () => {
      await withQueue({}, async ({ queue }) => {
        await queue.send('a');

        const lease = await queue.receive();
        assert.equal(lease?.body, 'a');
        assert.equal(lease?.receiveCount, 1);
      });
    });

    test('a leased message is invisible to the next receive', async () => {
      await withQueue({}, async ({ queue }) => {
        await queue.send('a');
        await queue.receive();

        assert.equal(await queue.receive(), null);
        // The message did not leave the queue. A worker holds it.
        assert.equal(await queue.unfinishedCount(), 1);
      });
    });

    test('an acked message leaves the queue', async () => {
      await withQueue({}, async ({ queue }) => {
        await queue.send('a');
        const lease = await queue.receive();
        await queue.ack(lease!.receipt);

        assert.equal(await queue.unfinishedCount(), 0);
        assert.equal(await queue.receive(), null);
      });
    });

    test('an expired lease makes the message visible again', async () => {
      // This rule stops a dead crawler from hanging the next run. Nothing
      // here asks whether the worker is alive. Only the clock moves.
      await withQueue({}, async ({ queue, passTime, leaseMs }) => {
        await queue.send('a');
        await queue.receive();

        await passTime(leaseMs + 1);

        const second = await queue.receive();
        assert.equal(second?.body, 'a');
      });
    });

    test('the receive count grows with each delivery', async () => {
      await withQueue({}, async ({ queue, passTime, leaseMs }) => {
        await queue.send('a');

        assert.equal((await queue.receive())?.receiveCount, 1);
        await passTime(leaseMs + 1);
        assert.equal((await queue.receive())?.receiveCount, 2);
      });
    });

    test('defer with no delay puts the message back at once', async () => {
      await withQueue({}, async ({ queue }) => {
        await queue.send('a');
        const lease = await queue.receive();
        await queue.defer(lease!.receipt, 0);

        assert.equal((await queue.receive())?.body, 'a');
      });
    });

    test('defer with a delay hides the message until it passes', async () => {
      await withQueue({}, async (bench) => {
        const { queue, passTime } = bench;
        const delay = chosenDelay(bench);

        await queue.send('a');
        const lease = await queue.receive();
        await queue.defer(lease!.receipt, delay);

        assert.equal(await queue.receive(), null);
        // The message still counts. A crawl that reads this as drained stops
        // while work waits.
        assert.equal(await queue.unfinishedCount(), 1);

        await passTime(delay + 1);
        assert.equal((await queue.receive())?.body, 'a');
      });
    });

    test('a message the queue delivered too often goes to the dead list', async () => {
      await withQueue({ maxReceives: 2 }, async ({ queue, passTime, leaseMs }) => {
        await queue.send('poison');

        await queue.receive();
        await passTime(leaseMs + 1);
        await queue.receive();
        await passTime(leaseMs + 1);

        assert.equal(await queue.receive(), null);
        assert.deepEqual(await queue.deadLetters(), ['poison']);
        assert.equal(await queue.unfinishedCount(), 0);
      });
    });

    test('a defer that tried counts towards the dead list', async () => {
      await withQueue({ maxReceives: 2 }, async ({ queue }) => {
        await queue.send('broken');

        const first = await queue.receive();
        await queue.defer(first!.receipt, 0);
        const second = await queue.receive();
        await queue.defer(second!.receipt, 0);

        assert.equal(await queue.receive(), null);
        assert.deepEqual(await queue.deadLetters(), ['broken']);
      });
    });

    test('a defer that did not try never reaches the dead list', async () => {
      // The rule politeness rests on. A host with a crawl delay hands the
      // same page back many times, and the page is healthy every time. See
      // `DeferOptions.countsAsTry`.
      await withQueue({ maxReceives: 2 }, async ({ queue }) => {
        await queue.send('waiting');

        for (let turn = 0; turn < 10; turn += 1) {
          const lease = await queue.receive();
          assert.notEqual(lease, null);
          await queue.defer(lease!.receipt, 0, { countsAsTry: false });
        }

        assert.deepEqual(await queue.deadLetters(), []);
        assert.equal(await queue.unfinishedCount(), 1);
      });
    });

    test('a defer that did not try leaves the tries it already had', async () => {
      // It takes off the delivery it gives back, and no more. A page that
      // failed once is still one try closer to the dead list after it waits
      // for a host.
      await withQueue({ maxReceives: 2 }, async ({ queue }) => {
        await queue.send('failed once');

        const first = await queue.receive();
        await queue.defer(first!.receipt, 0);

        const waited = await queue.receive();
        await queue.defer(waited!.receipt, 0, { countsAsTry: false });

        // The second real try is the last one this message gets.
        const second = await queue.receive();
        assert.equal(second?.receiveCount, 2);
        await queue.defer(second!.receipt, 0);

        assert.equal(await queue.receive(), null);
        assert.deepEqual(await queue.deadLetters(), ['failed once']);
      });
    });

    test('a lease that expires counts, whatever the worker meant', async () => {
      // The worker is not there to say it did not try, so the queue counts
      // the delivery. Without that, a page that kills every worker which
      // touches it goes round for ever.
      await withQueue({ maxReceives: 2 }, async ({ queue, passTime, leaseMs }) => {
        await queue.send('killer');

        const lease = await queue.receive();
        await queue.defer(lease!.receipt, 0, { countsAsTry: false });
        await queue.receive();
        await passTime(leaseMs + 1);
        await queue.receive();
        await passTime(leaseMs + 1);

        assert.equal(await queue.receive(), null);
        assert.deepEqual(await queue.deadLetters(), ['killer']);
      });
    });

    test('a stale receipt cannot ack', async () => {
      await withQueue({}, async ({ queue, passTime, leaseMs }) => {
        await queue.send('a');
        const first = await queue.receive();

        await passTime(leaseMs + 1);
        const second = await queue.receive();
        assert.notEqual(second, null);

        // The first worker was too slow. Its ack must not delete the work
        // the second worker does now.
        await queue.ack(first!.receipt);
        assert.equal(await queue.unfinishedCount(), 1);

        await queue.ack(second!.receipt);
        assert.equal(await queue.unfinishedCount(), 0);
      });
    });

    test('a stale receipt cannot defer', async () => {
      await withQueue({}, async ({ queue, passTime, leaseMs }) => {
        await queue.send('a');
        const first = await queue.receive();

        await passTime(leaseMs + 1);
        const second = await queue.receive();

        await queue.defer(first!.receipt, 0);
        // The second worker still holds the message, so nothing is visible.
        assert.equal(await queue.receive(), null);

        await queue.ack(second!.receipt);
        assert.equal(await queue.unfinishedCount(), 0);
      });
    });

    test('a send delay holds the message back', async () => {
      await withQueue({}, async (bench) => {
        const { queue, passTime } = bench;
        const delay = chosenDelay(bench);

        await queue.send('a', delay);

        assert.equal(await queue.receive(), null);
        await passTime(delay + 1);
        assert.equal((await queue.receive())?.body, 'a');
      });
    });

    test('pending counts visible, leased and delayed together', async () => {
      await withQueue({}, async (bench) => {
        const { queue } = bench;

        await queue.send('leased');
        await queue.send('delayed');
        await queue.send('visible');

        await queue.receive();
        const second = await queue.receive();
        await queue.defer(second!.receipt, chosenDelay(bench));

        assert.deepEqual(await queue.stats(), {
          visible: 1,
          leased: 1,
          delayed: 1,
          dead: 0,
        });
        assert.equal(await queue.unfinishedCount(), 3);
      });
    });

    test('the queue is first in first out', async () => {
      await withQueue({}, async ({ queue }) => {
        await queue.send('a');
        await queue.send('b');
        await queue.send('c');

        const order: string[] = [];
        for (let i = 0; i < 3; i += 1) {
          const lease = await queue.receive();
          order.push(lease!.body);
          await queue.ack(lease!.receipt);
        }

        assert.deepEqual(order, ['a', 'b', 'c']);
      });
    });

    test('a deferred message comes back at once, and nothing is lost', async () => {
      await withQueue({}, async ({ queue }) => {
        await queue.send('a');
        await queue.send('b');

        const lease = await queue.receive();
        await queue.defer(lease!.receipt, 0);

        // The worker gave back work it did not do, and no worker waits for it.
        // This is the rule a stopped crawler rests on. See `FetchWorker`.
        const first = await queue.receive();
        const second = await queue.receive();
        assert.deepEqual([first?.body, second?.body].toSorted(), ['a', 'b']);

        // **Where it lands in the line is not part of the contract.** The
        // memory queue leaves the message where it was and BullMQ puts it at
        // the back. Nothing in the crawler depends on the order, and asserting
        // it here made the suite fail against Redis. See README.md.
      });
    });
  });
}
