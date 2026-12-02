import { parseArgs } from 'node:util';

export const USAGE = `usage: npm start -- <url> [options]

  <url>            where to start. The crawl stays on this host.
  --concurrency N  how many pages to fetch and to read at once. Default 8.
  --max-depth N    how many links from the start to go. No limit by default.
  --format text    a report for a person. This is the default.
  --format ndjson  one JSON object on each line, for a program to read.
  --crawl-delay MS the least time between two requests to one host. Default 0.
                   The host's own Crawl-delay wins when it is longer.
  --queue memory   keep the work in this process. This is the default.
  --queue redis    keep the work in Redis, so a second crawler can finish it.
                   REDIS_URL says where Redis is.
  --rate-limiter memory
                   keep the crawl delay in this process. This is the default.
  --rate-limiter redis
                   keep it in Redis, so all the crawlers of one crawl hold one
                   gap per host between them. REDIS_URL says where Redis is.
  --store memory   keep the URLs and the page bodies in this process. Default.
  --store sqlite   keep them on disk. A second run against the same --db
                   continues the crawl instead of starting it again.
  --db <file>      the SQLite file. The bodies go beside it. It goes with
                   --store sqlite, and neither one is read without the other.
  --ignore-robots  fetch every URL, whatever robots.txt says.
  --no-summary     leave out the counts at the end.
  --help           this text.

The report goes to standard output and the counts go to standard error, so
\`--format ndjson | jq\` reads clean JSON and still shows the counts.`;

export const Format = {
  Text: 'text',
  Ndjson: 'ndjson',
} as const;

export type Format = (typeof Format)[keyof typeof Format];

export const QueueKind = {
  Memory: 'memory',
  /** The work lives in Redis, so a second crawler finishes the first one's. */
  Redis: 'redis',
} as const;

export type QueueKind = (typeof QueueKind)[keyof typeof QueueKind];

export const RateLimiterKind = {
  Memory: 'memory',
  /** The gaps live in Redis, so several crawlers are polite as a group. */
  Redis: 'redis',
} as const;

export type RateLimiterKind = (typeof RateLimiterKind)[keyof typeof RateLimiterKind];

export const StoreKind = {
  Memory: 'memory',
  /** The crawl lives on disk, so a second crawler reads what the first read. */
  Sqlite: 'sqlite',
} as const;

export type StoreKind = (typeof StoreKind)[keyof typeof StoreKind];

/**
 * The file belongs to one kind and not the other, so it lives inside that
 * shape and not beside it. A caller that reads the file cannot then forget to
 * test the kind first.
 */
export type StoreChoice =
  | { readonly kind: typeof StoreKind.Memory }
  | { readonly kind: typeof StoreKind.Sqlite; readonly file: string };

/**
 * The words a person typed. This is not `CrawlOptions`, which is every port
 * already joined.
 */
export interface CliOptions {
  readonly start: URL;
  readonly concurrency: number;
  /** Null for no limit. */
  readonly maxDepth: number | null;
  readonly format: Format;
  readonly summary: boolean;
  /** A floor. The host's own `Crawl-delay` wins when it is longer. */
  readonly crawlDelayMs: number;
  readonly ignoreRobots: boolean;
  readonly queue: QueueKind;
  readonly rateLimiter: RateLimiterKind;
  readonly store: StoreChoice;
}

export const OptionsKind = {
  Crawl: 'crawl',
  Help: 'help',
  /** The command line does not make sense. */
  Wrong: 'wrong',
} as const;

export type OptionsKind = (typeof OptionsKind)[keyof typeof OptionsKind];

export type OptionsResult =
  | { readonly kind: typeof OptionsKind.Crawl; readonly options: CliOptions }
  | { readonly kind: typeof OptionsKind.Help }
  | { readonly kind: typeof OptionsKind.Wrong };

/**
 * Three shapes instead of a throw, because two of the three are ordinary.
 * `--help` is not a failure, a typo is, and the two need different exit codes.
 */
