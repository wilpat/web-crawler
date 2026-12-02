/**
 * What the crawler did with one link.
 */
export const Outcome = {
  Followed: 'followed',
  Duplicate: 'duplicate',
  /** Another host, another port, or a scheme that is not http. */
  External: 'external',
  /** The crawler could fetch it, but a policy refused it. */
  Skipped: 'skipped',
} as const;

export type Outcome = (typeof Outcome)[keyof typeof Outcome];

/**
 * A rule that can refuse a URL before it enters the crawl.
 *
 * Scope answers "is this our site". A policy answers "do we want it anyway".
 * The two stay apart because they give different words to the report, and
 * because a policy can hold state. A page cap counts, and a depth cap does not.
 */
export interface AdmissionPolicy {
  admits(url: URL, depth: number): boolean;
}

export const admitAll: AdmissionPolicy = { admits: () => true };

/** The start URL is at depth 0, so a limit of 2 fetches three levels. */
export function depthCap(limit: number): AdmissionPolicy {
  return { admits: (_url, depth) => depth <= limit };
}

export function requireEveryPolicy(policies: readonly AdmissionPolicy[]): AdmissionPolicy {
  return { admits: (url, depth) => policies.every((p) => p.admits(url, depth)) };
}
