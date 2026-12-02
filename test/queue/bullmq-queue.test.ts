import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { BullmqQueue } from '../../src/queue/bullmq-queue.ts';
import { describeWorkQueue } from './queue-contract.ts';

const url = process.env['REDIS_URL'];

/**
 * How long a worker holds a job before BullMQ takes it back.
 *
 * This is real time and not a test clock, so the number costs seconds. It is
 * as small as the stalled check allows.
 */
const leaseMs = 200;

/** How often the stalled check runs. */
const stalledIntervalMs = 50;

/**
 * How long a test waits before it can be sure a lease is gone.
 *
 * BullMQ does not act the moment a lock expires. One check marks the job a
 * candidate, and the next check moves it. So a test waits for the lock and
 * then for two checks. This number covers all three with room to spare.
 */
const recoveryMs = leaseMs + stalledIntervalMs * 4;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

if (url === undefined) {
  // The default suite runs with no server and no network. To get this run,
  // start Redis and set REDIS_URL. See README.md.
  describe('BullmqQueue', () => {
    test('skipped, REDIS_URL is not set', { skip: true }, () => {});
  });
} else {
  describeWorkQueue('BullmqQueue', async ({ maxReceives }) => {
    // A new name for each test, so one test never sees another's messages.
    const queue = new BullmqQueue<string>({
      url,
      name: `contract-${randomUUID()}`,
      leaseMs,
      maxReceives,
      stalledIntervalMs,
    });

    return {
      queue,
      leaseMs: recoveryMs,
      passTime: sleep,
      dispose: () => queue.close(),
    };
  });
}
