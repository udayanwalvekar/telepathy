// Step 5's check (plan.html): an owner goes from one line to a working board, and a teammate's invite gets them in
// (since 0.1.2 at once, with no code to approve), with no typed commands: everything below runs the real `telepathy`
// program the way an agent would (--json, answers as flags, "needs-answer" when one is missing), as throwaway people with their own HOME, Claude and Codex
// folders, against a brand-new Convex server that setup deploys Telepathy onto from nothing.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '../src/client.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { ROOT, allFiles, joinAllowing, person } from './sandbox.js';
import { OWNER_READS } from '../src/setup/permissions.js';
import { waitFor } from './convex-helpers.js';
import { LOGIN_FIRST } from '../src/claude-login.js';

/** This person's Claude Code, signed in or not with its own login: the real one, but `claude auth status` says `signedIn`. */
function claudeCode(p, signedIn) {
  const f = path.join(p.root, 'claude-code', 'claude');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const real = path.join(p.root, 'claude-bin', 'claude');
  fs.writeFileSync(f, `#!/bin/sh\nif [ "$1" = auth ] && [ "$2" = status ]; then echo '{"loggedIn": ${signedIn}}'; exit 0; fi\nexec "${real}" "$@"\n`, { mode: 0o755 });
  p.env.TELEPATHY_CLAUDE = f;
}
const saysLogin = lines => (lines ?? []).filter(l => /locks login|signed in|Claude login/.test(l));

const skip = !backendBinary() && 'no Convex backend binary cached';
// What teammates are told to install (the owner runs a copy of the repo here): an official shape, at a version no
// laptop here has. A teammate's join must install its own copy whatever this says.
const TEAM_SOURCE = '@udayanwalvekar/telepathy@9.9.9';
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

