import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  Format,
  OptionsKind,
  QueueKind,
  RateLimiterKind,
  readOptions,
  StoreKind,
} from '../../src/cli/options.ts';
import type { CliOptions } from '../../src/cli/options.ts';

const HOME = 'https://a.com/';

/** The options, or a failed assertion when the command line was refused. */
function cliOptions(...argv: string[]): CliOptions {
  const result = readOptions(argv);
  assert.equal(result.kind, OptionsKind.Crawl);
  return result.options;
}

/** What kind of answer the command line got. */
function kindOf(...argv: string[]): OptionsKind {
  return readOptions(argv).kind;
}

describe('readOptions', () => {
  test('a url on its own is a crawl with the defaults', () => {
    assert.deepEqual(cliOptions(HOME), {
      start: new URL(HOME),
      concurrency: 8,
      maxDepth: null,
      format: Format.Text,
      summary: true,
      crawlDelayMs: 0,
      ignoreRobots: false,
      queue: QueueKind.Memory,
      rateLimiter: RateLimiterKind.Memory,
      store: { kind: StoreKind.Memory },
    });
  });

  test('a store on a file is read as its kind and its file', () => {
    assert.deepEqual(cliOptions(HOME, '--store', 'sqlite', '--db', 'crawl.db').store, {
      kind: StoreKind.Sqlite,
      file: 'crawl.db',
    });
  });

  test('a store the crawler has not is refused', () => {
    assert.equal(kindOf(HOME, '--store', 'dynamo', '--db', 'crawl.db'), OptionsKind.Wrong);
  });

  test('a store on a file with no file is refused', () => {
    // The crawl runs in memory and says nothing. A person who types this
    // asked for a crawl that outlives the process.
    assert.equal(kindOf(HOME, '--store', 'sqlite'), OptionsKind.Wrong);
  });

  test('a file with no store to keep it is refused', () => {
    assert.equal(kindOf(HOME, '--db', 'crawl.db'), OptionsKind.Wrong);
  });

  test('an empty file name is refused', () => {
    assert.equal(kindOf(HOME, '--store', 'sqlite', '--db', ''), OptionsKind.Wrong);
  });

  test('a queue is read by its name', () => {
    assert.equal(cliOptions(HOME, '--queue', 'redis').queue, QueueKind.Redis);
  });

  test('a queue the crawler has not is refused', () => {
    assert.equal(readOptions([HOME, '--queue', 'sqs']).kind, OptionsKind.Wrong);
  });

  test('a rate limiter is read by its name', () => {
    assert.equal(cliOptions(HOME, '--rate-limiter', 'redis').rateLimiter, RateLimiterKind.Redis);
  });

  test('a rate limiter the crawler has not is refused', () => {
    assert.equal(kindOf(HOME, '--rate-limiter', 'memcached'), OptionsKind.Wrong);
  });

  test('the rate limiter is chosen apart from the queue', () => {
    // Two ports, two flags. A crawler that shares the queue and not the
    // politeness is how the demonstration shows what sharing it is worth.
    const options = cliOptions(HOME, '--queue', 'redis');

    assert.equal(options.rateLimiter, RateLimiterKind.Memory);
  });

  test('a crawl delay is read in milliseconds', () => {
    assert.equal(cliOptions(HOME, '--crawl-delay', '500').crawlDelayMs, 500);
  });

  test('a crawl delay of zero is allowed', () => {
    assert.equal(cliOptions(HOME, '--crawl-delay', '0').crawlDelayMs, 0);
  });

  test('a crawl delay that is not a whole number is refused', () => {
    assert.equal(kindOf(HOME, '--crawl-delay', 'slow'), OptionsKind.Wrong);
  });

  test('a negative crawl delay is refused', () => {
    assert.equal(kindOf(HOME, '--crawl-delay', '-1'), OptionsKind.Wrong);
  });

  test('robots can be turned off', () => {
    assert.equal(cliOptions(HOME, '--ignore-robots').ignoreRobots, true);
  });

  test('no url at all is refused', () => {
    assert.equal(kindOf(), OptionsKind.Wrong);
  });

  test('a url the parser refuses is refused', () => {
    assert.equal(kindOf('http://['), OptionsKind.Wrong);
  });

  test('a scheme a crawler cannot fetch is refused', () => {
    // The crawler speaks http. A file path and a mailto are not pages.
    assert.equal(kindOf('file:///etc/passwd'), OptionsKind.Wrong);
    assert.equal(kindOf('mailto:help@a.com'), OptionsKind.Wrong);
  });

  test('concurrency is read', () => {
    assert.equal(cliOptions(HOME, '--concurrency', '3').concurrency, 3);
  });

  test('a concurrency below one is refused, because no worker would run', () => {
    assert.equal(kindOf(HOME, '--concurrency', '0'), OptionsKind.Wrong);
  });

  test('a concurrency that is not a whole number is refused', () => {
    assert.equal(kindOf(HOME, '--concurrency', '2.5'), OptionsKind.Wrong);
    assert.equal(kindOf(HOME, '--concurrency', 'lots'), OptionsKind.Wrong);
  });

  test('a depth cap is read, and zero means the start page only', () => {
    assert.equal(cliOptions(HOME, '--max-depth', '2').maxDepth, 2);
    assert.equal(cliOptions(HOME, '--max-depth', '0').maxDepth, 0);
  });

  test('a depth cap that cannot be read is refused', () => {
    // No cap reads as null, and a cap that makes no sense reads as null too.
    // The two must stay apart, or `--max-depth deep` crawls the whole site.
    assert.equal(kindOf(HOME, '--max-depth', 'deep'), OptionsKind.Wrong);
    assert.equal(kindOf(HOME, '--max-depth', '-1'), OptionsKind.Wrong);
  });

  test('the format is read, and an unknown format is refused', () => {
    assert.equal(cliOptions(HOME, '--format', 'ndjson').format, Format.Ndjson);
    assert.equal(cliOptions(HOME, '--format', 'text').format, Format.Text);
    assert.equal(kindOf(HOME, '--format', 'xml'), OptionsKind.Wrong);
  });

  test('the summary is on, and --no-summary turns it off', () => {
    assert.equal(cliOptions(HOME).summary, true);
    assert.equal(cliOptions(HOME, '--no-summary').summary, false);
  });

  test('--help asks for the usage, and needs no url', () => {
    assert.equal(kindOf('--help'), OptionsKind.Help);
    assert.equal(kindOf(HOME, '--help'), OptionsKind.Help);
  });

  test('an option the crawler has not is refused', () => {
    assert.equal(kindOf(HOME, '--store', 'sqlite'), OptionsKind.Wrong);
  });

  test('the options may come before the url', () => {
    assert.equal(cliOptions('--concurrency', '2', HOME).start.href, HOME);
  });
});