export function readOptions(argv: readonly string[]): OptionsResult {
  const parsed = parseArgvOrNull(argv);
  if (parsed === null) return { kind: OptionsKind.Wrong };

  const { values, positionals } = parsed;
  if (values.help === true) return { kind: OptionsKind.Help };

  const start = readStartUrl(positionals[0]);
  const concurrency =
    values.concurrency === undefined ? 8 : wholeNumberAtLeast(values.concurrency, 1);
  const maxDepth =
    values['max-depth'] === undefined ? null : wholeNumberAtLeast(values['max-depth'], 0);
  const format = readFormat(values.format);
  const crawlDelayMs =
    values['crawl-delay'] === undefined ? 0 : wholeNumberAtLeast(values['crawl-delay'], 0);
  const queue = readQueue(values.queue);
  const rateLimiter = readRateLimiter(values['rate-limiter']);
  const store = readStore(values.store, values.db);

  if (start === null || concurrency === null || format === null) return { kind: OptionsKind.Wrong };
  if (crawlDelayMs === null || queue === null || rateLimiter === null || store === null) {
    return { kind: OptionsKind.Wrong };
  }
  // A cap the reader asked for, and that will not parse, is an error. A cap
  // nobody asked for is not an error, and both read as null.
  if (values['max-depth'] !== undefined && maxDepth === null) return { kind: OptionsKind.Wrong };

  return {
    kind: OptionsKind.Crawl,
    options: {
      start,
      concurrency,
      maxDepth,
      format,
      summary: values['no-summary'] !== true,
      crawlDelayMs,
      ignoreRobots: values['ignore-robots'] === true,
      queue,
      rateLimiter,
      store,
    },
  };
}

function parseArgvOrNull(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      options: {
        concurrency: { type: 'string' },
        'max-depth': { type: 'string' },
        format: { type: 'string' },
        'crawl-delay': { type: 'string' },
        queue: { type: 'string' },
        'rate-limiter': { type: 'string' },
        store: { type: 'string' },
        db: { type: 'string' },
        'ignore-robots': { type: 'boolean' },
        // `parseArgs` gives `--no-x` no meaning of its own. So the flag keeps
        // the name a person types, and the value reads the other way round.
        'no-summary': { type: 'boolean' },
        help: { type: 'boolean' },
      },
      allowPositionals: true,
    });
  } catch {
    return null;
  }
}

/** Null when it is missing, or a crawler cannot fetch it. */
function readStartUrl(text: string | undefined): URL | null {
  if (text === undefined) return null;

  const url = URL.parse(text);
  if (url === null) return null;
  return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
}

function readFormat(text: string | undefined): Format | null {
  if (text === undefined) return Format.Text;
  return text === Format.Text || text === Format.Ndjson ? text : null;
}

function readQueue(text: string | undefined): QueueKind | null {
  if (text === undefined) return QueueKind.Memory;
  return text === QueueKind.Memory || text === QueueKind.Redis ? text : null;
}

function readRateLimiter(text: string | undefined): RateLimiterKind | null {
  if (text === undefined) return RateLimiterKind.Memory;
  return text === RateLimiterKind.Memory || text === RateLimiterKind.Redis ? text : null;
}

/**
 * Null when the two words do not agree. `--store sqlite` with no file would
 * run in memory and say nothing, and `--db` with no kind names a file nothing
 * writes. Either way a person asked for a crawl on disk and does not get one.
 */
function readStore(kind: string | undefined, file: string | undefined): StoreChoice | null {
  if (kind !== undefined && kind !== StoreKind.Memory && kind !== StoreKind.Sqlite) return null;

  if (kind === StoreKind.Sqlite) {
    return file === undefined || file === '' ? null : { kind: StoreKind.Sqlite, file };
  }
  return file === undefined ? { kind: StoreKind.Memory } : null;
}

function wholeNumberAtLeast(text: string, least: number): number | null {
  const value = Number(text);
  return Number.isInteger(value) && value >= least ? value : null;
}