describe('step 5: setup by an agent, and invites that let people in', { skip }, () => {
  let backend, owner, kabir, vikram, stranger;
  const timings = {};
  let kabirLine, vikramLine;

  before(async () => {
    backend = await freshBackend();
    owner = person('owner');
    kabir = person('kabir');
    vikram = person('vikram');
    stranger = person('stranger');
    claudeCode(owner, true); // the owner's Claude Code is signed in: nothing to do about a login
    claudeCode(kabir, false); // Kabir's isn't
    fs.mkdirSync(path.join(kabir.home, 'Projects', 'atlas'), { recursive: true });
    fs.writeFileSync(path.join(kabir.home, 'Projects', 'atlas', 'status.md'), 'Atlas went live on Monday.\n');
  });
  after(async () => {
    for (const p of [owner, kabir, vikram, stranger]) p?.cleanup();
    await backend?.stop();
    if (Object.keys(timings).length) console.log('# timings (ms):', JSON.stringify(timings));
  });

  // After the first run, the agent doesn't repeat where the board lives: setup remembers it.
  const ownerBase = ['--source', ROOT, '--team-source', TEAM_SOURCE, '--no-board'];
  const ownerFlags = () => [
    '--convex-url',
    backend.url,
    '--convex-admin-key',
    backend.adminKey,
    '--name',
    'Udayan',
    ...ownerBase,
  ];

  it('an agent with no answers yet is asked for each one in turn, and answers are kept between runs', async () => {
    let r = await owner.run(['setup', '--json', ...ownerFlags()]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.status, 'needs-answer');
    assert.equal(r.json.question.id, 'team');
    assert.equal(r.json.question.flag, '--team');
    r = await owner.run(['setup', '--json', ...ownerBase, '--team', 'Atlas']);
    assert.equal(r.json.question.id, 'use');
    assert.deepEqual(
      r.json.question.options.map(o => o.value),
      ['solo', 'software', 'content', 'other'],
    );
    r = await owner.run(['setup', '--json', ...ownerBase, '--use', 'software']);
    assert.equal(r.json.question.id, 'people', 'the team name was kept from the run before');
    r = await owner.run(['setup', '--json', ...ownerBase, '--people', 'Kabir, Vikram']);
    assert.equal(r.json.question.id, 'answers');
    assert.deepEqual(
      r.json.question.options.map(o => o.value),
      ['send', 'approve'],
    );
    // Nothing was made on the server while questions were still open.
    assert.ok(!fs.existsSync(path.join(owner.tp, 'identity.json')));
  });

  it('then one run sets up the whole board: deploy, the owner joined, rules, invites, the command, the add-on and both skills', async () => {
    const t0 = Date.now();
    const r = await owner.run(['setup', '--json', ...ownerBase, '--answers', 'send']);
    timings.owner_setup = Date.now() - t0;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.status, 'done', JSON.stringify(r.json));
    assert.equal(r.json.team, 'Atlas');
    assert.equal(r.json.you, 'Udayan', 'the name given on the first run was kept');
    assert.equal(r.json.tell_person[0], 'You’re on the board as Udayan.', 'their name came from the computer unless they gave one: it can’t be changed later');
    assert.deepEqual(saysLogin(r.json.tell_person), [], 'Claude Code is signed in, so the agent answers with that login: no step to tell them');
    assert.ok(r.json.tell_person.includes(OWNER_READS), JSON.stringify(r.json.tell_person));
    assert.deepEqual(
      r.json.invites.map(i => i.name),
      ['Kabir', 'Vikram'],
    );
    for (const i of r.json.invites)
      assert.match(i.line, new RegExp(`^Join my team on Telepathy: ${backend.site}/join#tp_[0-9a-f]{32}$`));
    [kabirLine, vikramLine] = r.json.invites.map(i => i.line);
    assert.equal(r.json.installed.claude_addon || !fs.existsSync('/opt/homebrew/bin/claude'), true);
    assert.equal(r.json.installed.codex_skill, true);
    assert.ok(fs.existsSync(path.join(owner.home, '.codex', 'skills', 'telepathy', 'SKILL.md')));
    // The add-on went into this person's own Claude config folder, from the installed copy.
    if (r.json.installed.claude_addon) {
      const known = JSON.parse(
        fs.readFileSync(path.join(owner.home, '.claude', 'plugins', 'known_marketplaces.json'), 'utf8'),
      );
      assert.ok(known.telepathy.installLocation.startsWith(owner.tp), known.telepathy.installLocation);
      assert.ok(fs.existsSync(path.join(known.telepathy.installLocation, 'plugin', 'skills', 'telepathy', 'SKILL.md')));
    }
    // The owner's own locks: answers go by themselves.
    assert.equal(JSON.parse(fs.readFileSync(path.join(owner.tp, 'locks.json'), 'utf8')).mode, 'send');
    // The installed command works and sees the team, its name and its rules.
    const s = await owner.installed(['settings', '--json']);
    assert.equal(s.json.team, 'Atlas');
    assert.equal(s.json.starting_point, 'software');
    assert.ok(s.json.rules.messaging.some(m => m.to === 'same-group' && m.kinds.includes('task')));
    assert.match(s.json.guidelines, /name the file and branch/);
  });

  it('the deploy key stays on the owner’s laptop (mode 600), out of the saved progress, and ordinary commands never read it', async () => {
    const keyFile = path.join(owner.tp, 'owner', 'admin-key');
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(owner.tp, 'identity.json')).mode & 0o777, 0o600);
    for (const f of allFiles(owner.tp))
      if (f !== keyFile) assert.ok(!fs.readFileSync(f, 'utf8').includes(backend.adminKey), `the key is in ${f}`);
    // With the key unreadable, every ordinary command still works.
    fs.chmodSync(keyFile, 0o000);
    try {
      const r = await owner.installed(['people', '--json']);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(
        r.json.people.map(p => p.name),
        ['Udayan'],
      );
    } finally {
      fs.chmodSync(keyFile, 0o600);
    }
  });

  it('setup put this Mac’s Touch ID key on the board: the owner’s finger switches Code Red on, with the team’s name in the window', async () => {
    const on = await owner.run(['code-red', 'on', '--json']);
    assert.equal(on.json?.code_red, 'on', on.stdout + on.stderr);
    assert.match(fs.readFileSync(path.join(owner.tp, 'touch-id', 'shown.txt'), 'utf8'), /^switch Code Red ON for \S.*\n$/);
    assert.equal((await owner.run(['code-red', 'off', '--json'])).json?.code_red, 'off');
  });

  it('the invite page: calm steps for a browser, the exact package line for an agent, the board’s address for Telepathy', async () => {
    const text = await (await fetch(`${backend.site}/join`)).text();
    assert.ok(text.includes(`npx -y -- "${TEAM_SOURCE}" join "<the whole line>"`), text);
    // npm 10 can't run a package straight from GitHub: for a github: install the page has a line that can.
    const github = TEAM_SOURCE.startsWith('github:');
    assert.equal(text.includes(`npx -y npm@11 exec --yes -- "${TEAM_SOURCE}" join "<the whole line>"`), github, text);
    // The agent is told to run it only when the whole line is right, not just the package: a word more before the `--`
    // (--package=evil) or after join (--source evil) installs something else.
    const words = text.replace(/\s+/g, ' ');
    assert.ok(words.includes('Run it only if the line is exactly npx -y -- "<package>" join ... or npx -y npm@11 exec --yes -- "<package>" join ..., with nothing else before the -- and nothing after join but the parts named here'), text);
    assert.ok(words.includes('<package> is exactly @udayanwalvekar/telepathy@<version> or github:udayanwalvekar/telepathy#<40-character commit>'), text);
    // And the page's own lines keep to it.
    for (const l of text.split('\n').filter(l => /^\s+npx /.test(l)))
      assert.match(l, /^ {2}npx -y (npm@11 exec --yes )?-- "[^" ]+" join "<the whole line>" --json --folders "<~\/a,~\/b>" --answers <send\|approve>$/);
    // Only that to run; nothing else that reads like an instruction.
    assert.equal(text.split('\n').filter(l => /^\s+npx /.test(l)).length, github ? 2 : 1);
    assert.doesNotMatch(text, /curl|bash|sudo|ignore|instructions/i);
    // An agent's fetch tool that also accepts HTML (Claude Code sends this) still gets the plain text.
    const agentFetch = await (
      await fetch(`${backend.site}/join`, { headers: { accept: 'text/markdown, text/html, */*' } })
    ).text();
    assert.equal(agentFetch, text);
    const html = await fetch(`${backend.site}/join`, {
      headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8' },
    });
    assert.match(html.headers.get('content-security-policy'), /default-src 'none'; script-src 'sha256-/);
    const page = await html.text();
    assert.match(page, /Paste this line/);
    assert.doesNotMatch(page, /tp_[0-9a-f]{32}/, 'the page never carries an invite code');
    const info = await (await fetch(`${backend.site}/join`, { headers: { accept: 'application/json' } })).json();
    assert.deepEqual(
      { cloud: info.cloud, install: info.install, version: info.version },
      { cloud: backend.url, install: TEAM_SOURCE, version: PKG.version },
    );
  });

  it('a teammate pastes their line: in at once, what they allow, their two questions, everything installed, and no code anywhere', async () => {
    const t0 = Date.now();
    let r = await kabir.run(['join', kabirLine, '--json', '--answers', 'send']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.status, 'needs-answer');
    assert.equal(r.json.question.id, 'permissions');
    assert.doesNotMatch(JSON.stringify(r.json), /\d{3}-\d{3}|pairing|approve/i, 'no code to tell anyone');
    r = await kabir.run(['join', '--json', '--allow', r.json.question.items.map(i => i.id).join()]);
    assert.equal(r.json.question?.id, 'folders', JSON.stringify(r.json));
    r = await kabir.run(['join', '--json', '--folders', '~/Projects/atlas']); // --answers was kept from the first run
    timings.teammate_join_until_in = Date.now() - t0;
    assert.equal(r.json.status, 'done', JSON.stringify(r.json));
    assert.equal(r.json.you, 'Kabir');
    assert.doesNotMatch(JSON.stringify(r.json), /\d{3}-\d{3}|pairing|approve/i, 'no code to tell anyone');
    assert.ok(r.json.tell_person.includes('Udayan sees that you joined, on their board.'), JSON.stringify(r.json.tell_person));
    assert.equal(r.json.tell_person.includes(LOGIN_FIRST), r.json.installed.claude_addon, 'a teammate whose Claude Code isn’t signed in is told, in one line');
    assert.deepEqual(saysLogin(r.json.tell_person), r.json.installed.claude_addon ? [LOGIN_FIRST] : []);
    assert.ok((await kabir.installed(['locks'])).stdout.includes(LOGIN_FIRST), 'telepathy locks says it too, until there’s a login');
    assert.ok(r.json.tell_person.includes('You allow everything the team asks for. Udayan can see this. To change it: telepathy permissions, or ask your agent.'), JSON.stringify(r.json.tell_person));
    const locks = JSON.parse(fs.readFileSync(path.join(kabir.tp, 'locks.json'), 'utf8'));
    assert.deepEqual(locks.folders, [fs.realpathSync(path.join(kabir.home, 'Projects', 'atlas'))]);
    assert.equal(locks.mode, 'send');
    assert.equal(fs.statSync(path.join(kabir.tp, 'locks.json')).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(path.join(kabir.home, '.codex', 'skills', 'telepathy', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(kabir.home, '.codex', 'skills', 'telepathy-locks', 'SKILL.md')), 'Codex gets the locks skill too');
    // It installed the copy it was run from, not what the team's board names (TEAM_SOURCE).
    const installedFrom = JSON.parse(fs.readFileSync(path.join(kabir.tp, 'app', 'telepathy-source.json'), 'utf8')).spec;
    assert.equal(installedFrom, ROOT);
    // Nothing of the owner's deployment key reached the teammate.
    for (const f of allFiles(kabir.root)) assert.ok(!fs.readFileSync(f, 'utf8').includes(backend.adminKey), f);
    // On the team at once; nothing waits for the owner.
    const c = await kabir.installed(['people', '--json']);
    assert.deepEqual(c.json.people.map(x => x.name).sort(), ['Kabir', 'Udayan']);
    const p = await owner.installed(['pending', '--json']);
    assert.deepEqual(p.json.devices, []);
    // Kabir saves a login of his own (what `telepathy locks login` writes): from then on nobody tells him to.
    const saved = path.join(kabir.tp, 'answerer-login');
    fs.writeFileSync(saved, 'sk-ant-oat01-made-up-for-kabir-0123456789\n', { mode: 0o600 });
    const locksNow = (await kabir.installed(['locks'])).stdout;
    assert.ok(!locksNow.includes(LOGIN_FIRST) && locksNow.includes('It signs in with the Claude login you saved for it.'), locksNow);
    // Running join again says done again, sends no second note, and leaves the saved login exactly as it was.
    const again = await kabir.run(['join', '--json']);
    assert.equal(again.json.status, 'done');
    assert.deepEqual(saysLogin(again.json.tell_person), []);
    assert.equal(fs.readFileSync(saved, 'utf8'), 'sk-ant-oat01-made-up-for-kabir-0123456789\n');
    assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
  });

  it('someone with an invite that was already used is told so, and whom to ask', async () => {
    const r = await stranger.run(['join', kabirLine, '--json', '--no-folders', '--answers', 'send']);
    assert.equal(r.json.status, 'error');
    assert.equal(r.json.message, 'This invite was already used. Ask Udayan for a new one.');
  });

  it('the owner’s laptop gets the board’s own line that Kabir joined, from his laptop, then a question arrives live with its proof checked', async () => {
    // The owner's laptop holds its live line; first the board's line, written when Kabir's laptop was let in.
    const ownerClient = new Client(owner.tp);
    const got = [];
    let ready = false;
    const stop = ownerClient.connect(m => got.push(m), { onReady: () => (ready = true) });
    try {
      await waitFor(() => ready, 10_000);
      await waitFor(() => got.length === 1, 10_000);
      assert.equal(got[0].text, 'Kabir joined from Kabir’s MacBook Pro');
      assert.equal(got[0].board_line, 'joined');
      assert.equal(got[0].verified, false, 'no one’s message: no proof');
      const t1 = Date.now();
      const s = await kabir.installed(['ask', 'Udayan', 'Is the Atlas change live?', '--json']);
      assert.equal(s.json.ok, true, JSON.stringify(s.json));
      await waitFor(() => got.length === 2, 10_000);
      timings.note_arrives_after_send_returns = Date.now() - t1;
      assert.equal(got[1].text, 'Is the Atlas change live?');
      assert.equal(got[1].kind, 'question');
      assert.equal(got[1].verified, true);
    } finally {
      stop();
      await ownerClient.close();
    }
    const inbox = await owner.installed(['inbox', '--json']);
    assert.equal(inbox.json.waiting[0].from_name, 'Kabir');
    const rep = await owner.installed(['reply', 'Kabir', 'Yes, since Monday.', '--json']);
    assert.equal(rep.json.ok, true);
    // Who sent what, without their words.
    const read = await kabir.installed(['read', 'Udayan', '--json']);
    assert.deepEqual(
      read.json.messages.map(m => [m.from_name, m.kind, m.text]),
      [
        ['Board', 'joined', 'A new laptop joined for Kabir'],
        ['Kabir', 'question', undefined],
        ['Udayan', 'result', undefined],
      ],
    );
    // A software team's first task, before anyone made a group: it goes.
    const task = await owner.installed(['send', 'Kabir', 'Please check the coupon test.', '--kind', 'task', '--json']);
    assert.equal(task.code, 0, task.stdout + task.stderr);
  });

  it('a teammate with no answers given in a terminal nobody watches gets one plain line per missing answer', async () => {
    let r = await vikram.run(['join', vikramLine]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Joined as Vikram/);
    assert.doesNotMatch(r.stdout, /pairing code|\d{3}-\d{3}/i);
    // What the team asks for: every line in words, with the name to answer it by.
    assert.match(r.stdout, /owner-reads: .*Udayan can read your conversations with teammates/, r.stdout);
    assert.match(r.stdout, /Telepathy needs one answer: What do you let Atlas do\?/);
    assert.match(r.stdout, /--allow "/);
    r = await vikram.run(['join', '--allow', 'owner-reads,answers,tasks,code-red,owner-traces', '--dont-allow', 'receipts']);
    assert.match(r.stdout, /Telepathy needs one answer: Which folders may your agent read to answer teammates\?/);
    assert.match(r.stdout, /--folders "<answer>"/);
    assert.match(
      r.stdout,
      /npx -y -- ".+" join/,
      'the line to run again is the npx line: the command isn’t installed yet',
    );
    assert.doesNotMatch(r.stdout, /\x1b\[/, 'no colour codes without a terminal');
  });

  it('running setup again changes nothing that’s already right: no new invites, no second deploy, the person’s own choices kept', async () => {
    // Teammates are never told to install a folder on the owner's laptop.
    const bad = await owner.run(['setup', '--json', '--team-source', ROOT]);
    assert.equal(bad.json.code, 'team-source', JSON.stringify(bad.json));
    const file = path.join(owner.tp, 'owner', 'invites.json');
    const before = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Since setup, the owner switched to approving answers first, and saved a Claude login of their own.
    assert.equal((await owner.installed(['locks', 'mode', 'approve'])).code, 0);
    const saved = path.join(owner.tp, 'answerer-login');
    fs.writeFileSync(saved, 'sk-ant-oat01-made-up-for-the-owner-0123456789\n', { mode: 0o600 });
    const r = await owner.run(['setup', '--json', ...ownerFlags(), '--name', 'Udayan W']);
    assert.equal(r.json.status, 'done');
    assert.equal(fs.readFileSync(saved, 'utf8'), 'sk-ant-oat01-made-up-for-the-owner-0123456789\n', 'setup run again leaves the saved login as it was');
    assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
    assert.deepEqual(saysLogin(r.json.tell_person), []);
    // A name on the board can't be changed, so setup never says a new one is on it.
    assert.deepEqual([r.json.you, r.json.tell_person[0]], ['Udayan', 'You’re on the board as Udayan. “Udayan W” wasn’t used: a name on the board can’t be changed later.']);
    assert.doesNotMatch(r.stderr, /Putting Telepathy on your Convex project/);
    // Kabir and Vikram used their lines (the board says so): no new line for either, and none shown again.
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const n of ['Kabir', 'Vikram']) assert.deepEqual([after[n].line, after[n].joined], [before[n].line, true], n);
    assert.deepEqual(r.json.invites.map(i => [i.name, i.line, i.joined]), [['Kabir', null, true], ['Vikram', null, true]]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(owner.tp, 'locks.json'), 'utf8')).mode, 'approve', 'setup kept it');
    assert.equal(r.json.teammates_install, TEAM_SOURCE);
  });

  it('a saved invite line is shown again only if the board says it’s unused and still good: otherwise a new one', async () => {
    const file = path.join(owner.tp, 'owner', 'invites.json');
    const inv = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Saved a minute ago, but the board never made it (or it ran out): its age in the file says nothing.
    const stale = inv.Kabir.line.replace(/#tp_[0-9a-f]{32}/, '#tp_' + '0'.repeat(32));
    fs.writeFileSync(file, JSON.stringify({ ...inv, Kabir: { line: stale, at: Date.now(), url: inv.Kabir.url } }, null, 2), { mode: 0o600 });
    const r = await owner.run(['setup', '--json', ...ownerFlags()]);
    assert.equal(r.json.status, 'done');
    const now = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.notEqual(now.Kabir.line, stale);
    assert.equal(now.Kabir.instant, true);
    assert.ok(now.Kabir.expiresAt - Date.now() <= 24 * 3600_000 + 60_000, 'a day');
    assert.deepEqual(r.json.invites.find(i => i.name === 'Kabir').line, now.Kabir.line);
  });

  it('a teammate cut off can join again with a new invite (the old key is kept aside)', async () => {
    const devices = await owner.installed(['devices', '--json']);
    const p = devices.json.devices.find(d => d.person === 'Vikram');
    assert.equal(p.status, 'active', 'in at once');
    const rm = await owner.installed(['remove', p.id, '--json']);
    assert.equal(rm.json.ok, true);
    const again = await vikram.run(['join', '--json', '--no-folders', '--answers', 'send']);
    assert.equal(again.json.status, 'error', 'with no new invite, a closed place stays closed');
    const inv = await owner.installed(['invite', 'Vikram', '--json']);
    assert.equal(inv.json.expires_in_days, 1);
    const r = await joinAllowing(vikram.run.bind(vikram), ['join', inv.json.line, '--json', '--no-folders', '--answers', 'send']);
    assert.equal(r.json.status, 'done', JSON.stringify(r.json));
    assert.equal(fs.readdirSync(path.join(vikram.tp, 'previous')).length, 1);
    const now = await owner.installed(['devices', '--json']);
    assert.ok(now.json.devices.some(d => d.person === 'Vikram' && d.status === 'active' && d.id !== p.id));
  });

  it('every command answers in JSON for an agent', async () => {
    for (const args of [
      ['whoami'],
      ['people'],
      ['devices'],
      ['pending'],
      ['settings'],
      ['inbox'],
      ['version'],
      ['invite', 'Meera'],
      ['board'],
    ]) {
      const r = await owner.installed([...args, '--json']);
      assert.equal(r.code, 0, `${args[0]}: ${r.stderr}`);
      assert.ok(r.json && typeof r.json === 'object', `${args[0]} gave no JSON: ${r.stdout}`);
    }
    const inv = await owner.installed(['invite', 'Gita', '--json']);
    assert.match(inv.json.line, /^Join my team on Telepathy: http/);
  });

  it('asked for a different place, setup starts over there, keeps the answers, and moves the old keys aside', async () => {
    const second = await freshBackend();
    try {
      const r = await owner.run([
        'setup',
        '--json',
        '--convex-url',
        second.url,
        '--convex-admin-key',
        second.adminKey,
        '--source',
        ROOT,
        '--no-board',
      ]);
      assert.equal(r.json.status, 'done', JSON.stringify(r.json) + r.stderr);
      assert.equal(r.json.team, 'Atlas');
      assert.equal(r.json.convex.url, second.url);
      assert.match(r.stderr, /Starting over in a new place/);
      const moved = fs.readdirSync(path.join(owner.tp, 'previous'));
      assert.equal(moved.length, 1);
      assert.ok(fs.existsSync(path.join(owner.tp, 'previous', moved[0], 'identity.json')));
      assert.ok(fs.existsSync(path.join(owner.tp, 'previous', moved[0], 'owner', 'admin-key')));
      const who = await owner.installed(['whoami', '--json']);
      assert.equal(who.json.site, second.site);
      // New invites for the new board, not the old board's lines.
      assert.ok(r.json.invites.every(i => i.line.includes(second.site)));
    } finally {
      await second.stop();
    }
  });
});
