import {
  Format,
  OptionsKind,
  QueueKind,
  RateLimiterKind,
  readOptions,
  StoreKind,
  USAGE,
} from './cli/options.ts';
import type { StoreChoice } from './cli/options.ts';
import { setGlobalDispatcher } from 'undici';
import { cachingDispatcher } from './fetch/caching-dispatcher.ts';
import { systemDnsLookup } from './fetch/dns-cache.ts';
import { HttpFetcher } from './fetch/http-fetcher.ts';
import { InMemoryDnsCache } from './fetch/in-memory-dns-cache.ts';
import { crawl } from './pipeline/crawl.ts';
import type { CrawlResponse } from './pipeline/crawl.ts';
import { reportDeadLetters } from './pipeline/dead-letters.ts';
import { FetchWorker } from './pipeline/fetch-worker.ts';
import { Frontier } from './pipeline/frontier.ts';
import { ParseWorker } from './pipeline/parse-worker.ts';
import { HttpRobotsPolicy } from './politeness/http-robots-policy.ts';
import { InMemoryRateLimiter } from './politeness/in-memory-rate-limiter.ts';
import type { RateLimiter } from './politeness/rate-limiter.ts';
import { RedisRateLimiter } from './politeness/redis-rate-limiter.ts';
import { allowAllRobots, withMinimumCrawlDelay } from './politeness/robots-policy.ts';
import { httpTextSource } from './politeness/text-source.ts';
import type { CrawlUnit, ParseUnit } from './pipeline/units.ts';
import { BullmqQueue } from './queue/bullmq-queue.ts';
import type { Clock } from './queue/clock.ts';
import { systemClock } from './queue/clock.ts';
import { InMemoryQueue } from './queue/in-memory-queue.ts';
import type { WorkQueue } from './queue/work-queue.ts';
import { FanoutReporter } from './report/fanout-reporter.ts';
import { NdjsonReporter } from './report/ndjson-reporter.ts';
import type { Reporter } from './report/reporter.ts';
import { SummaryReporter } from './report/summary-reporter.ts';
import { TextReporter } from './report/text-reporter.ts';
import { FileHtmlBodyStore } from './store/file-html-body-store.ts';
import type { HtmlBodyStore } from './store/html-body-store.ts';
import { InMemoryHtmlBodyStore } from './store/in-memory-html-body-store.ts';
import { InMemoryUrlStore } from './store/in-memory-url-store.ts';
import { SqliteUrlStore } from './store/sqlite-url-store.ts';
import type { UrlStore } from './store/url-store.ts';
import { admitAll, depthCap, Outcome } from './url/admission.ts';
import { hostScope } from './url/scope.ts';

const MAX_RECEIVES = 4;

const LEASE_MS = 60_000;

/**
 * The memory queue needs no number: it reads the clock when a worker asks for
 * work, so an expired lease is gone the moment anybody looks. Redis has nobody
 * to look, so a live crawler looks on a timer.
 */
const STALLED_INTERVAL_MS = 5_000;

/**
 * One word names the whole crawl, so nobody points a second crawler at the
 * URLs of one crawl and the bodies of another.
 */
const BODIES_SUFFIX = '.bodies';

const REDIS_URL = 'redis://127.0.0.1:6379';

const RATE_LIMITER_NAME = 'crawl';

/**
 * Sixty seconds, the shortest time to live the target's own records carry:
 * the test site is an alias for a CloudFront name whose addresses carry
 * `TTL 60`.
 *
 * The cache cannot read the real number. `dns.lookup` calls `getaddrinfo`,
 * which gives an address and nothing else. `dns.resolve4` reports the TTL but
 * talks to the nameserver directly, so it ignores `/etc/hosts` and `localhost`
 * stops resolving. The demo server runs on `localhost`.
 */
const DNS_TTL_MS = 60_000;

/**
 * 128 plus the signal number is the shell convention, and it is what the shell
 * already reported when nothing handled the signal. So the handler below
 * changes what the crawler does and not what a script reads.
 *
 * Zero says the run finished. A page the crawler stopped on still does not
 * make the crawler fail; only a signal does.
 */
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

type StopSignal = keyof typeof EXIT_CODES;

/** What a signal handler reads, and what it writes back. */
interface RunState {
  /** False once `crawl` has returned. Nothing is in flight after that. */
  crawling: boolean;
  /** Only a signal that stopped the crawl sets this, and it sets the exit code. */
  stoppedBy: StopSignal | null;
}

