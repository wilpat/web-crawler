/**
 * The name the crawler gives every server it talks to.
 *
 * One string, because the crawler must read a host's rules under the same name
 * it obeys them under. A `robots.txt` can write a group for a named agent, so
 * two names would let the crawler bind itself to rules it never read.
 */
export const USER_AGENT = 'web-crawler/1.0 (+https://github.com/wilpat/web-crawler)';
