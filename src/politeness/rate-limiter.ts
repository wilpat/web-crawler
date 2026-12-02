/**
 * One host gets one turn at a time, to keep the gap its `Crawl-delay` asks for.
 *
 * **A worker never sleeps to keep the gap.** It asks for a turn, and without
 * one it defers its message for the wait and takes the next message. So a host
 * that asks for a ten second gap costs the crawl no worker.
 */
export interface RateLimiter {
  /**
   * **Zero means the caller has the turn** and can fetch now. Any other number
   * is the wait in milliseconds.
   *
   * The test and the claim must be one step, for the reason in
   * `UrlStore.addIfNew`. A Redis adapter needs one script, not a read and then
   * a write.
   *
   * The gap is an argument and not a setting, because it comes from each
   * host's own `robots.txt`.
   */
  waitMsForTurn(host: string, minGapMs: number): Promise<number>;

  close(): Promise<void>;
}
