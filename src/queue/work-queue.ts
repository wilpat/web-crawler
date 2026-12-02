export interface Lease<T> {
  readonly body: T;
  /** The proof that this worker, and no other, holds the message now. */
  readonly receipt: string;
  /** How often the queue has sent this message, this delivery included. */
  readonly receiveCount: number;
}

export interface QueueStats {
  /** A worker can take these now. */
  readonly visible: number;
  /** A worker holds these, and the leases have not expired. */
  readonly leased: number;
  /** These wait for a delay to pass. */
  readonly delayed: number;
  /** The queue no longer sends these. */
  readonly dead: number;
}

/**
 * A queue that lends a message. It does not give the message away.
 *
 * This is the one idea the crawler rests on. A worker holds a lease, and the
 * lease expires, so a worker that dies costs the crawl a lease time and not a
 * message.
 *
 * A held message has two exits:
 *
 * | The case                        | The call                                    |
 * | ------------------------------- | ------------------------------------------- |
 * | the work is done                | `ack(receipt)`                              |
 * | the page cap stopped the worker | `defer(receipt, 0, { countsAsTry: false })` |
 * | the fetch failed, try again     | `defer(receipt, backoff)`                   |
 * | the host is not ready yet       | `defer(receipt, delay, { countsAsTry: false })` |
 * | the worker died                 | nothing. The lease expires.                 |
 *
 * Amazon SQS and BullMQ both work this way. See CONTEXT.md.
 */
export interface WorkQueue<T> {
  /** A delay hides the message until it passes. */
  send(body: T, delayMs?: number): Promise<void>;

  /**
   * Null does not mean the crawl is over. Another worker can hold a page that
   * is about to fill the queue again; ask `unfinishedCount` for that answer.
   *
   * A message the queue has sent too often goes to the dead list instead.
   */
  receive(): Promise<Lease<T> | null>;

  /**
   * The queue does nothing when the receipt is stale. An expired lease belongs
   * to another worker now, and a late ack would delete the work it is doing.
   */
  ack(receipt: string): Promise<void>;

  /**
   * A delay of zero puts the message back at once, which is how a worker
   * returns work it did not do. Where it lands in the line is not promised:
   * the two adapters disagree and nothing depends on it.
   *
   * A stale receipt does nothing, for the reason in `ack`.
   */
  defer(receipt: string, delayMs: number, options?: DeferOptions): Promise<void>;

  /**
   * The visible, the leased and the delayed messages together.
   *
   * The crawl is over when this reaches zero, and the three parts must be one
   * number. A delayed message is in neither of the other two counts, so a
   * caller that reads them apart can call a busy crawl finished.
   */
  unfinishedCount(): Promise<number>;

  stats(): Promise<QueueStats>;

  deadLetters(): Promise<readonly T[]>;

  close(): Promise<void>;
}

export interface DeferOptions {
  /**
   * Whether this delivery counts towards the dead list. True by default.
   *
   * A fetch that failed must count, or a page that never answers spins for
   * ever. A page the worker never touched must not: if it counts, a host with
   * a ten second crawl delay sends healthy pages to the dead list after four
   * turns. That is not hypothetical. It happened on the first polite crawl of
   * the demo site, and six pages died.
   *
   * An expired lease always counts, because the worker is not there to say
   * otherwise. That stops a page which kills every worker that touches it.
   */
  readonly countsAsTry?: boolean;
}

export interface QueueOptions {
  /** How long a worker holds a message before the lease expires. */
  readonly leaseMs: number;
  /** How often the queue sends one message before it stops. */
  readonly maxReceives: number;
}
