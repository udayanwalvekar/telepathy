// Telepathy beside ccd (src/ccd.js): used by itself when it's here with an account, never missed when it isn't, and
// however it fails, the next login is used and nobody hears about it. Stand-ins for ccd and Claude Code in throwaway
// HOMEs: nothing here can reach the accounts of whoever runs the tests.
import './no-keychain.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOST_ACCOUNTS, PASS_OVER_MS, PassedOver, accountIn, accountStopped, ccdAccounts, ccdEnv, findCcd, isCcd, lookForCcd, namedCcd, namedCcdSoon, throughCcd } from '../src/ccd.js';

const made = [];
const tmp = (p = 'tp-ccd-') => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  made.push(d);
  return d;
};
after(() => made.forEach(d => fs.rmSync(d, { recursive: true, force: true })));

/** A HOME with ccd in it: `accounts` added, and a program that answers `ccd version` with `says`. */
function home({ accounts = ['work', 'mine'], says = 'echo "ccd 1.15.0"', at = '.local/bin' } = {}) {
  const h = tmp();
  const put = (words, dir = at) => {
    const f = path.join(h, dir, 'ccd');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `#!/bin/sh\necho "$@" >> "${h}/asked"\n${words}\n`, { mode: 0o755 });
    return f;
  };
  const config = accounts => {
    fs.mkdirSync(path.join(h, '.config', 'ccd'), { recursive: true });
    fs.writeFileSync(path.join(h, '.config', 'ccd', 'config.json'), typeof accounts === 'string' ? accounts : JSON.stringify({ accounts: accounts.map(key => ({ key, plan: 200 })) }));
  };
  const file = says === null ? null : put(says);
  if (accounts) config(accounts);
  const asked = () => (fs.existsSync(path.join(h, 'asked')) ? fs.readFileSync(path.join(h, 'asked'), 'utf8').trim().split('\n') : []);
  return { h, file, put, config, asked, env: { HOME: h, PATH: '/usr/bin:/bin' } };
}

