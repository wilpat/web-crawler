/**
 * What one host allows, and how fast.
 *
 * The two questions make one port because they come from one file. The crawler
 * reads it once per host, so the second question costs nothing after the first.
 *
 * Both take a URL and not a host name, because the allow question is about the
 * path. See `allowsPath`.
 */
export interface RobotsPolicy {
  allows(url: URL): Promise<boolean>;
  /** Zero when the host asks for no wait. */
  crawlDelayMs(url: URL): Promise<number>;
}

/** What `--ignore-robots` installs. `admitAll` is the same idea for scope. */
export const allowAllRobots: RobotsPolicy = {
  allows: async () => true,
  crawlDelayMs: async () => 0,
};

/**
 * A floor, not an override: the host's own `Crawl-delay` wins when it is
 * longer. `--crawl-delay` installs it, and it is how you go slower than a host
 * asks.
 */
export function withMinimumCrawlDelay(policy: RobotsPolicy, minMs: number): RobotsPolicy {
  return {
    allows: (url) => policy.allows(url),
    crawlDelayMs: async (url) => Math.max(await policy.crawlDelayMs(url), minMs),
  };
}
