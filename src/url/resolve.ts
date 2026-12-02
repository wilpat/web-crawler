/**
 * Turns an href, as a page wrote it, into the absolute URL it points at.
 *
 * Null means the URL parser refused the href, such as `http://[`. It does not
 * mean the crawler refuses the link: a `mailto:` or a `javascript:` href
 * resolves without trouble, and the scope refuses it one step later. That
 * split gives the report the right word for each link. A broken href is
 * `Outcome.Skipped`, and a link the crawler cannot follow is
 * `Outcome.External`.
 *
 * The URL parser strips the tabs, newlines and surrounding space that HTML
 * allows inside an href, so nothing is trimmed here.
 */
export function resolveHref(href: string, pageUrl: URL): URL | null {
  // The base goes in as text. `URL.parse` takes a URL object at run time, but
  // the Node types name a string only.
  return URL.parse(href, pageUrl.href);
}
