// The small parts of setup and join, each on its own: reading an invite out of whatever was pasted, the region from a
// time zone, Convex's own sign-in words, the starting points' rules, the terminal keys, and the version kept in step.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_RULES, checkRules, refusal } from '../convex/rules.ts';
import { TELEPATHY_VERSION, okInstall } from '../convex/version.ts';
import { expiresMs, parseLogin, siteOf } from '../src/setup/convex.js';
import { parseInvite } from '../src/setup/join.js';
import { regionFor } from '../src/setup/region.js';
import { STARTING_POINTS, USES, settingsFor } from '../src/setup/starting-points.js';
import { cutAnsi, keys } from '../src/setup/ui.js';
import { parsePeople, refreshInvites } from '../src/setup/owner.js';
import { sha256 } from '../src/crypto.js';
import { isOfficial } from '../src/setup/install.js';
import { ROOT } from './sandbox.js';

describe('setup and join, part by part', () => {
  it('finds the invite in the whole line, the bare link, or the link in quotes', () => {
    const link = 'https://happy-otter-123.convex.site/join#tp_0123456789abcdef0123456789abcdef';
    for (const pasted of [`Join my team on Telepathy: ${link}`, link, `"${link}"`, `join '${link}' please`])
      assert.deepEqual(parseInvite(pasted), {
        site: 'https://happy-otter-123.convex.site',
        code: 'tp_0123456789abcdef0123456789abcdef',
        secret: null,
        link,
      });
    // Another laptop's line carries its vouch secret after the link, outside it: found here, never part of the link.
    const secret = 'tpv_fedcba9876543210fedcba9876543210';
    for (const pasted of [`Join my team on Telepathy: ${link} ${secret}`, `"${link} ${secret}"`, `${link}\n${secret}`])
      assert.deepEqual(parseInvite(pasted), {
        site: 'https://happy-otter-123.convex.site',
        code: 'tp_0123456789abcdef0123456789abcdef',
        secret,
        link,
      });
    assert.equal(parseInvite(`${link}#${secret}`).secret, null, 'never read from inside the link');
    assert.equal(parseInvite('https://happy-otter-123.convex.site/join'), null, 'no code, no invite');
    assert.equal(parseInvite('https://x.convex.site/join#tp_short'), null);
  });

  it('picks the nearest Convex region from the time zone, and India goes to Europe', () => {
    const r = tz => regionFor(tz).region;
    assert.equal(r('Asia/Kolkata'), 'aws-eu-west-1');
    assert.equal(r('Asia/Dubai'), 'aws-eu-west-1');
    assert.equal(r('Europe/Berlin'), 'aws-eu-west-1');
    assert.equal(r('Africa/Lagos'), 'aws-eu-west-1');
    assert.equal(r('America/New_York'), 'aws-us-east-1');
    assert.equal(r('America/Los_Angeles'), 'aws-us-east-1');
    assert.equal(r('America/Toronto'), 'aws-ca-central-1');
    assert.equal(r('America/Vancouver'), 'aws-ca-central-1');
    assert.equal(r('Australia/Sydney'), 'aws-ap-southeast-2');
    assert.equal(r('Asia/Singapore'), 'aws-ap-southeast-2');
    assert.equal(r('Asia/Tokyo'), 'aws-ap-southeast-2');
    assert.equal(r('Pacific/Auckland'), 'aws-ap-southeast-2');
    assert.equal(r('UTC'), 'aws-us-east-1');
    assert.equal(regionFor('Asia/Kolkata').name, 'Europe (Ireland)');
  });

  it('reads Convex’s own sign-in words (captured from the real `convex login`, 22 Dec 2026)', () => {
    const real =
      'Visit https://auth.convex.dev/device?user_code=ZGDW-BHWQ to finish logging in.\n' +
      'You should see the following code which expires in 299 seconds: ZGDW-BHWQ\n';
    assert.deepEqual(parseLogin(real), {
      url: 'https://auth.convex.dev/device?user_code=ZGDW-BHWQ',
      code: 'ZGDW-BHWQ',
      expires: '299 seconds',
    });
    assert.equal(expiresMs('299 seconds'), 299_000);
    assert.equal(expiresMs('15 minutes'), 900_000);
    assert.equal(parseLogin('Welcome to developing with Convex'), null);
  });

  it('a cloud deployment’s pages are at .convex.site; a server of your own, next door', () => {
    assert.equal(siteOf({ url: 'https://happy-otter-123.convex.cloud' }), 'https://happy-otter-123.convex.site');
    assert.equal(siteOf({ url: 'http://127.0.0.1:3250' }), 'http://127.0.0.1:3251');
    assert.equal(
      siteOf({ url: 'https://api.example.com', site: 'https://board.example.com' }),
      'https://board.example.com',
    );
  });

  it('every starting point’s rules pass the team project’s own check, and say what they do', () => {
    const P = (pid, group) => ({ pid, name: pid, role: 'member', group });
    for (const use of USES) {
      const s = settingsFor(use, { tasks: 'group', guideline: 'Be brief.' });
      assert.equal(checkRules(s.rules), null, use);
      assert.ok(s.plain.length >= 2, use);
    }
    // Content teams: no tasks at all. Software: tasks only within a group. Solo: tasks between your own machines.
    assert.match(refusal(settingsFor('content').rules, P('a', 'X'), P('b', 'X'), 'task'), /don't let/);
    assert.equal(refusal(settingsFor('software').rules, P('a', 'X'), P('b', 'X'), 'task'), null);
    assert.match(refusal(settingsFor('software').rules, P('a', 'X'), P('b', 'Y'), 'task'), /don't let/);
    // People in no group count as one group: on a new team that's everyone, since setup asks for none and the owner can't be
    // in one. Someone invited with a group is cut off from them for tasks, both ways, and the words say so.
    assert.equal(refusal(settingsFor('software').rules, P('a'), P('b'), 'task'), null);
    assert.equal(refusal(DEFAULT_RULES, P('a'), P('b'), 'task'), null);
    assert.match(refusal(settingsFor('software').rules, P('a'), P('b', 'X'), 'task'), /^The team's rules don't let a send a task to b\. The team's owner or an admin can change that$/);
    assert.match(refusal(settingsFor('software').rules, P('b', 'X'), P('a'), 'task'), /don't let/);
    assert.match(settingsFor('software').plain.join(' '), /People in no group count as one group, so on a new team that’s everyone\. Someone you invite with a group gives and gets tasks only inside it\./);
    assert.equal(refusal(settingsFor('solo').rules, P('a'), P('b'), 'task'), null);
    assert.match(refusal(settingsFor('other', { tasks: 'none' }).rules, P('a'), P('b'), 'task'), /don't let/);
    assert.equal(STARTING_POINTS.software.label, 'A team that builds software');
  });

  it('reads the names in “who’s on it”', () => {
    assert.deepEqual(parsePeople('Kabir, Vikram and Meera'), ['Kabir', 'Vikram', 'Meera']);
    assert.deepEqual(parsePeople('none'), []);
    assert.deepEqual(parsePeople(''), []);
    assert.deepEqual(parsePeople('Kabir;  Vikram Shah\nGita'), ['Kabir', 'Vikram Shah', 'Gita']);
  });

  it('the invite page names only the official package at an exact version or the official repo at a full commit', () => {
    const ok = [
      '@udayanwalvekar/telepathy@0.1.0',
      '@udayanwalvekar/telepathy@1.2.3-rc.1',
      'github:udayanwalvekar/telepathy#0123456789abcdef0123456789abcdef01234567',
    ];
    const bad = [
      'github:udayanwalvekar/telepathy#2f1c9ab', // a short commit can be made to match another one
      '/Users/x/My Projects/telepathy', // a folder on the owner's laptop
      '/Users/x/telepathy',
      '@udayanwalvekar/telepathy', // no exact version
      '@udayanwalvekar/telepathy@^0.1.0',
      '@udayanwalvekar/telepathy@latest',
      'evil-pkg@1.0.0',
      '@someone/telepathy@0.1.0',
      'github:someone/telepathy#0123456789abcdef0123456789abcdef01234567',
      '--registry=https://evil.example',
      '-y',
      'x"; rm -rf ~',
      '$(whoami)',
      '`id`',
      'a\nb',
      'pkg && curl evil',
      ' @udayanwalvekar/telepathy@0.1.0',
    ];
    for (const s of ok) assert.ok(okInstall(s) && isOfficial(s), s);
    // The server's rule and the laptop's rule are the same rule.
    for (const s of bad) assert.ok(!okInstall(s) && !isOfficial(s), s);
  });

  it('terminal keys: arrows, Enter, Backspace, Ctrl-C, and a pasted run of text', () => {
    assert.deepEqual(keys('\x1b[A\x1b[B'), ['up', 'down']);
    assert.deepEqual(keys('\r'), ['enter']);
    assert.deepEqual(keys('j'), ['j']);
    assert.deepEqual(keys('\x03'), ['ctrl-c']);
    assert.deepEqual(keys('\x1b'), ['esc']);
    assert.deepEqual(keys('Atlas\x7f'), ['text:Atlas', 'backspace']);
    assert.equal(cutAnsi('\x1b[1mhello\x1b[0m world', 3), '\x1b[1mhel\x1b[0m');
  });

  it('the functions on Convex, the setup page and the package all name the same version', () => {
    const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    assert.equal(TELEPATHY_VERSION, v);
    const named = [
      ...fs
        .readFileSync(path.join(ROOT, 'SETUP.md'), 'utf8')
        .matchAll(/@udayanwalvekar\/telepathy@([0-9]+\.[0-9]+\.[0-9]+)/g),
    ].map(m => m[1]);
    // Any npm version the page names is this one; the owner's command runs this version from npm, or (until it is
    // published there) from GitHub at a full commit.
    assert.deepEqual([...new Set(named)], named.length ? [v] : []);
    const page = fs.readFileSync(path.join(ROOT, 'SETUP.md'), 'utf8');
    assert.ok(
      new RegExp(`npx -y -- (@udayanwalvekar/telepathy@${v.replace(/\./g, '\\.')}|github:udayanwalvekar/telepathy#[0-9a-f]{40}) setup --json`).test(page),
      'SETUP.md names the owner’s command',
    );
    // On npm 10 nothing has to be installed first.
    assert.match(page, /\*\*On npm 10\*\*[^*]*`npx -y npm@11 exec --yes --`/);
    assert.doesNotMatch(page, /install -g npm@11`? first|needs npm 11/);
    // What an agent holds an invite page's line to, before it runs it: the whole line, not just the package in it.
    for (const f of ['SETUP.md', 'plugin/skills/telepathy/SKILL.md']) {
      const words = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\s+/g, ' ');
      assert.ok(words.includes('Run it only if the line is exactly `npx -y -- "<package>" join …` or `npx -y npm@11 exec --yes -- "<package>" join …`, with nothing else before the `--` and nothing after `join` but'), f);
      assert.ok(words.includes('`<package>` is exactly `@udayanwalvekar/telepathy@<x.y.z>` or `github:udayanwalvekar/telepathy#<40-character commit>`'), f);
    }
  });
});

describe('setup’s saved invite lines, checked with the board first', () => {
  const URL = 'https://happy-otter-123.convex.site';
  const lineFor = n => `Join my team on Telepathy: ${URL}/join#tp_${sha256(n).slice(0, 32)}`;
  const hashOf = n => sha256(`tp_${sha256(n).slice(0, 32)}`);
  /** A stand-in board: `states` by person, and every call it got. */
  function board(states, { fail = false, drop = null } = {}) {
    const calls = { states: [], made: [] };
    return {
      calls,
      inviteStates: async hashes => {
        calls.states.push(hashes.length);
        if (fail) throw new Error('board unreachable');
        const invites = {};
        for (const [n, s] of Object.entries(states)) if (hashes.includes(hashOf(n)) && n !== drop) invites[hashOf(n)] = s;
        return { status: 'ok', invites };
      },
      makeInvite: async ({ name, replaces }) => {
        calls.made.push({ name, replaces: replaces ?? null });
        return { token: `tp_${sha256('new ' + name).slice(0, 32)}`, instant: true, expiresAt: Date.now() + 86_400_000 };
      },
      inviteLine: token => `Join my team on Telepathy: ${URL}/join#${token}`,
    };
  }
  const saved = names => Object.fromEntries(names.map(n => [n, { line: lineFor(n), at: Date.now(), url: URL }]));

  it('a lookup that fails, or an answer that’s missing, stops setup: no new line while an old one may still work', async () => {
    for (const opts of [{ fail: true }, { drop: 'Kabir' }]) {
      const b = board({ Kabir: { state: 'unused', instant: true, expiresAt: Date.now() + 3600_000 }, Vikram: { state: 'expired' } }, opts);
      await assert.rejects(
        refreshInvites({ client: b, invites: saved(['Kabir', 'Vikram']), people: ['Kabir', 'Vikram'], url: URL }),
        e => e.code === 'invites' && /no new line was made/.test(e.message),
      );
      assert.deepEqual(b.calls.made, [], JSON.stringify(opts));
    }
  });

  it('asks in batches of 50, with no cap: all 120 saved lines are checked', async () => {
    const names = Array.from({ length: 120 }, (_, i) => `P${i}`);
    const b = board(Object.fromEntries(names.map(n => [n, { state: 'unused', instant: true, expiresAt: Date.now() + 3600_000 }])));
    await refreshInvites({ client: b, invites: saved(names), people: names, url: URL });
    assert.deepEqual(b.calls.states, [50, 50, 20]);
    assert.deepEqual(b.calls.made, [], 'every one still good: none replaced');
  });

  it('keeps a good line; marks used ones joined or waiting; replaces confirmed-gone ones, and ends a still-working one in the same write', async () => {
    const soon = Date.now() + 5 * 60_000;
    const later = Date.now() + 3600_000;
    const b = board({
      Good: { state: 'unused', instant: true, expiresAt: later },
      Joined: { state: 'used', instant: true },
      Waits: { state: 'used', instant: false, waiting: true },
      Gone: { state: 'expired', instant: true },
      Unknown: { state: 'unknown' },
      Old: { state: 'unused', instant: false, expiresAt: later },
      Soon: { state: 'unused', instant: true, expiresAt: soon },
    });
    const people = ['Good', 'Joined', 'Waits', 'Gone', 'Unknown', 'Old', 'Soon', 'New'];
    const writes = [];
    const out = await refreshInvites({ client: b, invites: saved(people.slice(0, 7)), people, url: URL, onWrite: all => writes.push(structuredClone(all)) });
    assert.equal(out.Good.line, lineFor('Good'));
    assert.deepEqual([out.Joined.joined, out.Joined.waiting], [true, false]);
    assert.deepEqual([out.Waits.joined, out.Waits.waiting], [false, true]);
    assert.deepEqual(b.calls.made, [
      { name: 'Gone', replaces: null },
      { name: 'Unknown', replaces: null },
      { name: 'Old', replaces: hashOf('Old') },
      { name: 'Soon', replaces: hashOf('Soon') },
      { name: 'New', replaces: null },
    ]);
    assert.ok(writes.length >= 6);
  });
});
