/**
 * A small site that holds every case the crawler must handle.
 *
 * It is not in `web-crawler/` on purpose. The test suite must stay
 * network-free and server-free, so this server is a tool for a demonstration
 * and never a dependency of a test.
 *
 * It writes one line to standard error for every request, with the time since
 * the crawl started and the time since the last request. That is how the crawl
 * delay is shown to be real.
 *
 * Run:  node demo-server.ts
 * Then: npm start -- http://localhost:8123/
 */
import { createServer } from 'node:http';

const PORT = 8123;

const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;

const pages: Record<string, string> = {
  '/': page(`
    <a href="/about">about</a>
    <a href="/jobs">jobs</a>
    <a href="/#top">the same page, through a fragment</a>
    <a href="https://example.com/away">another host</a>
    <a href="mailto:help@localhost">a mailto</a>
    <a href="http://[">an href the url parser refuses</a>
    <a href="/report.pdf">a pdf</a>
    <a href="/gone">a page that is not there</a>
    <a href="/moved">a page that moved</a>
    <a href="/deep/one">deeper</a>
    <a href="/team">the team</a>
    <a href="/team/index.html">the team again, under another url</a>
    <a href="/private/secret">a page robots.txt refuses</a>
    <a href="/private/open">a page robots.txt allows back</a>`),
  '/about': page('<a href="/">home</a><a href="/jobs">jobs</a>'),
  '/jobs': page('<a href="/about">about, which links back here</a>'),
  '/deep/one': page('<a href="two">two, written as a relative href</a>'),
  '/deep/two': page('<a href="/deep/one">back to one, which makes a cycle</a>'),
  // Behind `Disallow: /private`. A crawler that keeps robots never asks for
  // it, and this body is here so that `--ignore-robots` can prove the point.
  '/private/secret': page('<a href="/">home</a>'),
  // `Allow: /private/open` is the longer rule, so it wins over the line above
  // it. This is the pair that a crawler reading the file in order gets wrong.
  '/private/open': page('<a href="/">home</a>'),
};

/**
 * The rules this site publishes.
 *
 * `Crawl-delay` is short so a demonstration finishes, and long enough that the
 * spacing is plain in the request log. The second group is for a crawler that
 * is not this one, and it proves the group is chosen and not merged.
 */
const ROBOTS = `User-agent: *
Crawl-delay: 0.2
Disallow: /private
Allow: /private/open

User-agent: greedy-bot
Disallow: /
`;

/**
 * How long a page takes to answer, for the crash demonstration.
 *
 * A page on localhost answers in about a millisecond, so a `kill -9` almost
 * never catches a crawler in a fetch, and the queue has nothing leased to
 * recover. `SLOW_MS=1500` holds the answer open long enough to be killed in
 * it. It is off unless it is asked for, so every other demonstration sees the
 * site it saw before.
 */
const SLOW_MS = Number(process.env['SLOW_MS'] ?? 0);

const startedAt = Date.now();
let lastAt = startedAt;

/** Writes the time of one request, so the crawl delay can be seen. */
function log(path: string): void {
  const at = Date.now();
  const since = String(at - startedAt).padStart(6);
  const gap = String(at - lastAt).padStart(5);
  lastAt = at;
  process.stderr.write(`${since}ms  +${gap}ms  ${path}\n`);
}

/**
 * One page under two URLs, which is what the content hash is for.
 *
 * Both are fetched, because nothing can know they are one page until both
 * bodies are here. Only one is read, and only one body is stored. The link to
 * `/team/joining` is on both, and it must still be reached.
 */
const TEAM = page('<a href="/team/joining">joining us</a>');
pages['/team'] = TEAM;
pages['/team/index.html'] = TEAM;
pages['/team/joining'] = page('<a href="/team">back to the team</a>');

createServer((request, response) => {
  const path = new URL(request.url ?? '/', `http://localhost:${PORT}`).pathname;
  log(path);

  if (path === '/robots.txt') {
    response.writeHead(200, { 'content-type': 'text/plain' });
    return response.end(ROBOTS);
  }
  if (path === '/moved') {
    response.writeHead(301, { location: '/about/' });
    return response.end();
  }
  if (path === '/about/') {
    response.writeHead(301, { location: '/about' });
    return response.end();
  }
  if (path === '/report.pdf') {
    response.writeHead(200, { 'content-type': 'application/pdf' });
    return response.end('%PDF-1.4 not really a pdf');
  }

  const body = pages[path];
  if (body === undefined) {
    response.writeHead(404, { 'content-type': 'text/html' });
    return response.end(page('not here'));
  }

  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (SLOW_MS === 0) return response.end(body);
  setTimeout(() => response.end(body), SLOW_MS);
}).listen(PORT, () => process.stdout.write(`demo site on http://localhost:${PORT}/\n`));
