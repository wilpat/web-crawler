import { randomUUID } from 'node:crypto';
import { Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { DeferOptions, Lease, QueueOptions, QueueStats, WorkQueue } from './work-queue.ts';

const JOB_NAME = 'url.queued';

/**
 * The lock is gone, the lock belongs to another token, the job left the active
 * list, or the job left the queue. All four mean the receipt is stale, and the
 * port says a stale receipt does nothing.
 */
const STALE_RECEIPT_CODES = new Set([-1, -2, -3, -6]);

export interface BullmqQueueOptions extends QueueOptions {
  readonly url: string;
  /** Two queues in one Redis must not share it. */
  readonly name: string;
  /** How often the stalled check looks for the job of a worker that died. */
  readonly stalledIntervalMs: number;
}

/**
 * The queue for when many processes share the work. It keeps every rule of the
 * port, and it outlives the process, so a second crawler finishes the first
 * one's work.
 */
export class BullmqQueue<T> implements WorkQueue<T> {
  readonly #connection: Redis;
  readonly #queue: Queue<Job<T, void, typeof JOB_NAME>>;
  readonly #worker: Worker<T>;
  /** The stalled check, started by the first `receive`. */
  #stalledCheck: Promise<void> | null = null;

  constructor(options: BullmqQueueOptions) {
    // BullMQ takes an instance, not a URL, so this adapter opens and closes
    // it. BullMQ asks for the retry limit to be off on a blocking connection.
    const connection = new Redis(options.url, { maxRetriesPerRequest: null });
    this.#connection = connection;

    this.#queue = new Queue<Job<T, void, typeof JOB_NAME>>(options.name, {
      connection,
      defaultJobOptions: {
        // The failure budget. BullMQ retries while `attemptsMade + 1` is
        // below this, so the message gets exactly this many deliveries.
        attempts: options.maxReceives,
        // A `defer` names its own delay, and the strategy below reads it.
        backoff: { type: 'deferral' },
        // A finished job is gone. A failed job is the dead list, so it stays.
        removeOnComplete: true,
        removeOnFail: false,
      },
    });

    this.#worker = new Worker<T>(options.name, undefined, {
      connection,
      // The lease. BullMQ calls it the lock, and it holds for this long.
      lockDuration: options.leaseMs,
      stalledInterval: options.stalledIntervalMs,
      // The stall budget. BullMQ fails the job when the counter passes this,
      // so the bound is one below the deliveries the port allows.
      maxStalledCount: Math.max(0, options.maxReceives - 1),
      // Nothing processes jobs here. `receive` takes them by hand.
      autorun: false,
      settings: {
        backoffStrategy: (_attemptsMade, _type, error) => deferralDelayOf(error),
      },
    });
  }

  async send(body: T, delayMs = 0): Promise<void> {
    await this.#queue.add(JOB_NAME, body, { delay: delayMs });
  }

  async receive(): Promise<Lease<T> | null> {
    await this.#startStalledCheck();

    for (;;) {
      const token = randomUUID();
      // `block: false`, because the port promises an answer now. BullMQ waits
      // five seconds on an empty queue by default, which the crawl loop reads
      // as work in progress and pays at the end of every run.
      const job = await this.#worker.getNextJob(token, { block: false });
      if (job === undefined) return null;

      // BullMQ hands a job that stalled too often back one last time to say
      // it has stopped. A worker with a processor reads this by itself, and
      // this adapter takes jobs by hand, so it reads it here.
      if (job.deferredFailure) {
        await job.moveToFailed(new UnrecoverableError(job.deferredFailure), token, false);
        continue;
      }

      return {
        body: job.data,
        receipt: `${job.id}:${token}`,
        receiveCount: job.attemptsMade + job.stalledCounter + 1,
      };
    }
  }

  async ack(receipt: string): Promise<void> {
    await this.#moveJobOrIgnoreStale(receipt, (job, token) =>
      job.moveToCompleted(null, token, false),
    );
  }

  async defer(receipt: string, delayMs: number, options: DeferOptions = {}): Promise<void> {
    // A delivery the worker never tried goes straight to the delayed set.
    // BullMQ moves no counter on that path, so the message is no closer to the
    // dead list than before the worker took it. So a crawl delay can hold a
    // page as long as the host asks.
    if (options.countsAsTry === false) {
      await this.#moveJobOrIgnoreStale(receipt, (job, token) =>
        job.moveToDelayed(Date.now() + delayMs, token),
      );
      return;
    }

    // A try that failed goes through the failure path, so `attemptsMade` grows
    // and the budget shrinks. BullMQ then chooses one of two things. It sends
    // the message again after the delay, or it moves the job to the failed set
    // when the budget is spent.
    await this.#moveJobOrIgnoreStale(receipt, (job, token) =>
      job.moveToFailed(new DeferralError(delayMs), token, false),
    );
  }

  async unfinishedCount(): Promise<number> {
    const counts = await this.#queue.getJobCounts('wait', 'active', 'delayed');
    return totalOf(counts);
  }

  async stats(): Promise<QueueStats> {
    const counts = await this.#queue.getJobCounts('wait', 'active', 'delayed', 'failed');

    return {
      visible: counts.wait ?? 0,
      leased: counts.active ?? 0,
      delayed: counts.delayed ?? 0,
      dead: counts.failed ?? 0,
    };
  }

  async deadLetters(): Promise<readonly T[]> {
    const jobs = await this.#queue.getFailed();
    return jobs.map((job) => job.data);
  }

  async close(): Promise<void> {
    await this.#worker.close();
    await this.#queue.close();
    // BullMQ does not close a client it did not open, so this does.
    await this.#connection.quit();
  }

  /**
   * The check is a timer inside a live worker, and it is the only thing that
   * gives back the job of a worker that died, because a dead process runs no
   * code. It starts with the first `receive`, so no caller can forget it.
   */
  #startStalledCheck(): Promise<void> {
    this.#stalledCheck ??= this.#worker.startStalledCheckTimer();
    return this.#stalledCheck;
  }

  /**
   * The token in the receipt is the lock BullMQ holds. A receipt whose lease
   * expired names a lock that is gone, or one another worker took, and BullMQ
   * refuses the move. That refusal is the rule: a late ack must not delete the
   * work the second worker does.
   */
  async #moveJobOrIgnoreStale(
    receipt: string,
    move: (job: Job<T>, token: string) => Promise<unknown>,
  ) {
    const separatorAt = receipt.indexOf(':');
    const id = receipt.slice(0, separatorAt);
    const token = receipt.slice(separatorAt + 1);

    // The job comes from the worker, not from the queue. A `defer` that tried
    // asks BullMQ for the wait before the next delivery. Only the worker
    // carries the strategy that answers. See `DeferralError`.
    const job = await Job.fromId<T, void, typeof JOB_NAME>(this.#worker, id);
    if (job === undefined) return;

    try {
      await move(job, token);
    } catch (error) {
      if (!isStaleReceipt(error)) throw error;
    }
  }
}

/**
 * BullMQ finds the wait before the next delivery by asking the job's backoff
 * strategy, and the strategy is given the error. So the delay the caller named
 * travels on the error itself.
 */
class DeferralError extends Error {
  readonly delayMs: number;

  constructor(delayMs: number) {
    super('the worker gave the message back');
    this.name = 'DeferralError';
    this.delayMs = delayMs;
  }
}

const deferralDelayOf = (error: unknown): number =>
  error instanceof DeferralError ? error.delayMs : 0;

const isStaleReceipt = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  typeof error.code === 'number' &&
  STALE_RECEIPT_CODES.has(error.code);

const totalOf = (counts: Record<string, number>): number =>
  Object.values(counts).reduce((total, count) => total + count, 0);
