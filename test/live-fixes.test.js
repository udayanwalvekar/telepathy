// What a stranger's install from the public page found (22 Dec 2026), each fixed and held here:
//   - the invite page told an agent to run join with no --json and never mentioned the joiner's two questions;
//   - a joiner's rerun with a new answer (--answers approve) said done and changed nothing;
//   - with npm's cache (or the home folder) behind a symlink, Telepathy couldn't tell where it came from, fell back to
//     the unpublished npm package, and failed to install after the invite was already used;
//   - owner setup said "your agent answers by itself" but asks no folders, so it reads nothing;
//   - with --json, setup never opened the board, though the page says the board opens in your browser;
//   - a note whose text starts with dashes (a pasted private key) was read as a flag, and --json with it.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConvexClient } from 'convex/browser';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import * as install from '../src/setup/install.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { waitFor } from './convex-helpers.js';
import { ROOT, joinAllowing, person } from './sandbox.js';

// Taken from the module object, so each test here can run (and fail) on its own against an older copy.
const { PKG, sourceSpec } = install;
const cannotInstall = (...a) => install.cannotInstall(...a);
const lockEntry = (...a) => install.lockEntry(...a);
const READS_NOTHING =
  'Your agent reads nothing yet, so teammates’ questions wait for you. To let it answer, add the folders it may read: telepathy locks folders add <folder>, or ask your agent.';
const COMMIT = '9f5dbc1ad274647b8ae5857c17aa95f2f25e0b7d';
const GH = `github:udayanwalvekar/telepathy#${COMMIT}`;

/** A folder laid out the way npx leaves one, reached through a symlink: <tmp>/link -> <tmp>/real. */
function npxFolder({ lockKey, deps } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-npx-')));
  const dir = path.join(tmp, 'real', '_npx', 'a1b2c3');
  const root = path.join(dir, 'node_modules', ...PKG.name.split('/'));
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(path.join(tmp, 'real'), path.join(tmp, 'link'));
  const entry = { version: PKG.version, resolved: `git+ssh://git@github.com/udayanwalvekar/telepathy.git#${COMMIT}` };
  fs.writeFileSync(
    path.join(dir, 'node_modules', '.package-lock.json'),
    JSON.stringify({ packages: lockKey ? { [lockKey]: entry } : {} }),
  );
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps ?? {} }));
  return { tmp, root };
}

