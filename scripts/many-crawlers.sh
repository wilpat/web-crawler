#!/usr/bin/env bash
#
# Runs several crawler processes over one crawl, then checks what they left.
#
# This is the demonstration that one process cannot give. The workers of one
# process share an event loop, so only one of them runs at a time. These
# processes do not: the operating system runs them together, and every rule
# they keep has to come from Redis or from the SQLite file they share. The
# crawl delay is one of those rules, and `--rate-limiter redis` is what keeps
# it.
#
# It flushes the Redis in `compose.yaml`, because a crawl left in the queue by
# an earlier run would join this one. It refuses to flush a Redis of yours.
#
# Usage: npm run avengers:assemble [-- <url>] [count] [crawler options]
#
#   npm run avengers:assemble                          the demo site, 3 crawlers
#   npm run avengers:assemble -- 6                     the demo site, 6 crawlers
#   npm run avengers:assemble -- https://a.com/        that site, 3 crawlers
#   npm run avengers:assemble -- https://a.com/ 6      that site, 6 crawlers
#   npm run avengers:assemble -- https://a.com/ 3 --max-depth 2
#   REDIS_PORT=6399 npm run avengers:assemble          when 6379 is taken
#   CRAWL_DELAY_MS=500 npm run avengers:assemble       slower than robots.txt asks
#   WORK=out/run npm run avengers:assemble             keep the reports there
#
# With no URL it starts the demo site and crawls that. With a URL it starts no
# server, and every argument after the count goes to each crawler unchanged.
set -euo pipefail

DEMO_PORT=8123
CRAWLERS=3
START=''