describe('finding ccd', () => {
  it('here with an account and new enough: its full path, also when the PATH is short, asked its version once', () => {
    const l = home();
    assert.equal(findCcd(l.env), l.file);
    assert.equal(findCcd(l.env), l.file);
    assert.deepEqual(l.asked(), ['version'], 'nothing else is ever asked of it, so an old one can’t take a word for a chat');
  });

  it('anything else counts as no ccd', () => {
    const cases = {
      'not here': { says: null },
      'never set up': { accounts: null },
      'no account added': { accounts: [] },
      'settings that can’t be read': { accounts: '{"accounts": [' },
      'settings of another shape': { accounts: '{"accounts": {"key": "x"}}' },
      'too old for a locked run': { says: 'echo "ccd 1.14.9"' },
      'another program called ccd': { says: 'echo "ccd: changed to $1"' },
      'one that fails': { says: 'echo "ccd 1.15.0"; exit 1' },
      'one that says nothing': { says: 'true' },
    };
    for (const [what, how] of Object.entries(cases)) assert.equal(findCcd(home(how).env), null, what);
  });

  it('how old it is comes from what it says, never its name or place', () => {
    for (const [v, ok] of [['1.15.0', true], ['1.15.12', true], ['1.16.0', true], ['2.0.0', true], ['1.9.9', false], ['0.99.0', false]])
      assert.equal(findCcd(home({ says: `echo "ccd ${v}"` }).env) !== null, ok, v);
  });

  it('an old one first on the PATH doesn’t hide the new one where ccd installs itself', () => {
    const l = home();
    l.put('echo "ccd 1.4.2"', 'bin');
    assert.equal(findCcd({ ...l.env, PATH: `${l.h}/bin:/usr/bin` }), l.file);
  });

  it('an update, a removal and an account added later are seen at the next look', () => {
    const l = home({ says: 'echo "ccd 1.14.1"', accounts: [] });
    assert.equal(findCcd(l.env), null);
    l.config(['mine']);
    assert.equal(findCcd(l.env), null, 'still the old one');
    l.put('echo "ccd 1.15.0" # updated');
    assert.equal(findCcd(l.env), l.file);
    l.config([]);
    assert.equal(findCcd(l.env), null, 'its last account was removed');
    l.config(['mine']);
    fs.rmSync(l.file);
    assert.equal(findCcd(l.env), null, 'ccd was uninstalled');
  });

  it('one that hangs is given its time once, holds nothing up in the helper, and is asked again a minute later', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const l = home({ says: 'exec sleep 30' });
    assert.equal(findCcd(l.env, { ms: 400 }), null);
    const real = performance.now();
    assert.equal(findCcd(l.env), null);
    assert.ok(performance.now() - real < 300, 'not asked again at once');
    // The laptop was only busy: a minute later it answers.
    fs.writeFileSync(path.join(l.h, 'now'), '');
    const slow = home({ says: 'h=$(dirname "$0"); [ -f "$h/now" ] || exec sleep 30; echo "ccd 1.15.0"' });
    let ticks = 0;
    const tick = setInterval(() => ticks++, 20);
    assert.equal(await lookForCcd(slow.env, { ms: 600 }), null);
    clearInterval(tick);
    assert.ok(ticks > 5, 'everything else went on meanwhile');
    fs.writeFileSync(path.join(path.dirname(slow.file), 'now'), '');
    assert.equal(findCcd(slow.env), null);
    t.mock.timers.tick(61_000);
    assert.equal(findCcd(slow.env), slow.file);
  });

  it('a relative PATH entry or a project’s own folder never supplies it', () => {
    const l = home({ says: null });
    l.put('echo "ccd 1.15.0"', 'node_modules/.bin');
    assert.equal(findCcd({ ...l.env, PATH: `node_modules/.bin:.:${l.h}/node_modules/.bin` }), null);
  });

  it('settings moved with a variable of a chat’s aren’t looked at: the helper, which starts the runs, doesn’t have it', () => {
    const l = home();
    const elsewhere = tmp();
    for (const env of [{ ...l.env, CCD_HOME: elsewhere }, { ...l.env, XDG_CONFIG_HOME: elsewhere }]) {
      assert.equal(findCcd(env), l.file);
      assert.equal(ccdEnv(env).CCD_HOME, path.join(l.h, '.config', 'ccd'));
    }
  });

  it('one the person named is started by its full path, and only when it says it’s new enough', async () => {
    const both = async (command, env) => {
      const now = namedCcd(command, env);
      assert.deepEqual(await namedCcdSoon(command, env), now, 'the helper hears the same');
      return now;
    };
    const l = home({ accounts: null });
    assert.deepEqual(await both(['ccd', '200'], l.env), { words: [l.file, '200'] }, 'also when it isn’t on a short PATH');
    assert.match((await both(['ccd'], home({ says: 'echo "ccd 1.14.1"' }).env)).problem, /^ccd 1\.14\.1 is too old for this\. Run `ccd update` once, then your agent can answer$/);
    for (const says of ['exit 1', 'echo hello', 'true']) assert.match((await both(['ccd'], home({ says }).env)).problem, /didn’t say which version/, says);
    assert.match((await both(['ccd'], home({ says: null }).env)).problem, /isn’t on this laptop/);
  });

  it('a test never finds the ccd of whoever runs it', () => {
    assert.equal(findCcd({ HOME: os.userInfo().homedir, PATH: process.env.PATH }), null);
  });
});

