# web-crawler

A web crawler that stays on one subdomain. Give it a URL. It prints every page it visited and
the links found on each one.

The crawler is a two stage pipeline over a leased work queue. So a worker that dies costs the
crawl a lease time, not a page.

## Contents

- [How it works](#how-it-works). The pipeline, and the rules it holds to.
- [Running it](#running-it). The two ways to start a crawl.
- [The command line](#the-command-line). Every option.
- [Ports and adapters](#ports-and-adapters). Every seam, and what plugs into it.
- [CONTEXT.md](CONTEXT.md). The words the code uses, the known limits, and what each choice
  costs.

## How it works

```mermaid
flowchart LR
  frontier([Frontier])
  urls[(url store)]
  crawlq[crawl queue]
  fetchers([fetch pool])
  bodies[(body store)]
  parseq[parse queue]
  parsers([parse pool])
  notes[/"a redirect, a failure,<br>or a refusal"/]

  frontier -. writes the row once .-> urls
  frontier --> crawlq --> fetchers
  fetchers --> bodies --> parseq --> parsers
  fetchers --> notes
  fetchers -- admit a redirect target --> frontier
  parsers -- admit every link found --> frontier
```

**The frontier is the one door.** `Frontier.admit(url, depth)` tests the scope, tests the
admission policy, writes the URL row at most once, then sends to the queue. Nothing else may
send to the crawl queue, so no caller has to remember the scope test.

**The queue lends a message, it does not give it away.** A worker that dies holds nothing, so
its message comes back by itself. A held message has exactly two exits:

| the case                        | the call                                |
| ------------------------------- | --------------------------------------- |
| the work is done                | `ack(receipt)`                          |
| the fetch failed, try again     | `defer(receipt, backoff)`               |
| the host is not ready yet       | `defer(receipt, delay, { countsAsTry: false })` |
| the worker died                 | nothing. The lease expires.             |

**Two stores, two different guarantees.** The queue gives *at least once* delivery, and the
URL store gives *at most once* entry. Together they say that every URL is tried and no URL is
queued twice.

**Both workers write the next thing before they ack the current one.** The crawl ends when
both queues report `unfinishedCount() === 0`, and the other order leaves a moment when that is
true with work still to send.

**The crawler fetches a page served under two URLs twice, and reads it once.** Nothing knows
two URLs are one page until both bodies are in hand. The fetch stage names each body after its
own content hash, so two identical bodies write one object. The parse stage asks the hash
index who owns that hash, and stops when the answer names another URL.

**A body is deleted once its page is parsed.** Nothing reads it after that. The delete comes
after the ack.

## Running it

Run every command from the root folder, where `package.json` and `compose.yaml` are.
`docker compose` reads its file from the directory you start it in.

Docker starts Redis, waits for it to answer, then crawls:

```
docker compose run --rm crawler-redis https://example.com/ --queue redis
```

With npm, start Redis yourself and tell the crawler where it is. You need Node 24 or newer.
Node runs the TypeScript directly, so there is no build step.

```
docker compose up -d redis
npm install
REDIS_URL=redis://127.0.0.1:6379 npm start -- https://example.com/ --queue redis
```

Two things to know:

- **Redis publishes port 6379 on loopback.** If you already run one there, set `REDIS_PORT` on
  every `docker compose` command, and match it in `REDIS_URL`. The crawler in the image reaches
  Redis inside the Compose network, so the published port is for you and nothing else.
- **The image holds a copy of `src`, so a code change needs `--build`.** Without it, Compose
  runs the image it built last time.

Everything after the service name replaces the default arguments, so every option below works
in either form.

### Several crawlers at once

`--concurrency N` is not several processes. It is N loops in one event loop, and only one of
them runs at a time, so a rule can hold there because nothing interrupts it. Several processes
have no such thing. They share the SQLite file and Redis, and nothing else, so every rule they
keep has to be kept by one of those two.

This points several crawler processes at one crawl:

```
npm run avengers:assemble                       the demo site, three crawlers
npm run avengers:assemble -- 6                  the demo site, six
npm run avengers:assemble -- https://a.com/     that site, three crawlers
npm run avengers:assemble -- https://a.com/ 6   that site, six
npm run avengers:assemble -- https://a.com/ 3 --max-depth 2
```

With no URL it starts the demo site and crawls that. With a URL it starts no server, and
everything after the count goes to each crawler unchanged, so every option above works here.

It starts Redis, flushes it, starts the site if it owns one, then starts the crawlers a moment
apart. At
the end it reads the reports, the shared file and the site's own request log, and checks four
rules: every page is reported once, no URL is left pending, the crawl reached the site, and the
site saw the crawl delay between two requests. 



## The command line

```
usage: npm start -- <url> [options]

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
```

The report goes to standard output and the counts go to standard error. So
`--format ndjson | jq` reads clean JSON and still shows the counts.

## Ports and adapters

Every port meets its adapter in `src/main.ts` and nowhere else.

| port | what it is | adapters today |
| --- | --- | --- |
| `WorkQueue<T>` | the crawl queue, the parse queue and the dead list | memory, BullMQ on Redis |
| `UrlStore` | which URLs are known, and where each got to | memory, SQLite |
| `HtmlBodyStore` | the page bodies, kept out of the messages | memory, files on disk |
| `Fetcher` | one HTTP request | `fetch`, plus a fake for tests |
| `RobotsPolicy` | what a host allows, and how fast | one fetch per host, cached |
| `TextSource` | the text of one URL, for `RobotsPolicy` | `fetch`, plus a fake |
| `RateLimiter` | one turn per host at a time | memory, Redis |
| `DnsCache` | a name to an address | memory |
| `Clock` | the time | the system clock, plus a test clock |
| `Reporter` | the output | text, NDJSON, summary, fanout |

Each port that will get a second adapter has a contract suite in `test/`. A rule is written
there once, and every adapter must satisfy it.
