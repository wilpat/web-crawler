import * as cheerio from 'cheerio';

/**
 * Every link on one page, exactly as the page wrote it.
 *
 * `a` and `area` are the two elements that carry a link a reader can follow. A
 * `link` element points at a stylesheet or an icon, and a `script` and an `img`
 * are not pages either.
 *
 * `<base href>` is not read. A page that sets one gets the wrong absolute URL
 * from every relative href on it. See CONTEXT.md.
 */
export function extractUniqueHrefs(html: string): readonly string[] {
  const $ = cheerio.load(html);

  return [
    ...$('a[href], area[href]').toArray().reduce((seen, element) => {
      const href = $(element).attr('href');
      // An empty href points at the page itself. It costs the report a line
      // and adds no link.
      if (href !== undefined && href.trim() !== '') seen.add(href);
      return seen;
    }, new Set<string>()),
  ];
}