/**
 * The composition root. Every port meets its adapter here and nowhere else, so
 * the pipeline runs against a fake site in a test and the real site here, and
 * no code between them knows which.
 */
async function main(argv: readonly string[]): Promise<number> {
  const result = readOptions(argv);
  if (result.kind === OptionsKind.Wrong) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }
  if (result.kind === OptionsKind.Help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const options = result.options;

  // The handlers go on before anything is built, because everything below
  // opens a file or a socket and a signal during that would kill the process
  // outright. An abort this early reaches `crawl` already set, so the loops do
  // nothing and the close still runs.
  const stopController = new AbortController();
  const runState = { crawling: true, stoppedBy: null as StopSignal | null };
  stopOnSignal(stopController, runState);

  const clock = systemClock;
  const { urlStore, htmlBodyStore } = makeStores(options.store);
  // The policy reads `robots.txt` through its own port and not the fetcher, so
  // a crawl cannot chase its own rules.
  const robotsPolicy = withMinimumCrawlDelay(
    options.ignoreRobots ? allowAllRobots : new HttpRobotsPolicy({ textSource: httpTextSource() }),
    options.crawlDelayMs,
  );
  const rateLimiter = makeRateLimiter(options.rateLimiter, clock);

  // `fetch` resolves a name through the pool it is given, so this is the one
  // way to put the cache in its path. See `cachingDispatcher`.
  const dnsCache = new InMemoryDnsCache({ lookup: systemDnsLookup, clock, ttlMs: DNS_TTL_MS });
  const dispatcher = cachingDispatcher(dnsCache);
  setGlobalDispatcher(dispatcher);

  const fetcher = new HttpFetcher();
  const crawlQueue = makeQueue<CrawlUnit>(options.queue, 'crawl', clock);
  const parseQueue = makeQueue<ParseUnit>(options.queue, 'parse', clock);

  const formatReporter: Reporter =
    options.format === Format.Ndjson ? new NdjsonReporter() : new TextReporter();
  const reporter = options.summary
    ? new FanoutReporter([
        formatReporter,
        new SummaryReporter({ urlStore, clock }),
      ])
    : formatReporter;

  const frontier = new Frontier({
    scope: hostScope(options.start),
    policy: options.maxDepth === null ? admitAll : depthCap(options.maxDepth),
    urlStore,
    queue: crawlQueue,
  });

  const fetchWorker = new FetchWorker({
    queue: crawlQueue,
    fetcher,
    htmlBodyStore,
    urlStore,
    parseQueue,
    frontier,
    reporter, 
    robotsPolicy,
    rateLimiter,
  });
  const parseWorker = new ParseWorker({
    queue: parseQueue,
    htmlBodyStore,
    urlStore,
    frontier,
    reporter,
  });

  try {
    const crawlResponse = await crawl({
      start: options.start,
      frontier,
      crawlQueue,
      parseQueue,
      fetchWorker,
      parseWorker,
      fetchers: options.concurrency,
      parsers: options.concurrency,
      clock,
      signal: stopController.signal,
    });

    // No page is in flight now. Everything below writes the report and closes
    // the stores, which a signal must not describe as finishing pages.
    runState.crawling = false;

    const urls = await urlStore.countUrls();
    await explainCrawlStart(crawlResponse, options.start, options.store, urls);

    // Every loop has returned, so nothing joins the dead list while this reads
    // it. It runs before `close`, so the summary counts it.
    await reportDeadLetters({
      crawlQueue,
      parseQueue,
      urlStore,
      reporter,
      maxReceives: MAX_RECEIVES,
    });
  } finally {
    // The reporter closes first: closing it writes the summary, and the
    // summary reads the URL store.
    await reporter.close();
    await urlStore.close();
    await Promise.all([rateLimiter.close(), dnsCache.close()]);
    await dispatcher.close();
    await Promise.all([crawlQueue.close(), parseQueue.close()]);
  }

  // The exit code says whether the run finished, and the summary says what it
  // found. A signal is the one thing that stops a run before it finishes. One
  // that arrives after the crawl is over stopped nothing, and answers zero.
  return runState.stoppedBy === null ? 0 : EXIT_CODES[runState.stoppedBy];
}

