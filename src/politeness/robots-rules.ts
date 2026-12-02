/**
 * What one host published in its `robots.txt`, for one crawler.
 *
 * The paths stay exactly as the file wrote them, because the length of a rule
 * decides which rule wins. See `allowsPath`.
 */
export interface RobotsRules {
  readonly allow: readonly string[];
  readonly disallow: readonly string[];
  /** Zero when the host asks for no wait. */
  readonly crawlDelayMs: number;
}

/** A host with no `robots.txt`, or one the crawler cannot read, allows all. */
export const noRules: RobotsRules = { allow: [], disallow: [], crawlDelayMs: 0 };

interface DraftRules {
  allow: string[];
  disallow: string[];
  crawlDelayMs: number;
}

/**
 * Reads a `robots.txt` and keeps the group that applies to this crawler.
 *
 * The file is a list of groups. A group starts with one or more `User-agent`
 * lines and holds the rules below them, so the parser is a small state machine
 * and a `User-agent` line after a rule line starts a new group.
 *
 * The group named for this crawler wins, and `*` is the fallback that applies
 * only when no group names this crawler.
 *
 * The match on the crawler name is exact and ignores case. The full standard
 * matches the longest name inside the crawler's own token, but this crawler has
 * one name and no variants, so the difference cannot show.
 */
export function parseRobots(text: string, userAgent: string): RobotsRules {
  const groups = new Map<string, DraftRules>();
  let agents: string[] = [];
  let readingRules = false;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#')[0]?.trim() ?? '';
    const at = line.indexOf(':');
    if (at < 0) continue;

    const field = line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();

    if (field === 'user-agent') {
      // A name after a rule opens a new group. A name after a name joins the
      // group that is opening, so `User-agent: a` and `User-agent: b` together
      // share the rules below them.
      if (readingRules) agents = [];
      readingRules = false;
      agents.push(value.toLowerCase());
      continue;
    }

    // A rule before any `User-agent` line binds nobody. Real files do this,
    // and the standard drops it.
    if (agents.length === 0) continue;
    readingRules = true;

    for (const agent of agents) applyRuleLine(draftForAgent(groups, agent), field, value);
  }

  return groups.get(userAgent.toLowerCase()) ?? groups.get('*') ?? noRules;
}

/**
 * The longest matching rule wins, and `Allow` wins a tie. That is the standard,
 * and it is the only order that makes the common pair work:
 *
 * ```
 * Disallow: /
 * Allow: /public/
 * ```
 *
 * The shorter rule is the more general one, so the site says "nothing, except
 * this". Read in file order, the rules would refuse `/public/page`.
 */
export function allowsPath(rules: RobotsRules, path: string): boolean {
  return (
    longestMatchingRuleLength(rules.allow, path) >=
    longestMatchingRuleLength(rules.disallow, path)
  );
}

/** -1 when no rule matches. */
function longestMatchingRuleLength(rules: readonly string[], path: string): number {
  return rules.reduce(
    (best, rule) => (ruleMatchesPath(rule, path) ? Math.max(best, rule.length) : best),
    -1,
  );
}

/**
 * A rule is a prefix. `*` stands for any run of characters, and a `$` at the
 * end means the path must stop there. Every other character matches itself, so
 * a path holding a `.` or a `?` cannot act as a pattern by accident.
 */
function ruleMatchesPath(rule: string, path: string): boolean {
  const anchored = rule.endsWith('$');
  const body = anchored ? rule.slice(0, -1) : rule;
  const source = body.split('*').map(escapeRegExp).join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
}

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function draftForAgent(groups: Map<string, DraftRules>, agent: string): DraftRules {
  const found = groups.get(agent);
  if (found !== undefined) return found;

  const made: DraftRules = { allow: [], disallow: [], crawlDelayMs: 0 };
  groups.set(agent, made);
  return made;
}

function applyRuleLine(draft: DraftRules, field: string, value: string): void {
  // `Disallow:` with nothing after it is how a file says "take everything". It
  // must not become a rule that matches every path.
  if (field === 'disallow' && value !== '') draft.disallow.push(value);
  if (field === 'allow' && value !== '') draft.allow.push(value);
  if (field === 'crawl-delay') draft.crawlDelayMs = crawlDelayMsOf(value);
}

/** The file writes seconds, and can write a fraction. */
function crawlDelayMsOf(value: string): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
}