describe('asking ccd', () => {
  it('always with our words only, this laptop’s own login passed over, and nothing left running', () => {
    assert.deepEqual(ccdEnv({ HOME: '/h' }, ['work', 'work']), { CCD_HOME: '/h/.config/ccd', CCD_SKIP: 'main,work', CCD_PLAIN: '1', CCD_SELF_UPDATE: '0' });
    assert.deepEqual([isCcd(['ccd']), isCcd(['/x/bin/ccd', '200']), isCcd(['claude']), isCcd([])], [true, true, false, false]);
  });

  it('the account is read from ccd’s own line only', () => {
    assert.equal(accountIn('ccd: using Mine ($200)\nccd-account=mine\n'), 'mine');
    assert.equal(accountIn('ccd: no account has room. Nothing started.\n'), null);
    assert.equal(accountIn('it said ccd-account=mine somewhere\n'), null);
    assert.equal(accountIn('ccd-account=mine\nccd-account=other\n'), 'mine', 'its first line: nothing Claude Code prints later');
  });

  it('an account that can’t go on is told from an answer that only talks about limits', () => {
    const says = (result, is_error = true) => accountStopped({ is_error, result });
    for (const s of ['You’ve hit your weekly limit · resets Dec 7 at 9:30am', "You've hit your Opus limit", 'Not logged in · Please run /login', 'Your organization has disabled Claude subscription access for Claude Code', 'OAuth token has expired', 'You’re out of extra usage · resets 3pm', 'Your org is out of usage · contact your admin', 'Your organization is out of usage credits for Claude Code', 'Credit balance is too low', 'Fable 5 requires usage credits', 'Failed to authenticate: OAuth token revoked.', 'Failed to authenticate. API Error: 401 OAuth access token is invalid.']) assert.ok(says(s), s);
    assert.ok(!says('The API limit is in limits.md: You’ve hit your weekly limit is its message.', false));
    assert.ok(!says('Overloaded'));
    assert.ok(!accountStopped(null));
  });

  const run = (account, result, more = {}) => ({ stderr: account ? `ccd-account=${account}\n` : 'ccd: nothing\n', init: account ? {} : null, wrong: [], result, code: 0, killed: null, ...more });
  const full = { is_error: true, result: 'You’ve hit your weekly limit' };
  const good = { is_error: false, result: 'Thursday.' };
  /** throughCcd over scripted tries; says what each was started with. */
  const go = async (tries, { over = new PassedOver(), signal, timeoutMs = 180_000 } = {}) => {
    const skips = [];
    const r = await throughCcd({ env: { HOME: '/h' }, over, signal, timeoutMs, start: async extra => (skips.push(extra.CCD_SKIP), tries[skips.length - 1]) });
    return { ...r, skips, over };
  };

  it('an account used up halfway: the next one answers, and the used-up one rests for an hour', async () => {
    const r = await go([run('a', full), run('b', good)]);
    assert.deepEqual([r.out.result, r.account, r.skips], [good, 'b', ['main', 'main,a']]);
    assert.deepEqual([r.over.list(), r.over.list(Date.now() + PASS_OVER_MS + 1)], [['a'], []]);
  });

  it('no room anywhere, ccd broken or killed for being slow: nothing from ccd, so the next login is up', async () => {
    for (const none of [run(null, null, { code: 75 }), run(null, null, { code: 1 }), run(null, null, { code: null, killed: 'too slow to start' }), run(null, null, { wrong: ['couldn’t start ccd'] })])
      assert.equal((await go([none])).out, null);
    assert.equal((await go([run('a', full), run(null, null, { code: 75 })])).out, null);
  });

  it('it stops trying after a few accounts, or when time is nearly up', async () => {
    const r = await go(['a', 'b', 'c', 'd', 'e'].map(a => run(a, full)));
    assert.deepEqual([r.out, r.skips.length], [null, MOST_ACCOUNTS]);
    const late = await go([run('a', full), run('b', good)], { timeoutMs: 10 });
    assert.deepEqual([late.out, late.skips.length], [null, 1]);
  });

  it('a run that was stopped, or whose locks didn’t hold, is never tried again', async () => {
    const stop = new AbortController();
    stop.abort('your locks changed');
    assert.equal((await go([run('a', full), run('b', good)], { signal: stop.signal })).skips.length, 1);
    const loose = await go([run('a', full, { wrong: ['tools: Bash'] }), run('b', good)]);
    assert.deepEqual([loose.skips.length, loose.out.wrong], [1, ['tools: Bash']]);
  });

  it('any other error is the answer’s own: it isn’t taken for a used-up account', async () => {
    const r = await go([run('a', { is_error: true, result: 'Overloaded' }), run('b', good)]);
    assert.deepEqual([r.account, r.skips.length, r.over.list()], ['a', 1, []]);
  });
});
