# web-crawler

A web crawler that stays on one subdomain. Give it a URL. It fetches every page it can reach
on that one host, and it reports each page with the links found on it.

The crawler is a two stage pipeline over a leased work queue.

This document has two parts. [Language](#language) fixes the words. Each term there is the
word the code uses, and the `_Avoid_` line names the words you must not use for it, because
each of them already means something else here or gives a wrong picture. [Known limits and
honest costs](#known-limits-and-honest-costs) says what the crawler does not do, and what each
choice costs.

## Contents

- [Language](#language). The word the code uses for each thing.
  - [The crawl](#the-crawl)
  - [URLs](#urls)
  - [The queue](#the-queue)
  - [The stores](#the-stores)
  - [Results](#results)
  - [Seams](#seams)
- [Known limits and honest costs](#known-limits-and-honest-costs). What this crawler does not
  do, and what each choice costs.
  - [Politeness](#politeness)
  - [The queue](#the-queue-1)
  - [The two queue adapters differ, and the port hides it](#the-two-queue-adapters-differ-and-the-port-hides-it)
  - [Fetching and parsing](#fetching-and-parsing)
  - [What the deduplication actually earns](#what-the-deduplication-actually-earns)
  - [What the DNS cache actually earns](#what-the-dns-cache-actually-earns)
  - [Why a DNS cache is not really about latency](#why-a-dns-cache-is-not-really-about-latency)
  - [What the size of the site costs](#what-the-size-of-the-site-costs)
  - [Dependencies](#dependencies)

## Language

### The crawl

**Crawl**:
One run of the crawler. It starts at one start URL and ends when neither queue holds work. A
second process can continue a crawl whose queue and stores are on disk, so a crawl is not the
same thing as one run of the program.
_Avoid_: scrape, spider run, session

**Start URL**:
The URL a crawl begins from. Its host fixes the scope of the whole crawl, and it is the one
argument the crawler must have.
_Avoid_: seed, root, entry point

**Scope**:
The set of URLs a crawl may fetch. A URL is in scope when its host equals the start URL's
host, over http or https. The host carries the port, so a link to another port is a different
server and is out of scope.
_Avoid_: domain, boundary, allowlist

**Depth**:
The number of link hops from the start URL to a URL. The start URL is 0. A redirect costs a
hop, like any other link. Depth is not directory nesting.
_Avoid_: level, distance, hops

**Stage**:
One half of the pipeline, with its own queue and its own workers. The fetch stage turns a URL
into a body, and the parse stage turns a body into links. The two stay apart so that a fetched
body survives the worker that was going to read it.
_Avoid_: phase, step, tier

**Worker**:
One loop. It takes a message, does one piece of work, and gives the message back. There are
two kinds, one for each stage, and `--concurrency` sets how many of each run at once. A worker
owns nothing. It holds a lease.
_Avoid_: thread, consumer, processor, goroutine

**Stop**:
What SIGINT and SIGTERM ask the crawler to do. Every loop stops between units and never inside
one, so each message is acked or deferred before the crawler closes. A worker holding a page it
has not started gives the page back at once, so a second crawler takes the page now and not
after the lease expires. A second signal ends the process where it stands.
_Avoid_: cancel, kill, interrupt, terminate, drain, graceful shutdown

**Frontier**:
The one door into the crawl. `admit(url, depth)` tests the scope, tests the admission policy,
writes the URL row at most once, then sends the crawl message. Nothing else may send to the
crawl queue, so no caller forgets a check. A crawler that forgets the scope test walks off the
site.
_Avoid_: queue, backlog, pending list, to-do list

**Admit**:
Offer one discovered link to the frontier. This is the one operation through which a URL
enters a crawl. It answers with an outcome and not with a yes or a no, because the caller must
print a word beside the link it found.
_Avoid_: enqueue, push, add, schedule

**Admission policy**:
A rule that refuses a URL which is in scope. The depth cap is the one policy that ships. Scope
asks "is this our site". A policy asks "do we want it anyway". The two stay apart because they
give different words to the report.
_Avoid_: filter, guard, rule set

**Outcome**:
What the frontier did with one offered link. The report prints this word beside the link.
There are four, and the summary counts all four:

- `followed`: the link entered the crawl.
- `duplicate`: another page queued that URL first.
- `external`: the URL is off the host, or it is not http.
- `skipped`: a policy refused it, or the URL parser could not read it.

_Avoid_: admission, verdict, status, result

### URLs

**Discovered link**:
An href found on a page, resolved against the page's own URL. The report names every
discovered link. Only the links in scope reach the frontier.
_Avoid_: outlink, child, edge

**URL key**:
The canonical form of a URL. It names a row in the URL store. The host is lowercase, the
default port is gone, the fragment is gone, the query keeps its parameters in name order, and
the path stays exactly as the page wrote it. Two links with one key are one page and one
fetch.
_Avoid_: normalised URL, canonical URL, slug, id

**Fetch target**:
The URL the crawler asks the server for. It is the URL as the page wrote it, with only the
fragment removed. It is not the URL key. The key sorts the query so two links become one
fetch, and the server must still get what the page wrote.
_Avoid_: raw URL, original URL, address

**Duplicate**:
A link whose URL another page already queued. The frontier knows this before it asks anybody
for anything, because the URL store refused the second write of the key. It is a property of a
link, never of a page.
_Avoid_: copy, repeat, seen, revisit

**Copy**:
A page whose body is one the crawl already read under another URL. Nothing knows this until
the body is here, so the crawler fetches a copy and then does not parse it. It is a property
of a page, never of a link.

Its row still ends `parsed`, because the parse stage owes it nothing. The bodies are byte
identical, so the original's links are this page's links. The crawler resolves a relative href
against the page it came from, so a copy at another path could in theory reach other URLs. The
crawler has always taken that trade, and a full crawl of the real site finds one copy.
_Avoid_: duplicate, clone, mirror

Duplicate and copy used to share a word, and they must not. A full crawl of
the test site reports 298066 duplicate links and one copy.

### The queue

**Work queue**:
A queue that lends a message. It does not give the message away. This is the port the whole
crawler rests on. There are two, the crawl queue and the parse queue, and each holds its own
dead list. Amazon SQS works this way, and BullMQ works this way.
_Avoid_: broker, channel, topic, bus

**Message**:
One item of work in a queue. It is a crawl unit for the fetch stage, or a parse unit for the
parse stage. Neither carries a page body, because a real queue caps the size of a message.
_Avoid_: job, task, event, unit of work

**Lease**:
The temporary hold a worker has on a message. It hides the message from other workers, and it
expires. A worker that dies holds nothing, so its message comes back by itself. There is no
health check and nothing to restart, and recovery costs the lease time, not the page.
_Avoid_: lock, claim, checkout, visibility timeout

**Receipt**:
The proof that this worker, and no other, holds the message now. It goes back with the ack or
the defer. The queue does nothing with a receipt that is no longer current, because a late
call from a timed out worker would end work a second worker is doing.
_Avoid_: token, handle, id

**Receive count**:
How many times the queue has sent this message, this delivery included. The queue stops
sending a message whose count reaches the limit, and that makes retry finite.
_Avoid_: attempts, retries, tries

**Ack**:
End the message. The work is done and no worker sees it again.
_Avoid_: complete, finish, delete, commit

**Defer**:
Give the message back to the queue, now or after a delay. This is the second and last exit
from a lease, and it covers three cases:

- A fetch failed, so try again.
- The host is not ready yet.
- A worker was told to stop the work it holds.

A defer of zero puts the message back at once.
_Avoid_: release, requeue, retry, nack, put back

**Tried**:
Whether a defer counts towards the receive count. A failed fetch is a try and it must count,
or a page that never answers spins for ever. A page the worker gave straight back is not a
try, because the host was not ready. Counting that sent six healthy pages to the dead list on
the first polite crawl. An expired lease always counts, whatever the worker meant, because the
worker is not there to say.
_Avoid_: attempted, failed, counted

**Dead list**:
Where a message goes when its receive count reaches the limit. The queue never sends it again,
so the crawl reports every message on the dead list at the end and gives its URL row an ending.
Without that the row stays pending for ever, and the summary reads as an unfinished crawl.
_Avoid_: DLQ, failed set, error queue, poison queue

**Pending**:
How many messages a queue has not finished with. It adds the visible, the leased and the
delayed messages together, and the crawl is over when both queues answer zero. It must be one
number, because a message a crawl delay hides sits in none of the other counts. A caller that
reads them apart calls a busy crawl finished.
_Avoid_: depth, backlog, outstanding, in flight

**At least once delivery**:
What the queue promises. A lease can expire and give the same message to a second worker, so a
message is never lost and a page can be fetched twice.
_Avoid_: exactly once, guaranteed delivery

**At most once entry**:
What the URL store promises. `addIfNew` writes a key one time, so a URL reaches the queue once
however many pages link to it. With at least once delivery this says that every URL is tried
and no URL is queued twice.
_Avoid_: deduplication, exactly once

### The stores

**URL store**:
Which URLs the crawl knows, and where each one got to. This store, and not the queue, stops a
page from being fetched twice.
_Avoid_: visited set, seen set, index, cache

**URL row**:
What the crawl knows about one URL: its key, its fetch target, its depth, its status, the
reference to its body, its content hash, and the reason it ended with nothing to parse.
_Avoid_: record, entry, document

**Status**:
Where one URL has got to. It is one field, so the crawler cannot hold two answers at once.
There are five:

- `pending`: the URL is in the queue. A worker owes it a fetch.
- `crawled`: the fetch worked and the body is in the store. **The parse stage owes this URL
  work.** It is the one value that is not an ending.
- `parsed`: the parse stage owes this URL nothing more.
- `failed`: the fetch failed for good.
- `ignored`: the crawler will not parse it, and nothing failed. A body that is not HTML and a
  URL that `robots.txt` refused both end here.

A URL with no ending leaves the summary reading as an unfinished crawl.
_Avoid_: state, outcome, result

**Parsed**:
The parse stage owes this URL nothing more. Two pages reach it: one whose links were read and
reported, and a copy, whose original carries the same body and so the same links.

It is a status and not a field of its own, because a URL has one answer to "what is owed", and
two fields can disagree. A row cannot be `failed` and parsed together. The count also earns its
place in the summary: a page whose parse died stays `crawled`, and it prints beside the pages
that finished instead of hiding among them.

It is an ending, so nothing retries a parsed row. The queue gives at least once, so this is
also how the parse stage knows a second delivery is work that is already done.
_Avoid_: done, finished, complete, read

**HTML body store**:
Where a page body waits between the two stages. The body does not travel in the message, so
the parse message carries only a reference and a fetched page survives a parse worker that
dies. The parse stage deletes the body after it acks, so the store holds only the pages that
are in flight.
_Avoid_: cache, blob store, page store

**Key** (of a body):
A name the caller offers for a body it writes. It is a hint, and the store can use it, change
it, or ignore it. The crawler passes the content hash, so two URLs that serve one page write
one object.
_Avoid_: path, filename, ref

**Reference**:
What the store gives back, and the only string that reads a body again. Only the store makes a
reference, and its shape belongs to the adapter. A file adapter gives a file name, and an S3
adapter gives an object URL. Never build a reference from a key, and never compare the two.
_Avoid_: key, path, url, location

**Content hash**:
The hash of a page body, and the name the body is stored under. It makes a copy findable,
because two URLs that serve one page make one hash and the store holds the page once.
_Avoid_: checksum, digest, etag, fingerprint

**Hash index**:
The answer to "which URL carried this body first". The fetch stage asks it before it writes a
body, and takes the owner's reference instead of writing a second time. The parse stage asks it
before it reads any links, and stops when the answer names another URL. The first URL marked
crawled with a hash keeps it, whatever order the fetch workers finish in, so exactly one URL
owns each body.
_Avoid_: reverse index, dedup table, lookup

### Results

**Page line**:
The line the brief asks for: one fetched page, its depth, and every link on it with its
outcome. The parse stage owns it.
_Avoid_: record, row, result

**Note**:
A line about a page that gave the parser no link list, and why. The fetch stage owns most of
them. A note is not a failure: a redirect and a body that is not HTML are both notes, and
neither failed.
_Avoid_: error, warning, message, log line

**Note kind**:
Which of the seven a note is: `redirect`, `http-error`, `not-html`, `disallowed`,
`transport-error`, `copy`, `gave-up`. The parse stage writes `copy`, and the fetch stage writes
the other six.
_Avoid_: type, reason, code

Page lines and notes interleave, and that is by design. Different workers write them at
different times. NDJSON is the format to pipe and sort.

**Summary**:
The counts at the end, on standard error. It is a reporter that counts, behind the fanout, and
not a value the crawl answers with. So the pipeline keeps one job and the counts cost it no
code.
_Avoid_: stats, totals, report

### Seams

**Port**:
An interface the crawler is written against, named for the job it does and not for the
technology behind it. Every port meets its adapter in `src/main.ts` and nowhere else.
_Avoid_: interface, abstraction, service, layer

**Adapter**:
One implementation of a port. An in-process adapter is `InMemoryX` in `in-memory-x.ts`, and it
is always the default, so the crawler runs with nothing installed and nothing configured.
_Avoid_: implementation, driver, backend, provider

**Contract suite**:
The rules of a port, written once in `test/` and run against every adapter. A rule the crawl
depends on belongs here, not in an adapter's own tests, because an adapter that broke it would
otherwise pass.
_Avoid_: shared tests, base tests, conformance kit

**Fetcher**:
Turns one URL into one response, or fails trying. This seam lets every test run with no
network.
_Avoid_: client, downloader, requester

**Text source**:
The text of one URL, for `robots.txt`. It is a separate port from the fetcher, so that
fetching a page and fetching the rules for fetching a page never chase each other.
_Avoid_: fetcher, loader

**Robots policy**:
What one host allows, and how fast. Both answers come from one file, so they make one port,
and `--ignore-robots` drops the crawl delay with the path rules.
_Avoid_: robots, rules, permissions

**Turn**:
Permission to make one request to one host now. A worker asks the rate limiter and gets the
turn or the wait. **A worker never sleeps to keep a crawl delay.** With no turn it defers its
message for the wait and takes the next one, so a host that asks for ten seconds costs the
crawl no worker. The turns of several crawler processes are one line only when the limiter
lives in Redis. See `--rate-limiter`.
_Avoid_: slot, token, permit, ticket

**Crawl delay**:
The least time between two requests to one host. The host names it in its `robots.txt`, and
`--crawl-delay` is a floor under that. The longer of the two wins.
_Avoid_: rate limit, throttle, backoff, sleep

**Backoff**:
The delay on a defer after a fetch that got no answer. It is a wait picked from zero up to a
ceiling, and the ceiling doubles after each try. It is not a crawl delay: backoff is the
crawler retreating from a broken URL, and a crawl delay is the host being asked politely.
_Avoid_: retry delay, crawl delay, cooldown

**Jitter**:
The chance in a delay, which stops two waiting callers from acting at the same instant. A host
that drops fifty requests fails fifty messages in one millisecond, and an exact backoff brings
all fifty back in one millisecond, again on every later try. Each message picks its own wait
instead, so two processes need no agreement. A wait for a turn is jittered by addition only,
because a worker that wakes before its host is ready has wasted the round trip the wait was
meant to save. A short backoff cannot make the crawler impolite: the retry asks for a turn
like any other fetch. It is a port for the reason the clock is one, and it hands out
milliseconds up to a ceiling so that no caller does the arithmetic. A test that asserts a
range says less than a test that asserts a number, so `noJitter` gives the tests that are
about a wait the number they ask for.
_Avoid_: randomness, rng, noise, fuzz, spread

**DNS cache**:
A name, and the address it resolves to. It holds the address for this crawler's own time to
live, not the record's. The scope rule means one name for a whole crawl, so the cache holds
one entry. It earns little at one host. It is here for the crawler that spans many.
_Avoid_: resolver, lookup table

**Clock**:
The time, as a port. The memory queue reads it, so a lease test steps past a lease instead of
waiting for one and the whole default suite runs with no timers.
_Avoid_: timer, scheduler

**Reporter**:
Hears each page line and each note as it happens, and decides what to write. It is the only
part of the system that knows an output format. An adapter must write one report in one call
and must not wait in the middle of one, or two workers cut each other's lines in half.
_Avoid_: writer, printer, formatter, sink

## Known limits and honest costs

Everything here is deliberate, and most of it is measured. None of it is a surprise.

### Politeness

- **Robots fails open, and the crawler caches the failure.** A `robots.txt` the crawler cannot
  read allows everything. A 404 genuinely means that under the standard. A 500 and a timeout
  do not, and this crawler treats them the same way. So one bad response turns robots off for
  that host for the whole crawl. Failing closed turns one bad response into a crawl that
  reports nothing, which is worse to hand a reader.
- **The test site's `robots.txt` answers 403.** The target publishes no rules. So robots
  changes nothing there, and `--crawl-delay` is the only politeness that applies to it.
- **`--ignore-robots` also drops `Crawl-delay`**, because both come from the same file. Use
  `--crawl-delay` to stay slow without obeying the path rules.
- **`robots.txt` has no size cap.** The crawler reads a very large file in full. This is the
  same hole as the body cap below.
- **A refused turn takes no place in a queue.** Every worker waiting on one host is told the
  same wait, because the host is ready at one instant. Each worker adds up to 100ms of jitter
  to that wait, so they come back in a line. They do come back, and all but one is refused
  again: that is one wasted pass each, and `--concurrency` bounds it. The jitter only stops the
  passes landing in one instant, which on Redis is a burst of round trips at one key. To hand
  out places, the place must travel with the message, and a message deferred twice would then
  take two places.
- **A wait does not count towards the dead list.** So a rate limiter that never gave a turn
  spins for ever with nothing to catch it. That is the accepted price of the alternative, which
  was healthy pages reported as failures. See below.
- **Politeness caps a one host crawl, and no crawler count lifts the cap.** The scope rule
  keeps a crawl on one host, and the gap is per host, so the whole crawl runs at one request
  per gap. Six crawlers of the test site at 500ms measured 1.95 pages a second, which is
  the gap and not the six. A shared limiter divides the allowed rate honestly. It does not
  make rate. Several crawlers earn their keep three other ways: a crawler that dies loses no
  work, the parse stage has no gap to keep, and a gap shorter than the answer time is a gap one
  crawler cannot fill on its own.
- **The shared limiter costs one Redis round trip for each turn, taken or refused.** The
  limiter in this process costs a map lookup. The crawl already pays a round trip for each
  queue operation, so this is not a new kind of cost, and one crawler that needs no sharing
  keeps the default.
- **The shared limiter trusts the clock of the caller.** The time goes into the Lua script as
  an argument, because the clock is a port and the contract suite drives every rule about time
  by hand. Crawlers on one machine read one clock. Crawlers on two machines whose clocks
  disagree by more than the gap would keep a gap that is wrong by the difference. Reading
  `redis.call('TIME')` fixes that, and it costs a test suite that waits for real gaps.

### The queue

- **A backoff is a range, so one message can wait less than it did last time.** The ceiling
  doubles after each try, and the wait is a point below it, so try three may come back sooner
  than try two did. A log read one message at a time looks wrong for that reason. The crawl
  reads right, because the point of the range is the other messages: fifty URLs that fail
  together must not retry together. The queue still counts the tries, so nothing retries for
  ever.
- **`defer` takes `{ countsAsTry: false }`, and it matters.** A crawl delay hands the same page back
  many times. Without this flag a healthy page reaches the dead list because it waited its
  turn. On the first polite crawl of the demo site, the crawler made four requests and reported
  six healthy pages as "no answer after 4 tries".
- **The memory queue's `receive()` scans in arrival order and steps over delayed messages.**
  That is one wasted pass when many messages wait on a crawl delay, which is exactly what
  politeness creates. BullMQ keeps a separate delayed set, so the adapter on Redis does not pay
  this.
- **You must share the queue and the two stores together, or share nothing.** Two crawlers on
  one Redis queue with a store each in memory produced 13 page lines for 10 pages, three of
  them reported twice. Both processes stopped on `/about` with `body never read after 4 tries`.
  The fetch worker writes the body to its own store and puts only the reference in the parse
  message, so the other crawler resolves that reference against a store that never held it.
  `--store sqlite --db <file>` on one file fixes both. Five runs of two crawlers gave 8 page
  lines, 8 distinct pages, and nothing given up. Sharing the queue alone is worse than sharing
  nothing.
- **The rate limiter is shared by its own flag.** `--queue redis` shares the work and says
  nothing about politeness, so N crawlers without `--rate-limiter redis` hold N gaps and the
  site sees a request every `D / N`. Six crawlers of the demo site measured 1ms at the closest
  where the site asks for 200ms, and 203ms with the flag on. The flags stay apart because a
  crawler that shares the queue and not the delay is what shows the difference.
- **The crawl file must go into WAL mode, and two crawlers race to do it.** WAL lets one
  crawler read while another writes. SQLite must have the file to itself to change the journal
  mode, and it refuses at once rather than waiting. The busy timeout cannot help with a lock a
  live transaction holds. Two crawlers started together died this way in two runs out of five.
  The store now retries for half a second, and the loser finds the mode the winner set. Nothing
  in the port says this. It is the price of a file that two processes open.
- **Two crawlers writing to one terminal tear each other's reports.** A write to a pipe is
  atomic only up to `PIPE_BUF`, which is 512 bytes on macOS and 4096 on Linux. The longest
  NDJSON line on the demo site is 1177 bytes and the largest text page block is 1139, so both
  are already over it. NDJSON is worse here rather than better, because a page is one line and
  a tear lands inside a JSON object that then will not parse. Give each crawler its own file
  with `--format ndjson > crawler-1.ndjson`. There is no `--out` flag, because the shell
  already has one.

### The two queue adapters differ, and the port hides it

Both adapters satisfy the same contract suite, so every rule the crawl depends on holds in
both. The differences below are real, and none of them is a rule.

- **A dead worker's messages come back on a timer, not by themselves.** Amazon SQS reclaims an
  expired lease server side, and nothing has to be alive. BullMQ has no server side of its own,
  so the check is a timer inside a live worker. If every crawler dies at once, nothing recovers
  the work until a crawler starts again. That is the operational difference between the two,
  and the port cannot hide it. It is about what is running, not about what the queue promises.
- **Recovery is not instant, and the lease sets the wait.** BullMQ can reclaim a job only after
  its lock has expired, and the lock lasts the lease time. The stalled check every 5s is how
  often somebody looks, not how long the wait is. Measured on a crawler killed with `kill -9`
  and restarted: a 60s lease finished the recovered crawl in 56s, and a 10s lease finished the
  same one in 13s.
  The memory queue reads the clock when a worker asks for work, so it has no such window. This
  is the cost a crash pays and a stop does not. A stopped crawler hands its pages back, so the
  next one starts on them at once.
- **BullMQ counts failures and stalls on separate budgets.** The memory queue keeps one number.
  A message dies after `maxReceives` deliveries that went wrong, whatever mix of failures and
  expired leases got it there. BullMQ has `attempts` for failures and `maxStalledCount` for
  expired leases, and the adapter sets both to the same limit. So a message that fails twice
  and stalls twice survives on Redis and dies in memory. Adding the two counters in `receive()`
  would fix it, at the cost of the adapter doing arithmetic that BullMQ already does.
- **A returned message loses its place in the line.** The memory queue leaves the message where
  it was, so a worker that gives back work it did not do costs nothing. BullMQ puts it at the
  back. Nothing depends on the order, and the queue is not a priority queue, so this changes
  which page is read next and nothing else. The contract suite therefore asserts that a
  deferred message comes back at once and that nothing is lost, and says nothing about where
  it lands. Asserting the order there made the suite fail against Redis.
- **A crawl on Redis is not reproducible.** Two URLs serving one page race to claim the content
  hash, and the winner is whichever fetch worker reaches `markCrawled` first. In one process
  that race resolves the same way every run, because the loops interleave at their `await`
  points in an order the event loop fixes. On Redis every queue operation is a round trip, and
  a few hundred microseconds of variation changes the winner. Five runs of the demo site called
  `/private/secret` the copy three times and `/private/open` the copy twice, where the memory
  queue said `/private/open` all five times. The pages crawled and the links found were
  identical every time. Only the label moved. No ordering rule can make two crawlers on two
  machines reproducible, so this is a property of running distributed and not a fault in the
  adapter.

### Fetching and parsing

- **The crawler does not read `<base href>`.** A page that sets one gets wrong absolute URLs
  from every relative href.
- **The body cap needs `Content-Length`.** A server that sends none gets past it, so the cap is
  a guard and not a promise. A streaming cap is the full answer.
- **The depth of a duplicate is the depth of its first sighting.** FIFO makes the crawl breadth
  first, so in practice the first sighting is the shallowest. Nothing enforces that.
- **Naming a body after its own hash orphans the old object** when one URL's content changes
  between two fetches inside one crawl. That is rare, and a test pins it, so it is not a
  surprise.
- **A page can still be read twice, in one narrow window.** The parse stage marks the row
  parsed before it acks, so a second delivery of finished work is acked and not read again. Two
  workers that hold one message at the same time both pass that test, because neither has
  finished. The window is the length of one parse, and it was the whole lease before the mark.
- **Nothing retries a row left at `crawled`.** The status says the parse stage owes the URL
  work, and the summary prints the count, but no code acts on it. A retry has to be a re-fetch
  and not a re-parse, because the body is what went missing. `Frontier.requeueLostUrls` reads
  `pending` rows only, and it stays that way on purpose: `parsed` is an ending, and widening
  the requeue without that rule would send finished pages back to the crawl queue.
- **A body whose parse never succeeds is never deleted.** The parse stage deletes after it
  acks, and a message that reaches the dead list acked nothing. The body then stays for the
  life of the store. `reportDeadLetters` names every such page, so the count is visible even
  though the bodies are not.
- **Nothing counts the references to a body.** Two URLs serving one page share one object, and
  the URL that owns the hash is the only one that deletes it. That is safe because the fetch
  stage marks the row crawled before it sends the parse message, so the hash index already
  names an owner when any parse runs. Two tests pin that order.
- **The fetch stage reads the hash index before it writes a body, and that read is the price of
  ending a leak.** A copy fetched after the original was parsed used to put back the object the
  original had deleted, and the copy branch acks without deleting, so the body stayed. The
  fetch stage now takes the owner's reference instead of writing. The demo site went from one
  file left to none. The read costs one index lookup for every page, and it measured as nothing
  across four runs of 42010 pages.

### What the deduplication actually earns

Almost nothing on this site. Measured, not argued:

| depth | urls | duplicates |
| --- | --- | --- |
| 3 | 57 | 1 |
| 4 | 141 | 1 |
| 5 | 225 | 1 |

The test site holds exactly one duplicate, `/index.html` against `/`, and it does not
grow with depth. The machinery is right for a general crawler, and it is close to free here.

### What the DNS cache actually earns

Less than you expect on a laptop, and more than you expect in a container. The number that
matters depends on the machine, so both are here.

Take the structural fact first. The scope rule means every name this crawler resolves is the
start host. The cache holds exactly one entry for the life of any crawl.

Measured on a 141 page crawl:

```
-- dns: 14 asked, 1 resolved, 1 names held
```

Connection reuse absorbed 90% of the requests before the cache was consulted at all. Of the 14
asks that reached it, it answered 13 from memory.

**What those 13 are worth depends on whether the operating system caches.**

```
dns.lookup   (getaddrinfo, may hit an OS cache): 0.68 ms
dns.resolve4 (straight to the nameserver)     : 15.43 ms
```

macOS runs `mDNSResponder`, which caches for `getaddrinfo`. So a lookup on the development
machine costs 0.7ms, and the cache saves about 9ms across a 1.6s crawl. That is under one
percent.

A crawler does not run on macOS. It runs in a container, and many images have no DNS cache at
all. Alpine uses musl, which does not cache. A plain glibc image without `nscd` or
`systemd-resolved` does not cache either. There, every `getaddrinfo` is a real query:

| | queries reaching the resolver | cost |
| --- | --- | --- |
| without this cache, no OS cache | 14 | about 210ms |
| with this cache | 1 | about 15ms |

That is about 200ms of a 1.6 second crawl, or roughly 12%.

Three more things are worth knowing:

- **Politeness defeats connection reuse.** An idle socket closes after about four seconds. So a
  crawl delay longer than that turns every request into a new connection and a new lookup.
  Three requests cost one lookup at a 200ms gap, and three lookups at a 5s gap. A thousand page
  crawl of a host asking for ten seconds therefore makes a thousand queries without this cache,
  and one with it.
- **The time to live is this crawler's own, not the record's.** It is set to 60 seconds to
  match the shortest TTL the target publishes. The test site is an alias for a CloudFront
  name whose addresses carry `TTL 60`. The cache cannot read the real number, because
  `dns.lookup` calls `getaddrinfo`, which returns an address and nothing else. `dns.resolve4`
  does report it, but it skips `/etc/hosts`, so `localhost` stops resolving and the demo server
  breaks.
- **It keeps one address of four.** The CloudFront record returns four edges so clients spread
  across them. `dns.lookup` hands back one, and the cache pins it for the TTL.

### Why a DNS cache is not really about latency

The stronger argument is that DNS is shared infrastructure with hard limits, and those limits
fail silently.

- An EC2 instance may send **1024 packets per second per network interface** to the Amazon
  provided DNS server. It is a hard limit and you cannot raise it. Kubernetes has the same
  problem with CoreDNS, which is why NodeLocal DNSCache is a standard component.
- Public recursive resolvers enforce per client limits. Their own documentation tells heavy
  users to run a caching resolver instead of querying directly.
- Authoritative servers run Response Rate Limiting, which caps identical responses to one
  client prefix. It sees the recursive resolver's address rather than ours, so it bites only a
  crawler that runs its own recursive resolver.

**A rate limited DNS server does not return an error. It drops the packet.** Follow that
through this codebase:

```
lookup times out
  -> HttpFetcher catches it, returns FetchKind.TransportError
  -> FetchWorker.#deferAfterFailure defers with a jittered backoff
  -> the message comes back, a new connection is made, a new lookup is sent
```

So a DNS server that rate limits this crawler makes it send more DNS queries. It presents as
the target site being unreachable. The jitter spreads those new lookups instead of sending
them as one herd, which is worth something at a server that counts packets a second. It does
not break the loop. Only the cache does.

None of it applies to a single subdomain, where one name cannot exhaust anybody's limit. All
of it applies to a crawler that spans millions of hosts. The component stays because it is
small, and because knowing which of these arguments applies here is worth more than the
component.

### What the size of the site costs

The test site is a few hundred pages, and nothing here is tested beyond that. The crawl
holds one row for every URL it has ever admitted, and that set only grows. So the honest
question is not whether the crawler works, it is which page count ends it. Measured, not
argued.

One row is the `UrlRecord` the store keeps, plus its key in `#rows`, plus the hash index entry
in `#byHash`. Filled with Wikipedia shaped URLs, heap measured after a forced collection.
`scripts/store-sizing.mjs` reproduces it. The run below was Node 22, one process a row, and
the object layout it measures is not something Node 24 changes:

| rows | heap | bytes a row |
| --- | --- | --- |
| 100,000 | 45 MB | 469 |
| 500,000 | 215 MB | 452 |
| 1,000,000 | 430 MB | 451 |
| 2,000,000 | 857 MB | 450 |

It is linear, at about 450 bytes a row. The default old space on this machine is 2002 MB, so
the in memory store holds roughly four and a half million URLs and then the process dies.
English Wikipedia is about seven million articles, which is three gigabytes of rows. The crawl
would not reach the end of it.

Four things follow, and only the first is about memory.

- **SQLite moves the ceiling, and does not remove it.** `SqliteUrlStore` puts the rows on disk,
  so the heap stops being the limit and the disk becomes it. That is a much larger number and
  it is still a number. `INSERT OR IGNORE` keeps the at most once rule the port asks for, so
  nothing about correctness changes with the swap.
- **A Bloom filter buys the memory back, and pays in pages never crawled.** Seven million keys
  at a one percent false positive rate is about eight megabytes, against the three gigabytes
  of rows above. The cost is exact: a false positive reads as "already admitted", so the crawler
  silently skips a page it has never seen, and no log line says so. That trade is right for a
  web scale crawl and wrong for this brief, which asks for every URL on one host. A filter in
  front of the real store, rather than instead of it, is the version that keeps both: the
  filter answers the common "never seen" case without a round trip, and only a hit pays for the
  store lookup.
- **The frontier grows faster than the fetch stage drains it.** Politeness caps a one host crawl
  at one request a gap, and a Wikipedia page carries hundreds of links, so the queue grows by
  hundreds for every one it retires. `InMemoryQueue` holds that in the heap and dies with it.
  BullMQ holds it in Redis, which moves the same problem to a machine that can be given more
  memory. Neither applies backpressure. The admission policy's depth cap is the only thing
  bounding the set today, and on a site this size the depth that matters is reached in three
  or four hops.
- **Parsing is the bottleneck before the network is.** `cheerio` runs on the event loop, so a
  single process parses one page at a time whatever `--concurrency` says. At one request a gap
  that is invisible. Remove the gap and it is the whole limit, and the answer is another
  process rather than another promise: the queue, the URL store and the body store are already
  ports, and `--queue redis` with a shared store is the configuration that makes a second
  process safe. Several crawlers already run that way, and the measurement is in the politeness
  section above.

There is a fifth answer that is not engineering. Wikipedia publishes database dumps and asks
crawlers to use them. The cheapest way to read seven million pages is to not fetch seven
million pages.

### Dependencies

`cheerio` parses the HTML, which the brief allows. `undici` gives the connection pool the DNS
cache attaches to. It was already in the tree beneath `cheerio`, and depending on a transitive
package without declaring it is worse than declaring it. `bullmq` is the queue on Redis, and
`ioredis` is there because BullMQ 6 no longer installs a Redis client of its own and asks for
the instance. `node:test` and `node:sqlite` are built into Node 24, so there is no test
framework to install and no build step.

A default crawl needs only `cheerio` and `undici`. The other two are for Redis: `--queue redis`
builds the queue adapter and `--rate-limiter redis` builds the limiter, which needs `ioredis`
alone.
