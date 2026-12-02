/**
 * The one string that answers "are these two links the same page?".
 *
 * One page points at itself as `/about`, `/about?b=2&a=1`, `/about#team` and
 * `HTTPS://SITE.COM/about`. All four are one page and one fetch, so every URL
 * becomes a key first and the URL store holds the key.
 *
 * The key is deliberately not the URL the crawler fetches. See
 * `urlWithoutFragment`.
 */
export function urlKey(url: URL): string {
  // `url.host` carries the port. The URL parser has already dropped the
  // default port and lowercased the host.
  return `${url.protocol}//${url.host}${url.pathname}${queryWithSortedParams(url)}`;
}

/**
 * `?a=1&b=2` and `?b=2&a=1` are one page on almost every server, so the order
 * goes and the two links become one fetch. The crawler still fetches the URL
 * the page wrote, not the sorted one.
 */
function queryWithSortedParams(url: URL): string {
  const sorted = new URLSearchParams(url.searchParams);
  sorted.sort();
  const query = sorted.toString();
  return query === '' ? '' : `?${query}`;
}

/**
 * A server never sees a fragment, so two links that differ only there are one
 * request. Nothing else is touched, because only the server knows whether
 * `/about` and `/about/` differ.
 */
export function urlWithoutFragment(url: URL): string {
  const target = new URL(url.href);
  target.hash = '';
  return target.href;
}
