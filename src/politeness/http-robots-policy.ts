import type { RobotsPolicy } from './robots-policy.ts';
import { allowsPath, noRules, parseRobots } from './robots-rules.ts';
import type { RobotsRules } from './robots-rules.ts';
import type { TextSource } from './text-source.ts';

export interface HttpRobotsPolicyOptions {
  readonly textSource: TextSource;
  readonly userAgent?: string;
}

/** The short name a `robots.txt` names, not the long one a server logs. */
const DEFAULT_USER_AGENT = 'web-crawler';

/**
 * Reads `robots.txt` once per host and keeps the answer.
 *
 * **The cache holds the promise, not the rules.** Ten fetch workers can meet a
 * new host in one turn of the event loop. A cache of rules is empty for all
 * ten and all ten fetch the same file; a cache of promises lets the first
 * start the fetch and the other nine wait on it.
 *
 * **A file the crawler cannot read allows everything.** A 404 means the host
 * published no rules, and the standard says take the site. This adapter treats
 * a 500 and a timeout the same way. The cost is that one failed request turns
 * robots off for that host for the whole crawl. The other choice turns one bad
 * response into a crawl that reports nothing. See CONTEXT.md.
 */
export class HttpRobotsPolicy implements RobotsPolicy {
  readonly #textSource: TextSource;
  readonly #userAgent: string;
  readonly #rulesByOrigin = new Map<string, Promise<RobotsRules>>();

  constructor(options: HttpRobotsPolicyOptions) {
    this.#textSource = options.textSource;
    this.#userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  }

  async allows(url: URL): Promise<boolean> {
    // The query counts. A rule can name `/search?q=`, and the path alone would
    // let the crawler past the rule the host wrote to stop exactly that.
    return allowsPath(await this.#rulesPromiseFor(url), url.pathname + url.search);
  }

  async crawlDelayMs(url: URL): Promise<number> {
    return (await this.#rulesPromiseFor(url)).crawlDelayMs;
  }

  get hostCount(): number {
    return this.#rulesByOrigin.size;
  }

  /**
   * Not async on purpose. It writes the promise into the map before it
   * answers, and it never awaits. A caller that awaited in the middle would
   * let a second caller through the gap to start a second fetch.
   */
  #rulesPromiseFor(url: URL): Promise<RobotsRules> {
    const found = this.#rulesByOrigin.get(url.origin);
    if (found !== undefined) return found;

    const started = this.#fetchRules(url.origin);
    this.#rulesByOrigin.set(url.origin, started);
    return started;
  }

  async #fetchRules(origin: string): Promise<RobotsRules> {
    const text = await this.#textSource(`${origin}/robots.txt`);
    return text === null ? noRules : parseRobots(text, this.#userAgent);
  }
}