if [[ "${1:-}" =~ ^https?:// ]]; then
  START="$1"
  shift
fi
if [[ "${1:-}" =~ ^[0-9]+$ ]]; then
  CRAWLERS="$1"
  shift
fi

DEMO=no

if [ -z "${START}" ]; then
  DEMO=yes
  START="http://localhost:${DEMO_PORT}/"
fi

# The host names the gap in its own robots.txt, and the crawlers keep it. This
# asks for nothing on top, exactly as `npm start` asks for nothing. So a site
# that publishes no rules holds nobody back, and the demo site's own
# `Crawl-delay: 0.2` still spaces the requests.
#
# CRAWL_DELAY_MS is a floor under whatever the host asks for. It is how to
# treat a site more gently than its own rules do, and six crawlers at
# `--concurrency 4` are 24 requests in flight without it.
CRAWL_DELAY_MS="${CRAWL_DELAY_MS:-0}"

# The gap the site should see, which the last rule below checks.
#
# The crawlers share the rate limiter, so the gap each one keeps is the gap the
# site sees. It is not that gap times the crawler count. The demo site
# publishes `Crawl-delay: 0.2` in demo-server.ts, and the longer of the two
# wins.
DEMO_ROBOTS_DELAY_MS=200
MIN_GAP_MS="${CRAWL_DELAY_MS}"
if [ "${DEMO}" = yes ] && [ "${CRAWL_DELAY_MS}" -lt "${DEMO_ROBOTS_DELAY_MS}" ]; then
  MIN_GAP_MS="${DEMO_ROBOTS_DELAY_MS}"
fi

export REDIS_PORT="${REDIS_PORT:-6379}"
COMPOSE_REDIS="redis://127.0.0.1:${REDIS_PORT}"
export REDIS_URL="${REDIS_URL:-$COMPOSE_REDIS}"

# WORK names where the reports, the crawl file and the request log go. It is a
# temp directory by default, and `out/` is the one this repo ignores.
WORK="${WORK:-$(mktemp -d)}"
mkdir -p "${WORK}"
if compgen -G "${WORK}/*.ndjson" >/dev/null; then
  echo "${WORK} already holds the reports of a run. Name an empty directory." >&2
  exit 1
fi

DB="${WORK}/crawl.db"
pids=()

cleanup() {
  for pid in "${pids[@]:-}"; do kill "${pid}" 2>/dev/null || true; done
  kill "${server_pid:-}" 2>/dev/null || true
  kill "${progress_pid:-}" 2>/dev/null || true
}
trap cleanup EXIT

stopped=no

# Ctrl-C reaches every crawler by itself, because they share this terminal's
# process group. Without this trap the script died on it and the run ended with
# no report, no counts, and no word of where the crawlers had written. So this
# says what is happening and goes on waiting: each crawler finishes the pages
# in flight, writes its own summary, and the report below counts the work that
# was done.
onStop() {
  if [ "${stopped}" = yes ]; then
    echo "-- stopping now. The report below counts what reached the files."
    return
  fi
  stopped=yes
  echo
  echo "-- stopping. The crawlers finish the pages in flight, then the report follows."
  echo "   Ctrl-C again ends them at once."
}
trap onStop INT

# How often the crawl says it is alive.
PROGRESS_SECONDS=3

# Every crawler writes its report to a file, so nothing reaches the terminal
# until the last one has left. The crawlers share one gap, so a real site takes
# minutes, and a blank cursor for minutes reads exactly like a crawler that has
# hung. This is the sign of life.
pagesSoFar() { cat "${WORK}"/*.ndjson 2>/dev/null | grep -c '"type":"page"' || true; }

sayProgress() {
  local elapsed=0
  while sleep "${PROGRESS_SECONDS}"; do
    elapsed=$((elapsed + PROGRESS_SECONDS))
    printf '   %4ss  %s pages reported\n' "${elapsed}" "$(pagesSoFar)"
  done
}

# `/dev/tcp` is a bash feature, so this needs no `nc` and no `redis-cli`.
answers() { (exec 3<>"/dev/tcp/$1/$2") 2>/dev/null; }

waitFor() {
  for _ in $(seq 1 60); do
    answers "$1" "$2" && return 0
    sleep 0.5
  done
  echo "nothing answers on $1:$2" >&2
  return 1
}

echo "-- starting Redis on ${REDIS_PORT}"
if ! docker compose up -d redis >/dev/null 2>&1; then
  echo "Redis would not start. Something may already hold port ${REDIS_PORT}." >&2
  echo "Set REDIS_PORT to a free one and run this again." >&2
  exit 1
fi
waitFor 127.0.0.1 "${REDIS_PORT}"

if [ "${REDIS_URL}" = "${COMPOSE_REDIS}" ]; then
  docker compose exec -T redis redis-cli flushall >/dev/null
else
  echo "-- REDIS_URL is yours, so nothing was flushed. It must hold no crawl."
fi

if [ "${DEMO}" = yes ]; then
  echo "-- starting the demo site"
  # It ignores Ctrl-C, and `cleanup` ends it. A site that died with the
  # crawlers would refuse the pages they finish on the way out, and the report
  # would count those as failures.
  (trap '' INT; exec node demo-server.ts >/dev/null 2>"${WORK}/server.log") &
  server_pid=$!
  waitFor 127.0.0.1 "${DEMO_PORT}"
fi

echo "-- starting ${CRAWLERS} crawlers on ${START}"
if [ "${MIN_GAP_MS}" -gt 0 ]; then
  echo "   they hold one gap of ${MIN_GAP_MS}ms per host between them, not one gap each."
  echo "   The site sees one request every ${MIN_GAP_MS}ms, however many crawlers there are."
else
  echo "   the host names the gap in its robots.txt, and they keep it between them."
  echo "   CRAWL_DELAY_MS sets a floor under it. This one asks for nothing."
fi
echo "   Each report goes to a file in ${WORK}, so only the progress prints here."
echo "   Ctrl-C stops the crawlers and leaves what they wrote."
for i in $(seq 1 "${CRAWLERS}"); do
  node src/main.ts "${START}" \
    --queue redis --rate-limiter redis --store sqlite --db "${DB}" --format ndjson \
    --concurrency 4 --crawl-delay "${CRAWL_DELAY_MS}" "$@" \
    >"${WORK}/crawler-${i}.ndjson" 2>"${WORK}/crawler-${i}.err" &
  pids+=($!)
  # The first crawler fills the queue. A crawler that starts into an empty
  # queue reads it as a crawl that is over, and leaves at once.
  sleep 0.4
done

sayProgress &
progress_pid=$!
# Bash announces the death of a job it tracks, and this one is ended on
# purpose. Dropping it from the table drops the notice.
disown "${progress_pid}" 2>/dev/null || true

status=0
for pid in "${pids[@]}"; do
  # A trapped signal makes `wait` give up while the crawler is still finishing
  # the pages in flight. A child that has exited stays a zombie until it is
  # waited on, so `kill -0` still finds it, and this asks again until it does
  # not. 127 is bash saying the pid is no child of ours, which no loop mends.
  code=0
  while kill -0 "${pid}" 2>/dev/null; do
    wait "${pid}" || code=$?
    if [ "${code}" -eq 127 ]; then break; fi
  done
  if [ "${code}" -ne 0 ]; then status=1; fi
done
kill "${progress_pid}" 2>/dev/null || true

if [ "${stopped}" = yes ]; then
  echo "-- every crawler has stopped"
else
  echo "-- every crawler has finished"
fi
echo

node scripts/many-crawlers-verdict.ts "${WORK}" "${DB}" "${MIN_GAP_MS}" "${stopped}" || status=1

echo
echo "-- the reports and the request log are in ${WORK}"

# A run that a person stopped is not a run that failed, and 128 plus the signal
# number is what the shell already reports. `src/main.ts` answers the same way.
if [ "${stopped}" = yes ]; then exit 130; fi
exit "${status}"
