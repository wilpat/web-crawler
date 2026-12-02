import type { RobotsPolicy } from '../../src/politeness/robots-policy.ts';

/**
 * A `robots.txt` answer with no file behind it.
 *
 * Every rule of the fetch worker is a rule about the answer, not about how the
 * crawler found it. `HttpRobotsPolicy` has its own tests for the fetching.
 */
export function fakeRobotsPolicy(
  options: { readonly refuse?: readonly string[]; readonly crawlDelayMs?: number } = {},
): RobotsPolicy {
  const refuse = options.refuse ?? [];
  return {
    allows: async (url) => !refuse.some((path) => url.pathname.startsWith(path)),
    crawlDelayMs: async () => options.crawlDelayMs ?? 0,
  };
}