describe('where this copy came from, with npm’s cache behind a symlink', () => {
  const saved = process.env.TELEPATHY_SOURCE;
  before(() => delete process.env.TELEPATHY_SOURCE);
  after(() => {
    if (saved !== undefined) process.env.TELEPATHY_SOURCE = saved;
  });

  it('finds its lock entry under the path npm wrote through the real folder (npm 11 does that), not the unpublished package', () => {
    // What npm 11 wrote on a laptop whose cache was a symlink (seen 22 Dec): the key goes through the real folder.
    const { tmp, root } = npxFolder({ lockKey: `../../../real/_npx/a1b2c3/node_modules/${PKG.name}` });
    try {
      assert.equal(sourceSpec(undefined, root), GH);
      // Reached through the symlink itself, the same.
      assert.equal(sourceSpec(undefined, root.replace(`${path.sep}real${path.sep}`, `${path.sep}link${path.sep}`)), GH);
      assert.equal(lockEntry({ [`../../../real/_npx/a1b2c3/node_modules/${PKG.name}`]: { resolved: 'x' } }, root)?.resolved, 'x');
      // Another package's entry of the same name somewhere else isn't taken for this one.
      assert.equal(lockEntry({ [`../../other/node_modules/${PKG.name}`]: { resolved: 'x' } }, root), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('the usual key still works', () => {
    const { tmp, root } = npxFolder({ lockKey: `node_modules/${PKG.name}` });
    try {
      assert.equal(sourceSpec(undefined, root), GH);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('with no lock entry at all, it takes what npx was asked to run (official only), before the unpublished package', () => {
    const { tmp, root } = npxFolder({ deps: { [PKG.name]: GH } });
    try {
      assert.equal(sourceSpec(undefined, root), GH);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const other = npxFolder({ deps: { [PKG.name]: 'github:someone-else/telepathy#main' } });
    try {
      assert.equal(sourceSpec(undefined, other.root), `${PKG.name}@${PKG.version}`);
    } finally {
      fs.rmSync(other.tmp, { recursive: true, force: true });
    }
  });

  it('says whether a source can install before anything is used: npm’s registry asked, a folder checked, GitHub taken', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-home-'));
    try {
      const missing = () => ({ ok: false, why: 'npm’s registry doesn’t have it' });
      const there = () => ({ ok: true });
      assert.equal(cannotInstall(home, `${PKG.name}@9.9.9`, { view: missing }), 'npm’s registry doesn’t have it');
      assert.equal(cannotInstall(home, `${PKG.name}@9.9.9`, { view: there }), null);
      assert.equal(cannotInstall(home, path.join(home, 'nope')), 'there’s nothing there');
      assert.equal(cannotInstall(home, ROOT), null);
      assert.equal(cannotInstall(home, GH, { view: missing }), null);
      // Already installed from there: nothing to ask.
      const app = path.join(home, 'app');
      fs.mkdirSync(path.join(app, 'node_modules', ...PKG.name.split('/')), { recursive: true });
      fs.writeFileSync(path.join(app, 'node_modules', ...PKG.name.split('/'), 'package.json'), JSON.stringify({ version: '9.9.9' }));
      fs.writeFileSync(path.join(app, 'telepathy-source.json'), JSON.stringify({ spec: `${PKG.name}@9.9.9`, version: '9.9.9' }));
      assert.equal(cannotInstall(home, `${PKG.name}@9.9.9`, { view: missing }), null);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('a note that starts with dashes is text, not a flag', () => {
  it('a pasted private key with --json gets JSON back (on a laptop with no team: the not-joined answer)', async () => {
    const p = person('dashes');
    try {
      const r = await p.run(['send', 'Kabir', '-----BEGIN PRIVATE KEY----- MIIEv -----END PRIVATE KEY-----', '--json']);
      assert.equal(r.code, 1);
      assert.equal(r.json?.code, 'not-joined', r.stdout + r.stderr);
    } finally {
      p.cleanup();
    }
  });
});

const skip = !backendBinary() && 'no Convex backend binary cached';

describe('the stranger’s install, on a fresh board', { skip }, () => {
  let backend, owner, kabir, riya;
  let lines = {};

  before(async () => {
    backend = await freshBackend();
    owner = person('owner');
    kabir = person('kabir');
    riya = person('riya');
    fs.mkdirSync(path.join(kabir.home, 'Projects', 'checkout'), { recursive: true });
  });
  after(async () => {
    for (const p of [owner, kabir, riya]) p?.cleanup();
    await backend?.stop();
  });

  it('setup run by an agent (--json) opens the board in the browser, and says it reads nothing until folders are added', async () => {
    const run = owner.run(
      [
        'setup', '--json', '--team', 'Chai Labs', '--use', 'software', '--people', 'Kabir, Riya', '--answers', 'send',
        '--name', 'Meera', '--convex-url', backend.url, '--convex-admin-key', backend.adminKey,
        '--source', ROOT, '--team-source', '@udayanwalvekar/telepathy@9.9.9',
      ],
      { extraEnv: { TELEPATHY_NO_OPEN: '0', TELEPATHY_BOARD_WAIT_MS: '60000' } },
    );
    // The browser (here: the stub `open`, then a session that uses the link) gets the link and opens the board.
    const opened = path.join(owner.root, 'opened.txt');
    await waitFor(() => fs.existsSync(opened), 200_000);
    const link = fs.readFileSync(opened, 'utf8').trim();
    assert.match(link, /\/board#t=/);
    const convex = new ConvexClient(backend.url, { unsavedChangesWarning: false });
    try {
      const browser = new BoardSession(convex, await newBrowserKey());
      assert.equal((await browser.redeem(tokenFrom(new URL(link).hash), 'Test browser')).status, 'active');
    } finally {
      await convex.close();
    }
    const r = await run;
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(r.json.board.opened, true);
    assert.equal(r.json.board.approved, true);
    assert.ok(r.json.tell_person.includes('Your board is open in your browser.'), JSON.stringify(r.json.tell_person));
    assert.ok(!JSON.stringify(r.json.tell_person).includes('/board#t='), 'a used link isn’t handed out');
    // Four questions, no folders: it says so, with the command, instead of "answers by itself".
    assert.deepEqual(r.json.folders, []);
    assert.ok(r.json.tell_person.includes(READS_NOTHING), JSON.stringify(r.json.tell_person));
    const said = r.stderr.replace(/\s+/g, ' ');
    assert.match(said, /Once it has folders to read, your agent answers teammates by itself/);
    assert.doesNotMatch(said, /· Your agent answers teammates by itself/);
    lines = Object.fromEntries(r.json.invites.map(i => [i.name, i.line]));
  });

  it('a rerun of setup --json doesn’t open the board again once a browser has it', async () => {
    const r = await owner.run(['setup', '--json'], { extraEnv: { TELEPATHY_NO_OPEN: '0', TELEPATHY_BOARD_WAIT_MS: '1000' } });
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(owner.root, 'opened.txt'), 'utf8').trim().split('\n').length, 1);
  });

  it('the invite page asks the agent to put the two questions to the person, and to run join with --json', async () => {
    const text = await (await fetch(`${backend.site}/join`)).text();
    assert.match(text, /ask the person two questions, in plain words/);
    assert.match(text, /Which folders may your agent read to answer teammates' questions\?/);
    assert.match(text, /answer by itself \(you see each answer after\), or only after you approve each answer\?/);
    assert.ok(
      text.includes('join "<the whole line>" --json --folders "<~/a,~/b>" --answers <send|approve>'),
      text,
    );
    assert.match(text, /--no-folders/);
    assert.match(text, /needs-answer/);
    assert.equal(text.split('\n').filter(l => /^\s+npx /.test(l)).length, 1);
  });

  it('a join that couldn’t install stops before the invite is used, and the same invite works after', async () => {
    const bad = await kabir.run(['join', lines.Kabir, '--json', '--folders', '~/Projects/checkout', '--answers', 'send', '--source', path.join(kabir.root, 'nothing-here')]);
    assert.equal(bad.json?.status, 'error', bad.stdout + bad.stderr);
    assert.equal(bad.json.code, 'source');
    assert.match(bad.json.message, /hasn’t joined and the invite still works/);
    assert.ok(!fs.existsSync(path.join(kabir.tp, 'identity.json')), 'no key made, nothing joined');
    const people = await owner.installed(['people', '--json']);
    assert.deepEqual(people.json.people.map(p => p.name), ['Meera']);
    const ok = await joinAllowing(kabir.run.bind(kabir), ['join', lines.Kabir, '--json', '--folders', '~/Projects/checkout', '--answers', 'send', '--source', ROOT]);
    assert.equal(ok.json?.status, 'done', ok.stdout + ok.stderr);
    assert.equal(ok.json.answers, 'send');
  });

  it('running join again with another answer applies it and says so; with none, nothing changes', async () => {
    const locks = () => JSON.parse(fs.readFileSync(path.join(kabir.tp, 'locks.json'), 'utf8'));
    let r = await kabir.run(['join', '--json', '--answers', 'approve']);
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(r.json.answers, 'approve');
    assert.equal(locks().mode, 'approve');
    assert.ok(r.json.tell_person.includes('Changed: your agent now answers only after you approve each answer.'), JSON.stringify(r.json.tell_person));
    r = await kabir.run(['join', '--json', '--no-folders']);
    assert.deepEqual(r.json.folders, []);
    assert.deepEqual(locks().folders, []);
    assert.ok(r.json.tell_person.includes('Changed: your agent may now read no folders.'), JSON.stringify(r.json.tell_person));
    assert.ok(r.json.tell_person.includes(READS_NOTHING));
    // The same answer again, or none: nothing changes, nothing said.
    r = await kabir.run(['join', '--json', '--answers', 'approve']);
    assert.ok(!r.json.tell_person.some(t => /^(Changed|Kept)/.test(t)), JSON.stringify(r.json.tell_person));
    r = await kabir.run(['join', '--json']);
    assert.equal(r.json.answers, 'approve');
    // Changed since with telepathy locks: the same line pasted again keeps that, and says how to change it.
    assert.equal((await kabir.installed(['locks', 'mode', 'send'])).code, 0);
    r = await kabir.run(['join', '--json', '--answers', 'approve']);
    assert.equal(locks().mode, 'send');
    assert.equal(r.json.answers, 'send');
    assert.ok(
      r.json.tell_person.includes('Kept what you set since: your agent answers by itself, and you see each answer after. To change it: telepathy locks mode approve.'),
      JSON.stringify(r.json.tell_person),
    );
  });

  it('a refused answer is asked again, also the second time it’s given: never kept, never "done"', async () => {
    const locks = () => JSON.parse(fs.readFileSync(path.join(kabir.tp, 'locks.json'), 'utf8'));
    const before = locks();
    for (let i = 0; i < 2; i++) {
      const r = await kabir.run(['join', '--json', '--answers', 'yes']);
      assert.equal(r.json?.status, 'needs-answer', `run ${i + 1}: ${r.stdout}${r.stderr}`);
      assert.equal(r.json.question.id, 'answers');
      assert.match(r.json.question.problem, /isn’t one of the choices/);
    }
    for (let i = 0; i < 2; i++) {
      const r = await kabir.run(['join', '--json', '--folders', '~/Projects/nowhere']);
      assert.equal(r.json?.status, 'needs-answer', `run ${i + 1}: ${r.stdout}${r.stderr}`);
      assert.equal(r.json.question.id, 'folders');
    }
    assert.deepEqual(locks(), before);
    const st = JSON.parse(fs.readFileSync(path.join(kabir.tp, 'join.json'), 'utf8'));
    assert.notEqual(st.given.answers, 'yes');
    assert.notEqual(st.given.folders, '~/Projects/nowhere');
  });

  it('a pasted private key is refused as a secret, in JSON', async () => {
    const r = await kabir.installed(['send', 'Meera', '-----BEGIN PRIVATE KEY----- MIIEvQIBADANBgkqhkiG9w0BAQEFAASC -----END PRIVATE KEY-----', '--json']);
    assert.equal(r.json?.code, 'secret', r.stdout + r.stderr);
  });

  it('own Convex server with no admin key: the question names one flag, and the line to run makes sense', async () => {
    const r = await riya.run(['setup', '--json', '--team', 'T', '--use', 'solo', '--answers', 'send', '--name', 'Riya', '--convex-url', backend.url, '--source', ROOT, '--team-source', '@udayanwalvekar/telepathy@9.9.9']);
    assert.equal(r.json?.status, 'needs-answer', r.stdout + r.stderr);
    assert.equal(r.json.question.flag, '--convex-admin-key');
    assert.match(r.json.then, /run the same command again with --convex-admin-key "<their answer>"/);
    assert.match(r.json.question.hint, /TELEPATHY_CONVEX_ADMIN_KEY/);
  });
});
