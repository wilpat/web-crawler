import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { allowsPath, noRules, parseRobots } from '../../src/politeness/robots-rules.ts';

const rulesFor = (text: string, agent = 'web-crawler'): ReturnType<typeof parseRobots> =>
  parseRobots(text, agent);

describe('parseRobots, choosing the group', () => {
  test('the group for this crawler wins over the star group', () => {
    const rules = rulesFor(`
      User-agent: *
      Disallow: /

      User-agent: web-crawler
      Disallow: /private
    `);

    assert.deepEqual(rules.disallow, ['/private']);
  });

  test('the star group applies when no group names this crawler', () => {
    const rules = rulesFor('User-agent: *\nDisallow: /admin');

    assert.deepEqual(rules.disallow, ['/admin']);
  });

  test('a group for another crawler binds nothing', () => {
    const rules = rulesFor('User-agent: other-bot\nDisallow: /');

    assert.deepEqual(rules, noRules);
  });

  test('the name is matched ignoring case', () => {
    const rules = rulesFor('User-agent: Web-Crawler\nDisallow: /x');

    assert.deepEqual(rules.disallow, ['/x']);
  });

  test('two names above one set of rules share them', () => {
    const rules = rulesFor('User-agent: a\nUser-agent: web-crawler\nDisallow: /shared');

    assert.deepEqual(rules.disallow, ['/shared']);
  });

  test('a name after a rule starts a new group', () => {
    const rules = rulesFor(
      'User-agent: web-crawler\nDisallow: /mine\nUser-agent: other\nDisallow: /theirs',
    );

    assert.deepEqual(rules.disallow, ['/mine']);
  });

  test('two groups with one name are merged', () => {
    const rules = rulesFor(
      'User-agent: web-crawler\nDisallow: /one\n\nUser-agent: web-crawler\nDisallow: /two',
    );

    assert.deepEqual(rules.disallow, ['/one', '/two']);
  });
});

describe('parseRobots, reading the lines', () => {
  test('an empty file gives no rules', () => {
    assert.deepEqual(rulesFor(''), noRules);
  });

  test('a comment is dropped', () => {
    const rules = rulesFor('# a note\nUser-agent: *  # us\nDisallow: /admin # the back office');

    assert.deepEqual(rules.disallow, ['/admin']);
  });

  test('the field name is read ignoring case', () => {
    const rules = rulesFor('USER-AGENT: *\nDISALLOW: /x');

    assert.deepEqual(rules.disallow, ['/x']);
  });

  test('an empty Disallow is not a rule', () => {
    // This is how a file says "take everything". Kept as a rule it would match
    // every path and refuse the whole site.
    const rules = rulesFor('User-agent: *\nDisallow:');

    assert.deepEqual(rules.disallow, []);
    assert.equal(allowsPath(rules, '/anything'), true);
  });

  test('a rule before any User-agent line binds nobody', () => {
    assert.deepEqual(rulesFor('Disallow: /orphan'), noRules);
  });

  test('a line with no colon is dropped', () => {
    const rules = rulesFor('User-agent: *\nthis is not a rule\nDisallow: /x');

    assert.deepEqual(rules.disallow, ['/x']);
  });

  test('carriage returns are dropped', () => {
    const rules = rulesFor('User-agent: *\r\nDisallow: /x\r\n');

    assert.deepEqual(rules.disallow, ['/x']);
  });
});

describe('parseRobots, the crawl delay', () => {
  test('whole seconds become milliseconds', () => {
    assert.equal(rulesFor('User-agent: *\nCrawl-delay: 2').crawlDelayMs, 2000);
  });

  test('a fraction of a second is kept', () => {
    assert.equal(rulesFor('User-agent: *\nCrawl-delay: 0.5').crawlDelayMs, 500);
  });

  test('a file with no delay asks for none', () => {
    assert.equal(rulesFor('User-agent: *\nDisallow: /x').crawlDelayMs, 0);
  });

  test('a delay that is not a number asks for none', () => {
    assert.equal(rulesFor('User-agent: *\nCrawl-delay: soon').crawlDelayMs, 0);
  });

  test('a negative delay asks for none', () => {
    assert.equal(rulesFor('User-agent: *\nCrawl-delay: -5').crawlDelayMs, 0);
  });

  test('the delay comes from this crawler group, not the star group', () => {
    const rules = rulesFor(
      'User-agent: *\nCrawl-delay: 30\n\nUser-agent: web-crawler\nCrawl-delay: 1',
    );

    assert.equal(rules.crawlDelayMs, 1000);
  });
});

describe('allowsPath', () => {
  const rules = rulesFor(`
    User-agent: *
    Disallow: /
    Allow: /public/
    Disallow: /public/secret
  `);

  test('no rules allows everything', () => {
    assert.equal(allowsPath(noRules, '/anything'), true);
  });

  test('a rule is a prefix, not a whole path', () => {
    const prefix = rulesFor('User-agent: *\nDisallow: /admin');

    assert.equal(allowsPath(prefix, '/admin/users/1'), false);
    assert.equal(allowsPath(prefix, '/administration'), false);
    assert.equal(allowsPath(prefix, '/help'), true);
  });

  test('the longest matching rule wins', () => {
    assert.equal(allowsPath(rules, '/anything'), false);
    assert.equal(allowsPath(rules, '/public/page'), true);
    assert.equal(allowsPath(rules, '/public/secret/page'), false);
  });

  test('Allow wins a tie against Disallow', () => {
    const tie = rulesFor('User-agent: *\nDisallow: /x\nAllow: /x');

    assert.equal(allowsPath(tie, '/x'), true);
  });

  test('a star stands for any run of characters', () => {
    const star = rulesFor('User-agent: *\nDisallow: /*.pdf');

    assert.equal(allowsPath(star, '/papers/one.pdf'), false);
    assert.equal(allowsPath(star, '/papers/one.html'), true);
  });

  test('a trailing dollar makes the path stop there', () => {
    const anchored = rulesFor('User-agent: *\nDisallow: /page$');

    assert.equal(allowsPath(anchored, '/page'), false);
    assert.equal(allowsPath(anchored, '/page/more'), true);
  });

  test('a dot in a rule matches a dot and nothing else', () => {
    // Without the escape this would read as "any character", and `/aXphp`
    // would be refused by a rule that names `/a.php`.
    const dotted = rulesFor('User-agent: *\nDisallow: /a.php');

    assert.equal(allowsPath(dotted, '/a.php'), false);
    assert.equal(allowsPath(dotted, '/aXphp'), true);
  });
});
