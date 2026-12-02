import type { Clock } from '../queue/clock.ts';
import type { WorkQueue } from '../queue/work-queue.ts';
import type { Outcome } from '../url/admission.ts';
import type { FetchWorker } from './fetch-worker.ts';
import type { Frontier } from './frontier.ts';
import type { ParseWorker } from './parse-worker.ts';
import type { CrawlUnit, ParseUnit } from './units.ts';

/** Does one unit of work, and says whether it found one. */
export interface Worker {
  runOnce(signal?: AbortSignal): Promise<boolean>;
}

export interface CrawlOptions {
  /** The crawl begins here, at depth 0. */
  readonly start: URL;
  readonly frontier: Frontier;
  readonly crawlQueue: WorkQueue<CrawlUnit>;
  readonly parseQueue: WorkQueue<ParseUnit>;
  readonly fetchWorker: FetchWorker;
  readonly parseWorker: ParseWorker;
  readonly fetchers: number;
  readonly parsers: number;
  readonly clock: Clock;
  /** How long a loop waits when it finds no work and the crawl is not over. */
  readonly idleMs?: number;
  /**
   * An abort stops each loop between units, not inside one, so the crawl comes
   * back with every message either finished or back in the queue.
   */
  readonly signal?: AbortSignal;
}

export interface CrawlResponse {
  /** `Duplicate` means the store already knew the start URL. */
  readonly startOutcome: Outcome;
  readonly totalResumedUrls: number;
  /**
   * How many messages the two queues already held, before this crawl sent any.
   *
   * A queue that outlives a crawler hands its messages to the next one.
   * `requeueLostUrls` then finds work pending and puts nothing back, so
   * `totalResumedUrls` is 0 and says nothing about it. This is the number that
   * tells `main.ts` whether a `--db` holds a finished crawl or an interrupted
   * one.
   */
  readonly totalWaitingMessages: number;
}

const DEFAULT_IDLE_MS = 25;

/**
 * Runs the whole crawl and comes back when it is over.
 *
 * **The crawl is over when both queues report `unfinishedCount() === 0`.** 
 */
export async function crawl(options: CrawlOptions): Promise<CrawlResponse> {
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;

  // Read first, because everything below adds to the queues.
  const waitingMessages =
    (await options.crawlQueue.unfinishedCount()) + (await options.parseQueue.unfinishedCount());

  // The lost URLs go back before the start URL. A store that already holds the
  // start URL refuses it below, so a resume that ran second would find an
  // empty queue and put nothing back.
  const resumedUrls = await options.frontier.requeueLostUrls();

  // The start URL goes through the same door as every other URL.
  const startOutcome = await options.frontier.admit(options.start, 0);

  const bothQueuesEmpty = async (): Promise<boolean> =>
    (await options.crawlQueue.unfinishedCount()) === 0 &&
    (await options.parseQueue.unfinishedCount()) === 0;

  const loops = [
    ...sameWorkerPerLoop(options.fetchers, options.fetchWorker),
    ...sameWorkerPerLoop(options.parsers, options.parseWorker),
  ];

  await Promise.all(
    loops.map((worker) =>
      loopUntilDrained(worker, bothQueuesEmpty, options.clock, idleMs, options.signal),
    ),
  );

  return { startOutcome, totalResumedUrls: resumedUrls, totalWaitingMessages: waitingMessages };
}

/** A worker holds no state of its own, so every loop can share one. */
function sameWorkerPerLoop(size: number, worker: Worker): Worker[] {
  return Array.from({ length: size }, () => worker);
}

/**
 * The loop sleeps only when it has no work and the crawl is not over. Without
 * that sleep it spins, because the memory queue has no timer to wait on and a
 * delayed message becomes visible only when the clock passes it.
 */
async function loopUntilDrained(
  worker: Worker,
  bothQueuesEmpty: () => Promise<boolean>,
  clock: Clock,
  idleMs: number,
  signal?: AbortSignal,
): Promise<void> {
  for (;;) {
    if (signal?.aborted === true) return;
    if (await worker.runOnce(signal)) continue;
    if (await bothQueuesEmpty()) return;
    await clock.sleep(idleMs);
  }
}
