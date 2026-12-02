import { Agent } from 'undici';
import type { Dispatcher } from 'undici';
import type { DnsCache } from './dns-cache.ts';

/**
 * A connection pool that resolves names through the `DnsCache`.
 *
 * `fetch` in Node is undici, and undici resolves through the `lookup` its pool
 * was built with. This is the one place the port meets the real client, and it
 * is why the port exists. Node's `lookup` is a callback and wants a list, so
 * this turns one shape into the other and nothing else has to know.
 *
 * **Be honest about the saving.** undici reuses sockets, so most requests
 * resolve no name at all. Three requests to one host cost two lookups,
 * measured. See CONTEXT.md.
 */
export function cachingDispatcher(dnsCache: DnsCache): Dispatcher {
  return new Agent({
    connect: {
      lookup: (hostname, _options, callback) => {
        dnsCache.lookup(hostname).then(
          (answer) => {
            callback(null, [{ address: answer.address, family: answer.family }]);
          },
          (cause: unknown) => {
            callback(cause as NodeJS.ErrnoException, []);
          },
        );
      },
    },
  });
}
