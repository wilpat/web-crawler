/**
 * What one URL row costs in memory.
 *
 * Fills the shape `InMemoryUrlStore` holds, a row in `#rows` and its key in
 * `#byHash`, and measures the heap after a forced collection. One size a
 * process, because a second fill in a process already holding one reads low.
 *
 *   node scripts/store-sizing.mjs            # the table in CONTEXT.md
 *   node --expose-gc scripts/store-sizing.mjs 1000000
 */
import { spawnSync } from 'node:child_process';

const SIZES = [100_000, 500_000, 1_000_000, 2_000_000];

/** A Wikipedia shaped URL, which is longer than the demo site's and so fairer. */
function fill(rowCount) {
  const rows = new Map();
  const byHash = new Map();

  for (let i = 0; i < rowCount; i++) {
    const url = `https://en.wikipedia.org/wiki/${String(i).padStart(24, 'a')}`;
    const key = url.toLowerCase();
    const contentHash = String(i).padStart(64, '0');

    rows.set(key, {
      key,
      url,
      depth: 5,
      status: 'parsed',
      bodyRef: null,
      contentHash,
      reason: null,
    });
    byHash.set(contentHash, key);
  }

  return { rows, byHash };
}

function measure(rowCount) {
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const held = fill(rowCount);
  global.gc();
  const bytes = process.memoryUsage().heapUsed - before;

  // The fill must still be reachable, or the collection above takes it away.
  if (held.rows.size !== rowCount) throw new Error('lost rows');

  console.log(
    `| ${rowCount.toLocaleString('en-GB')} | ${Math.round(bytes / 1048576)} MB | ` +
      `${Math.round(bytes / rowCount)} |`,
  );
}

const asked = Number(process.argv[2]);

if (Number.isFinite(asked) && asked > 0) {
  if (typeof global.gc !== 'function') {
    console.error('Run this with --expose-gc, or with no size to let it re-run itself.');
    process.exit(1);
  }
  measure(asked);
} else {
  console.log('| rows | heap | bytes a row |');
  console.log('| --- | --- | --- |');
  for (const size of SIZES) {
    const run = spawnSync(process.execPath, ['--expose-gc', import.meta.filename, String(size)], {
      stdio: 'inherit',
    });
    if (run.status !== 0) process.exit(run.status ?? 1);
  }
}
