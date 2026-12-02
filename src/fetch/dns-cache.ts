import { lookup } from 'node:dns/promises';

export interface DnsAnswer {
  readonly address: string;
  /** 4 for IPv4, 6 for IPv6. */
  readonly family: number;
}

export type DnsLookup = (hostname: string) => Promise<DnsAnswer>;

/**
 * The addresses this crawl has already resolved.
 *
 * **It earns almost nothing on this crawl, and CONTEXT.md says so.** This
 * crawler stays on one subdomain, so it resolves one name, the operating
 * system caches it, and the connection pool reuses sockets anyway. It is here
 * because a crawler that meets many hosts needs it. Do not claim more for it.
 */
export interface DnsCache {
  lookup(hostname: string): Promise<DnsAnswer>;
  close(): Promise<void>;
}

export const systemDnsLookup: DnsLookup = async (hostname) => {
  const found = await lookup(hostname);
  return { address: found.address, family: found.family };
};
