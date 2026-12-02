/**
 * Reads what several crawler processes left behind, and says whether the rules
 * held.
 *
 * The counts are not the point. The point is that these rules cannot be kept
 * by the run to completion of one event loop, because there were several event
 * loops. Only the SQLite file and Redis were shared, so only they can have
 * kept them.
 *
 * Run by `scripts/many-crawlers.sh`. See README.md.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteUrlStore } from '../src/store/sqlite-url-store.ts';

const [workDir, dbFile, minGap, stoppedByHand] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
];

/** True when a person pressed Ctrl-C, so the crawl was cut short on purpose. */
const stopped = stoppedByHand === 'yes';

/** The gap the site should see between two requests, in milliseconds. */
const minGapMs = Number(minGap);

/**
 * How much of that gap the site must really see.
 *
 * The limiter gives the turn, and the request follows a moment later. That
 * moment differs between two requests, so the gap in the log is a little
 * shorter than the gap the crawlers kept. A limiter in each process would
 * divide the gap by the crawler count, and this catches that with room to
 * spare.
 */
const GAP_TOLERANCE = 0.75;

interface PageLine {
  readonly type: string;
  readonly url: string;
}

/** One entry for each crawler, in the order the script started them. */
function reportsByCrawler(dir: string): Map<string, PageLine[]> {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ndjson'))
    .toSorted()
    .reduce((reports, name) => {
      const lines = readFileSync(join(dir, name), 'utf8')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as PageLine);
      return reports.set(name, lines);
    }, new Map<string, PageLine[]>());
}

/** How often each path was asked for, from the demo site's own log. */
function fetchesByPath(logFile: string): Map<string, number> {
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .reduce((counts, line) => {
      const path = line.trim().split(/\s+/).at(-1) ?? '';
      return counts.set(path, (counts.get(path) ?? 0) + 1);
    }, new Map<string, number>());
}

/**
 * When each page was asked for, from the demo site's own log.
 *
 * `robots.txt` is left out. It is not a page, and the crawl delay it publishes
 * does not cover the request that reads it.
 */
function pageRequestTimes(logFile: string): number[] {
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .reduce((times: number[], line) => {
      const fields = line.trim().split(/\s+/);
      if (fields.at(-1) === '/robots.txt') return times;

      times.push(Number.parseInt(fields.at(0) ?? '', 10));
      return times;
    }, []);
}

/** The shortest time between two of them, or null when there was one. */
function smallestGapMs(times: readonly number[]): number | null {
  const found = times.reduce<{ previous: number | null; gaps: number[] }>(
    ({ previous, gaps }, at) => {
      if (previous !== null) gaps.push(at - previous);
      return { previous: at, gaps };
    },
    { previous: null, gaps: [] },
  );

  return found.gaps.length === 0 ? null : Math.min(...found.gaps);
}

const reports = reportsByCrawler(workDir);
const pages = [...reports.values()].flat().filter((line) => line.type === 'page');

const pagesByUrl = pages.reduce(
  (counts, page) => counts.set(page.url, (counts.get(page.url) ?? 0) + 1),
  new Map<string, number>(),
);
const reportedTwice = [...pagesByUrl].filter(([, count]) => count > 1);

const store = new SqliteUrlStore({ file: dbFile });
const rows = await store.allRows();
await store.close();

const byStatus = rows.reduce(
  (tally, row) => tally.set(row.status, (tally.get(row.status) ?? 0) + 1),
  new Map<string, number>(),
);

// Only the demo site writes a request log. A crawl of somebody else's site
// has none, so this part of the report is left out.
const serverLog = join(workDir, 'server.log');
const hasServerLog = existsSync(serverLog);
const fetchedTwice = hasServerLog
  ? [...fetchesByPath(serverLog)].filter(([path, count]) => count > 1 && path !== '/robots.txt')
  : null;
const closestMs = hasServerLog ? smallestGapMs(pageRequestTimes(serverLog)) : null;

console.log('-- the work split');
let idled = false;
for (const [name, lines] of reports) {
  const own = lines.filter((line) => line.type === 'page').length;
  idled ||= own === 0;
  console.log(`   ${name}: ${own} pages reported`);
}

// A small site empties fast, so a crawler can arrive after the work is gone.
if (idled) console.log('   (a crawler that finds both queues empty leaves. A zero is not a fault.)');

console.log();
console.log('-- what the shared file holds');
console.log(`   ${rows.length} urls: ${[...byStatus].map(([s, n]) => `${n} ${s}`).join(', ')}`);

console.log();
console.log('-- the rules');

const pending = byStatus.get('pending') ?? 0;

const checks: [boolean, string][] = [
  [
    reportedTwice.length === 0,
    `every page is reported once (${pages.length} pages, ${pagesByUrl.size} urls)`,
  ],
  [rows.length > 0, 'the crawl reached the site'],
];

// A crawl that was stopped is meant to leave urls pending, so this rule is
// only a rule when the crawlers ran to the end. The count still prints below,
// because it is what the crawl has left to do.
if (!stopped) checks.splice(1, 0, [pending === 0, 'no url is left pending']);

// The rule only a shared rate limiter can keep. Each process keeps its own
// gap without one, so N of them divide the gap the site asked for by N.
if (closestMs !== null && minGapMs > 0) {
  checks.push([
    closestMs >= minGapMs * GAP_TOLERANCE,
    `the site saw ${minGapMs}ms between requests (${closestMs}ms at the closest)`,
  ]);
}

for (const [held, what] of checks) console.log(`   ${held ? 'ok  ' : 'FAIL'}  ${what}`);

if (stopped) {
  console.log(`   --    you stopped the crawl, so ${pending} urls are still pending`);
}

for (const [url, count] of reportedTwice) console.log(`         ${url} reported ${count} times`);

// A refetch is not a broken rule. The queue lends a message, so an expired
// lease sends one page to a second worker, and that worker fetches it again.
// It is worth seeing, because it is what the report rule has to survive.
if (fetchedTwice !== null) {
  console.log();
  if (fetchedTwice.length === 0) {
    console.log('-- no page was fetched twice');
  } else {
    console.log('-- pages fetched more than once, which the queue allows:');
    for (const [path, count] of fetchedTwice) console.log(`   ${path} ${count} times`);
  }
}

// A crawl on one `--db` file continues where it was stopped, so the work above
// is not lost. The demonstration's own file is in a temp directory.
if (stopped) {
  console.log();
  console.log(`-- the crawl can go on. It keeps its urls in ${dbFile},`);
  console.log('   so the same command with --db on that file takes it from here.');
}

console.log();
console.log(`-- ${reports.size} processes shared the store, the queue and the crawl delay,`);
console.log('   and nothing else. They held one gap per host between them, and not');
console.log('   one gap each, because the rate limiter also lives in Redis.');

process.exitCode = checks.every(([held]) => held) ? 0 : 1;