/**
 * Makes the crawler stop on a signal instead of dying on one.
 *
 * The first signal aborts, every loop stops between units, and the `finally`
 * above runs, so the summary prints and the stores close. The second signal
 * ends the process now, because a reader who presses Ctrl-C twice means it.
 * The handlers stay installed through the `finally`, so this covers the close
 * as well as the crawl, and the close is what writes the summary.
 *
 * **This is also what makes `docker stop` work.** Node is PID 1 in the image,
 * and the kernel applies no default action for a signal PID 1 has no handler
 * for. So an unhandled SIGTERM is discarded and the container runs until the
 * timeout, then dies of SIGKILL. A handler is the whole fix, and the image
 * needs no init process.
 */
function stopOnSignal(stopController: AbortController, runState: RunState): void {
  for (const name of Object.keys(EXIT_CODES) as StopSignal[]) {
    process.on(name, () => {
      if (stopController.signal.aborted) process.exit(EXIT_CODES[name]);

      const doing = runState.crawling ? 'Finishing the pages in flight' : 'Writing the summary';
      process.stderr.write(`-- ${name}. ${doing}. Send it again to stop now.\n`);

      // Only a signal that stops the crawl sets the exit code.
      if (runState.crawling) runState.stoppedBy = name;
      stopController.abort(name);
    });
  }
}

/**
 * A finished `--db` file has no pending URLs and already holds its start URL,
 * so a second run against it queues nothing and ends at once. That is correct,
 * and in silence it reads exactly like a broken crawler.
 *
 * It goes to standard error, beside the counts, so a `--format ndjson` pipe
 * still reads clean JSON.
 */
async function explainCrawlStart(
  { startOutcome, totalResumedUrls, totalWaitingMessages }: CrawlResponse,
  start: URL,
  store: StoreChoice,
  urls: number,
): Promise<void> {
  if (totalResumedUrls > 0) {
    process.stderr.write(`-- resumed ${totalResumedUrls} urls a dead crawler left behind\n`);
    return;
  }

  if (startOutcome !== Outcome.Duplicate) return;

  // A duplicate start URL is not enough to call a crawl finished. A queue that
  // outlives a crawler hands its messages on, and `requeueLostUrls` then puts
  // nothing back, so both tests above pass on a crawl being continued. Without
  // this the crawler tells the reader to delete the file it is resuming.
  if (totalWaitingMessages > 0) return;

  // Only a store that outlives a crawl can hold the start URL at startup, so
  // there is always a file to name here.
  const where = store.kind === StoreKind.Sqlite ? store.file : 'the store';
  process.stderr.write(
    `-- ${where} already holds a finished crawl of ${start.href} (${urls} urls).\n` +
      `-- Delete it, or pass a different --db, to crawl again.\n`,
  );
}

/**
 * Built together because they must match. A crawl that kept its URLs on disk
 * and its bodies in this process would read a row saying crawled and find no
 * body under the reference that row carries.
 */
function makeStores(choice: StoreChoice): { urlStore: UrlStore; htmlBodyStore: HtmlBodyStore } {
  if (choice.kind === StoreKind.Memory) {
    return { urlStore: new InMemoryUrlStore(), htmlBodyStore: new InMemoryHtmlBodyStore() };
  }

  return {
    urlStore: new SqliteUrlStore({ file: choice.file }),
    htmlBodyStore: new FileHtmlBodyStore({ dir: `${choice.file}${BODIES_SUFFIX}` }),
  };
}

function makeRateLimiter(kind: RateLimiterKind, clock: Clock): RateLimiter {
  if (kind === RateLimiterKind.Memory) return new InMemoryRateLimiter(clock);

  return new RedisRateLimiter({
    url: process.env['REDIS_URL'] ?? REDIS_URL,
    name: RATE_LIMITER_NAME,
    clock,
  });
}

/**
 * The one place that names a queue adapter. The two kinds differ in what a
 * crash costs and in nothing else, because the contract suite holds them to
 * the same rules.
 */
function makeQueue<T>(kind: QueueKind, name: string, clock: Clock): WorkQueue<T> {
  if (kind === QueueKind.Memory) {
    return new InMemoryQueue<T>({ leaseMs: LEASE_MS, maxReceives: MAX_RECEIVES, clock });
  }

  return new BullmqQueue<T>({
    url: process.env['REDIS_URL'] ?? REDIS_URL,
    name,
    leaseMs: LEASE_MS,
    maxReceives: MAX_RECEIVES,
    stalledIntervalMs: STALLED_INTERVAL_MS,
  });
}

process.exitCode = await main(process.argv.slice(2));
