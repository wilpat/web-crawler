export interface Scope {
  contains(url: URL): boolean;
}

const WEB_SCHEMES = new Set(['http:', 'https:']);

/**
 * The scope of one subdomain: the exact host of the start URL.
 *
 * `community.example.com` is a different host from `example.com`, so both it and
 * the parent domain are out. `url.host` carries the port, so another port is
 * another server and is out too.
 *
 * Both `http` and `https` are in scope. The two make different keys, so a site
 * that moves one to the other answers with a redirect, and a redirect costs a
 * hop.
 */
export function hostScope(start: URL): Scope {
  const host = start.host;

  return {
    contains: (url) => WEB_SCHEMES.has(url.protocol) && url.host === host,
  };
}
