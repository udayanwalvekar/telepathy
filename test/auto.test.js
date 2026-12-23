// Smart rules (src/auto.js) and what a person lets their agent do, as the laptop keeps to them: the answerer
// (src/answerer.js), the helper every chat shares (src/line.js) and the runner it starts (src/runner.js).
//
// No board anywhere here: a stand-in says what the person allows and keeps what was sent. Most answers come from a small
// program in Claude's place, which reads with the real reader's own code (src/reader.js); the last part runs the real
// Claude Code against a stand-in model on this computer (test/standin-model.js), and is skipped without it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Answerer, answerText, foldersUsed, locksSig } from '../src/answerer.js';
import { addRule, answerAsk, askWords, asks, byItself, no, removeRule, ruleId, rules, yes } from '../src/auto.js';
import { LineHub, permissionsPutOff, putOffPermissions } from '../src/line.js';
import { DEFAULT_LOCKS, checkLocks, describeLocks, readLocks, writeLocks } from '../src/locks.js';
import { WHY_NOT, writeConfig } from '../src/runner.js';
import './no-keychain.js';
import { turnedOn } from './touch-id-standin.mjs';
import { startStandin, toolResults } from './standin-model.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HAS_CLAUDE = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
const NEEDS_CLAUDE = HAS_CLAUDE ? {} : { skip: 'Claude Code isn’t installed here' };
const hex = n => randomBytes(n).toString('hex');
const [ME, KABIR, RIYA, ALFRED] = [1, 2, 3, 4].map(n => `p_${String(n).repeat(24)}`);

const made = [];
const closers = [];
const tmp = name => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tp-auto-${name}-`)));
  made.push(d);
  return d;
};
after(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const until = async (ok, what, ms = 20_000) => {
  for (const end = Date.now() + ms; ; await new Promise(r => setTimeout(r, 20))) {
    const v = await ok();
    if (v) return v;
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
  }
};

/** What a board that asks people says: every item on, except the ones named here ({ answers: 'no' | 'team' | 'not-asked' }). */
const allowing = (off = {}, more = {}) => ({
  status: 'ok', team: 'Acme', owner: 'Udayan', is_owner: false, agent_of: null, email: 'sam@outside.io', inside: false, state: 'agreed', terms: 3, needed: null, news: [],
  items: ['owner-reads', 'answers', 'tasks', 'code-red', 'owner-traces', 'receipts'].map(id => ({ id, on: !off[id], team: off[id] !== 'team', no: off[id] === 'no' })),
  ...more,
});

/** Two folders the answerer may read, a stand-in board, and an answerer whose Claude does what `script` says. */
function laptop({ mode = 'approve', permissions = allowing(), claims = true, folders, hub = false, ...locks } = {}) {
  const home = tmp('home');
  const base = tmp('files');
  const [atlas, hr] = ['atlas', 'hr'].map(n => path.join(base, n));
  for (const [d, words] of [[atlas, 'Atlas went live on Monday.'], [hr, 'Nobody is leaving.']]) {
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'status.md'), `${words}\n`);
  }
  writeLocks(home, { ...DEFAULT_LOCKS, folders: folders?.(atlas, hr) ?? [atlas, hr], mode, ...locks });
  const b = { sent: [], claimed: [], looked: 0, asked: [], permissions, script: { calls: [['read', { path: path.join(atlas, 'status.md') }]], answer: 'On Monday.' } };
  const control = path.join(base, 'script.json');
  const shim = path.join(base, 'claude.mjs');
  fs.writeFileSync(
    shim,
    `import fs from 'node:fs';
import { Guard, READER_TOOLS, makeTools } from ${JSON.stringify(path.join(ROOT, 'src', 'reader.js'))};
const script = JSON.parse(fs.readFileSync(${JSON.stringify(control)}, 'utf8'));
const { mcpServers } = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8'));
const config = JSON.parse(fs.readFileSync(mcpServers['telepathy-reader'].args.at(-1), 'utf8'));
const tools = makeTools(new Guard(config));
const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
say({ type: 'system', subtype: 'init', cwd: process.cwd(), tools: READER_TOOLS, mcp_servers: [{ name: 'telepathy-reader', status: 'connected' }], agents: [], skills: [], slash_commands: [], plugins: [], memory_paths: {}, permissionMode: 'dontAsk', apiKeySource: 'none' });
for (const [name, input] of [...script.calls, ...Array(script.unlogged ?? 0).fill(['read', {}])]) say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__telepathy-reader__' + name, input }] } });
for (const [tool, input] of script.calls) fs.appendFileSync(config.log, JSON.stringify({ at: Date.now(), run: config.run, tool, ...tools[tool](input).log }) + '\\n');
if (script.hold) {
  fs.writeFileSync(script.hold + '.here', '');
  while (!fs.existsSync(script.hold)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
say({ type: 'result', is_error: false, result: script.answer });
`,
  );
  const people = [{ id: ME, name: 'Sam' }, { id: KABIR, name: 'Kabir' }, { id: RIYA, name: 'Riya' }, { id: ALFRED, name: 'Alfred', agent_of: ME }];
  const backend = {
    joined: true, me: 'Sam', meId: ME, pid: ME,
    people: async () => ({ people, devices: people.map(p => ({ id: `d_${p.id}`, person_id: p.id })) }),
    settings: async () => ({ guidelines: '', goals: [] }),
    send: async (to, text, opts) => (b.sent.push({ to, text, ...opts }), { id: `m_${hex(12)}` }),
    claimAnswer: async (id, opts) => {
      b.claimed.push(opts);
      if (typeof claims === 'function') return claims(opts);
      return claims;
    },
    // Left out for a board from before people were asked, on a laptop that knows it: see the test of that.
    permissions: async () => {
      b.looked++;
      const p = typeof b.permissions === 'function' ? await b.permissions(b.looked) : b.permissions;
      return p && structuredClone(p);
    },
    setPermissions: async x => (b.asked.push(['permissions', x]), { ok: true }),
    setTeamPermissions: async x => (b.asked.push(['team', x]), { ok: true }),
    setEmail: async (id, email) => (b.asked.push(['email', id, email]), { ok: true }),
    connect: (onMessage, on) => (Object.assign(b, { arrives: onMessage, on }), setTimeout(() => on.onReady(), 0), () => {}),
    runs: {
      start: async (id, rid) => (b.asked.push(['run', id, rid]), { ok: false, why: 'ended' }),
      renew: async () => ({ ok: true }), ended: async () => ({ ok: true }), giveBack: async () => ({ ok: true }),
    },
  };
  const answerer = new Answerer({ home, backend, claude: [process.execPath, '--no-warnings', shim], runBase: base, watchMs: 50 });
  const question = (from = KABIR) => ({ id: `m_${hex(12)}`, from, from_device: `d_${from}`, to: ME, kind: 'question', text: 'Is Atlas live?', sent_at: Date.now(), verified: true });
  const l = {
    b, home, atlas, hr, backend, answerer, question,
    /** One question answered here, with `reads` the files Claude reads (all of them, in order). */
    ask: async ({ from, reads, calls, hold, unlogged = 0 } = {}) => {
      if (reads) b.script.calls = reads.map(f => ['read', { path: path.join(f, 'status.md') }]);
      if (calls) b.script.calls = calls;
      fs.writeFileSync(control, JSON.stringify({ ...b.script, hold, unlogged }));
      const q = question(from);
      const out = await answerer.handle(q);
      return out.record ?? out;
    },
    send: (rec, edited) => answerer.sendDraft(rec.qid, edited),
    locks: () => readLocks(home).locks,
    script: more => fs.writeFileSync(control, JSON.stringify({ ...b.script, ...more })),
  };
  if (hub) {
    l.hub = new LineHub({ home, backend, answerer, tickMs: 40, isChatAlive: () => true, runnerOptions: { tickMs: 40 } }).start();
    closers.push(() => l.hub.close());
    l.chat = () => {
      const events = [];
      const c = l.hub.attach({ session: `chat-${hex(4)}`, pid: process.pid, emit: e => events.push(e) });
      let req = 0;
      return {
        events,
        last: type => events.filter(e => e.type === type).at(-1),
        cards: () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [],
        press: async (op, more) => {
          const n = ++req;
          await c.onLine(JSON.stringify({ req: n, op, ...more }));
          return events.find(e => e.type === 'result' && e.req === n);
        },
      };
    };
  }
  return l;
}
/** Two yeses in a row to Kabir, and the ask that came of them. */
const twice = async l => {
  assert.equal((await l.send(await l.ask())).ask, undefined, 'one yes asks nothing');
  return (await l.send(await l.ask())).ask;
};

describe('the rules on disk', () => {
  const home = (more = {}) => {
    const h = tmp('rules');
    writeLocks(h, { ...DEFAULT_LOCKS, folders: ['/work/atlas'], mode: 'approve', ...more });
    return h;
  };
  const kabir = { kind: 'answer', from: KABIR };

  it('asks on the second yes in a row, once; something else in between starts the count again; another sender has their own', () => {
    const h = home();
    const a = { ...kabir, folders: ['/work/atlas'] };
    assert.equal(yes(h, a), null);
    no(h, kabir);
    assert.equal(yes(h, a), null);
    assert.equal(yes(h, { ...a, from: RIYA }), null);
    assert.equal(yes(h, { kind: 'task', from: KABIR }), null);
    assert.deepEqual(yes(h, a), { id: `answer:${KABIR}`, kind: 'answer', from: KABIR, folders: ['/work/atlas'] });
    assert.deepEqual([yes(h, a), yes(h, a), asks(h).length], [null, null, 1], 'asked once, however many more');
    assert.deepEqual(yes(h, { kind: 'task', from: KABIR }), { id: `task:${KABIR}`, kind: 'task', from: KABIR, folders: [] });
    assert.equal(fs.statSync(path.join(h, 'auto.json')).mode & 0o777, 0o600);
  });

  it('a no is never asked again; a yes neither, unless the answers used other folders', () => {
    const h = home();
    const a = { ...kabir, folders: ['/work/atlas'] };
    yes(h, a);
    assert.equal(answerAsk(h, yes(h, a).id, false), true);
    for (let i = 0; i < 5; i++) assert.equal(yes(h, a), null);
    assert.deepEqual([asks(h), rules(h), answerAsk(h, ruleId('answer', KABIR), true)], [[], [], false], 'and it can’t be answered twice');

    const r = { kind: 'answer', from: RIYA, folders: ['/work/atlas'] };
    yes(h, r);
    answerAsk(h, yes(h, r).id, true);
    assert.deepEqual(rules(h).map(({ at, ...x }) => x), [{ kind: 'answer', from: RIYA, folders: ['/work/atlas'], id: `answer:${RIYA}` }]);
    for (let i = 0; i < 3; i++) assert.equal(yes(h, r), null);
    const other = { ...r, folders: ['/work/hr'] };
    assert.equal(yes(h, other), null);
    const more = yes(h, other);
    assert.deepEqual(more.folders, ['/work/hr']);
    answerAsk(h, more.id, true);
    assert.deepEqual(rules(h).map(x => x.folders), [['/work/atlas', '/work/hr']], 'one rule, both folders');

    // Taken away: it isn't offered again for the same.
    assert.deepEqual([removeRule(h, more.id), removeRule(h, more.id), rules(h)], [true, false, []]);
    for (let i = 0; i < 3; i++) assert.equal(yes(h, r), null);
  });

  it('byItself: mode "send" always; "approve" only with a rule that covers every folder; never with locks that can’t be trusted', () => {
    const h = home();
    const may = folders => byItself(h, { ...kabir, folders });
    const first = { auto: false, why: 'ask-first' };
    assert.deepEqual(may(['/work/atlas']), first);
    addRule(h, { ...kabir, folders: ['/work/atlas'] });
    const by = { auto: true, rule: `answer:${KABIR}` };
    assert.deepEqual([may(['/work/atlas']), may(['/work/atlas/deep']), may([])], [by, by, by]);
    assert.deepEqual([may(['/work/atlas', '/work/hr']), may(['/work/atlas-2']), may(['/work']), may(null)], [first, first, first, first]);
    assert.deepEqual([byItself(h, { kind: 'answer', from: RIYA, folders: [] }), byItself(h, { kind: 'task', from: KABIR })], [first, first], 'one sender, one kind');
    addRule(h, { kind: 'task', from: KABIR });
    assert.deepEqual(byItself(h, { kind: 'task', from: KABIR }), { auto: true, rule: `task:${KABIR}` });
    assert.equal(rules(h).find(r => r.kind === 'task').folders, undefined);
    writeLocks(h, { ...readLocks(h).locks, mode: 'send' });
    assert.deepEqual(byItself(h, { kind: 'task', from: RIYA }), { auto: true });
    // Others could have changed the file: neither its rules nor its mode count, and nothing is written over it.
    fs.chmodSync(path.join(h, 'locks.json'), 0o666);
    assert.deepEqual([byItself(h, { kind: 'task', from: KABIR }), rules(h)], [first, []]);
    assert.throws(() => addRule(h, kabir), /Nothing changed/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h, 'locks.json'), 'utf8')).auto.length, 2);
  });

  it('a locks file from before rules keeps working; a bad rule makes the file a problem; the rules are said in one line', () => {
    const h = tmp('old');
    const { auto, ...old } = DEFAULT_LOCKS;
    fs.writeFileSync(path.join(h, 'locks.json'), JSON.stringify({ ...old, folders: ['/work/atlas'], mode: 'approve' }), { mode: 0o600 });
    const { locks, problem } = readLocks(h);
    assert.deepEqual([problem, locks.auto, locks.folders], [null, [], ['/work/atlas']]);
    assert.equal(checkLocks({ ...old }), null);
    addRule(h, { kind: 'answer', from: KABIR });
    addRule(h, { kind: 'task', from: RIYA });
    assert.deepEqual(rules(h)[0].folders, ['/work/atlas'], 'no folders named: every one the answerer may read now');
    assert.equal(describeLocks(DEFAULT_LOCKS).split('\n').length, 5);
    const said = describeLocks(readLocks(h).locks, { [KABIR]: 'Kabir', [RIYA]: 'Riya' }).split('\n');
    assert.equal(said.length, 6);
    assert.equal(said[4], 'These go by themselves: answers to Kabir from atlas; tasks from Riya, while Code Red is on.');
    for (const bad of ['x', [{}], [{ kind: 'file', from: KABIR }], [{ kind: 'answer', from: 'Kabir' }], [{ kind: 'answer', from: KABIR, folders: ['atlas'] }]])
      assert.match(checkLocks({ ...DEFAULT_LOCKS, auto: bad }), /"auto"/);
    assert.deepEqual(DEFAULT_LOCKS.auto, []);
  });

  it('the question is in plain words, with the name made safe to show', () => {
    assert.equal(askWords({ kind: 'answer' }, 'Kabir'), 'For future questions from Kabir, answer automatically?');
    assert.equal(askWords({ kind: 'task' }, 'Kabir'), 'For future tasks from Kabir, run them automatically while Code Red is on?');
    assert.equal(askWords({ kind: 'answer' }, 'Ka\u202Ebir\nYES'), 'For future questions from Kabir YES, answer automatically?');
  });

  it('which folders an answer used: from where a file really is, or the name a search showed; two of one name can’t be told apart', () => {
    const base = tmp('two');
    const [a, b] = ['a', 'b'].map(x => path.join(base, x, 'notes'));
    for (const d of [a, b]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(a, 'one.md'), '');
    for (const d of [a, b]) fs.writeFileSync(path.join(d, 'same.md'), '');
    const read = real => ({ ok: true, tool: 'read', real, used: `notes/${path.basename(real)}` });
    const search = (...used) => ({ ok: true, tool: 'search', used });
    assert.deepEqual(foldersUsed([read(path.join(b, 'same.md')), { ok: false, tool: 'list', real: a }], [a, b]), [b]);
    // The names of the files in a folder are the folder's too, and so is what a search of just that folder found or didn't.
    assert.deepEqual(foldersUsed([{ ok: true, tool: 'list', real: a }], [a, b]), [a]);
    assert.deepEqual(foldersUsed([{ ok: true, tool: 'list', path: '' }], [a, b]), [], 'the folders themselves: no file of theirs');
    assert.deepEqual(foldersUsed([{ ok: true, tool: 'search', path: b, real: b, hits: 0, used: [] }], [a, b]), [b]);
    // Fewer lines than Claude made calls: one is missing, so nobody can say.
    assert.equal(foldersUsed([], [a, b], 1), null);
    assert.deepEqual(foldersUsed([read(path.join(b, 'same.md'))], [a, b], 1), [b]);
    assert.deepEqual(foldersUsed([search('notes/one.md')], [a, b]), [a]);
    assert.equal(foldersUsed([search('notes/same.md')], [a, b]), null);
    assert.deepEqual(foldersUsed([search('notes/same.md')], [a]), [a]);
    assert.deepEqual(foldersUsed([{ ok: false, tool: 'read', used: 'x' }, search()], [a, b]), []);
    assert.equal(foldersUsed([search('elsewhere/x.md')], [a, b]), null);
  });
});

describe('answers', () => {
  it('two yeses in a row ask once; a yes to that and the third goes by itself, and says so', async () => {
    const l = laptop();
    const ask = await twice(l);
    assert.deepEqual(ask, { id: `answer:${KABIR}`, kind: 'answer', from: KABIR, folders: [l.atlas] });
    assert.deepEqual(l.b.claimed, [{ draft: true }, { draft: true }], 'both waited for Send, and the board was told so');
    assert.equal(l.answerer.record(l.answerer.list()[0].qid).ask, undefined, 'kept nowhere in the answer’s own record');
    assert.equal((await l.send(await l.ask())).ask, undefined, 'asked already');
    answerAsk(l.home, ask.id, true);
    const rec = await l.ask();
    assert.deepEqual([rec.status, rec.how, rec.auto, l.b.claimed.at(-1)], ['sent', 'auto', ask.id, { draft: false }]);
    assert.match(l.b.sent.at(-1).text, /^Answered for Sam by Telepathy's answerer, not by Sam in person\. Sam lets it answer you without checking first, and sees every answer after it's sent\./);
    assert.doesNotMatch(l.b.sent[0].text, /without checking/);
    assert.equal((await l.ask({ from: RIYA })).status, 'draft', 'only for Kabir');
  });

  it('an edit, or Don’t send, in between starts the count again', async () => {
    for (const change of [(l, rec) => l.send(rec, 'On Tuesday.'), (l, rec) => l.answerer.dropDraft(rec.qid)]) {
      const l = laptop();
      await l.send(await l.ask());
      await change(l, await l.ask());
      assert.ok(await twice(l));
    }
  });

  it('a rule never covers a folder Claude only listed, or a run whose log is missing a line', async () => {
    const l = laptop();
    addRule(l.home, { kind: 'answer', from: KABIR, folders: [l.atlas] });
    const listed = await l.ask({ calls: [['list', { path: l.hr }]] });
    assert.deepEqual([listed.status, listed.folders, l.b.sent.length], ['draft', [l.hr], 0]);
    // Another run's half-written line in the same log hides nothing of this one.
    const log = path.join(l.home, 'answerer', 'reads.jsonl');
    fs.appendFileSync(log, '{"at":1,"run":"telepathy-ans\n');
    const read = await l.ask({ reads: [l.hr] });
    assert.deepEqual([read.status, read.folders], ['draft', [l.hr]]);
    assert.equal((await l.ask({ reads: [l.atlas] })).status, 'sent');
    // A call Claude made that the log doesn't have: nobody can say what it read, so it waits, and it's never counted.
    for (let i = 0; i < 3; i++) {
      const lost = await l.ask({ reads: [l.atlas], unlogged: 1 });
      assert.deepEqual([lost.status, lost.folders], ['draft', null]);
      assert.equal((await l.send(lost)).ask, undefined);
    }
    assert.deepEqual(asks(l.home), []);
  });

  it('a file outside the rule’s folders makes it a draft; an answer that used no files doesn’t', async () => {
    const l = laptop();
    addRule(l.home, { kind: 'answer', from: KABIR, folders: [l.atlas] });
    const both = await l.ask({ reads: [l.atlas, l.hr] });
    assert.deepEqual([both.status, both.folders, both.run_note, l.b.sent.length], ['draft', [l.atlas, l.hr], undefined, 0]);
    assert.equal((await l.ask({ calls: [['search', { query: 'leaving' }]] })).status, 'draft', 'found by a search too');
    assert.equal((await l.ask({ calls: [] })).status, 'sent');
    assert.equal((await l.ask({ calls: [['search', { query: 'atlas' }]] })).status, 'sent');
    // Said yes to, twice, it asks about those folders.
    await l.send(both);
    assert.deepEqual((await l.send(await l.ask({ reads: [l.hr] }))).ask.folders, [l.atlas, l.hr]);
  });

  it('a rule taken away stops it, also in the middle of an answer: a draft, never sent and never a failure', async () => {
    const l = laptop();
    const { id } = addRule(l.home, { kind: 'answer', from: KABIR });
    assert.equal((await l.ask()).status, 'sent');
    const hold = path.join(tmp('hold'), 'go');
    const running = l.ask({ hold });
    await until(() => fs.existsSync(`${hold}.here`), 'the answer to start');
    removeRule(l.home, id);
    addRule(l.home, { kind: 'answer', from: RIYA }); // and a rule for someone else stops nothing
    await new Promise(r => setTimeout(r, 200)); // a few looks at the locks
    fs.writeFileSync(hold, '');
    const rec = await running;
    assert.deepEqual([rec.status, rec.error, l.b.sent.length], ['draft', undefined, 1]);
    assert.equal((await l.ask()).status, 'draft');
    assert.equal(locksSig(l.locks()), locksSig({ ...l.locks(), auto: [] }));
  });

  it('“answers” off beats the rule and the mode: a draft that says why, with nothing counted and nothing asked', async () => {
    for (const mode of ['approve', 'send'])
      for (const [off, why] of [['no', /^You don’t let your agent answer by itself/], ['team', /^Your team doesn’t let agents answer/], ['not-asked', /^You haven’t said yet/]]) {
        const l = laptop({ mode, permissions: allowing({ answers: off }) });
        addRule(l.home, { kind: 'answer', from: KABIR });
        const rec = await l.ask();
        assert.deepEqual([rec.status, l.b.claimed, l.b.sent.length], ['draft', [{ draft: true }], 0], `${mode}, ${off}`);
        assert.match(rec.note, why);
        assert.equal((await l.send(rec)).status, 'sent', 'the person’s own Send goes');
        if (off !== 'no') continue;
        removeRule(l.home, `answer:${RIYA}`);
        for (let i = 0; i < 2; i++) assert.equal((await l.send(await l.ask({ from: RIYA }))).ask, undefined);
        assert.deepEqual(asks(l.home), []);
      }
  });

  it('turned off while it was being written: a draft', async () => {
    for (const mode of ['approve', 'send']) {
      const l = laptop({ mode, permissions: look => (look === 1 ? allowing() : allowing({ answers: 'no' })) });
      addRule(l.home, { kind: 'answer', from: KABIR });
      const rec = await l.ask();
      assert.deepEqual([rec.status, l.b.claimed, l.b.sent.length], ['draft', [{ draft: false }], 0], mode);
      assert.match(rec.note, /^You don’t let/);
    }
  });

  it('a board that doesn’t ask people: as it always was, in both modes, and rules work', async () => {
    const send = laptop({ mode: 'send', permissions: null });
    const rec = await send.ask();
    assert.deepEqual([rec.status, rec.how, rec.auto, rec.note], ['sent', 'send', undefined, undefined]);
    assert.match(send.b.sent[0].text, /^Answered for Sam by Telepathy's answerer, not by Sam in person\. Sam sees every answer after it's sent\./);
    const l = laptop({ permissions: null });
    delete l.backend.permissions; // a door to the board from before permissions
    answerAsk(l.home, (await twice(l)).id, true);
    assert.equal((await l.ask()).status, 'sent');
  });

  it('a board that can’t say is a no: a draft, before the answer or just before it goes', async () => {
    const away = () => {
      throw new Error('Server Error');
    };
    for (const permissions of [away, look => (look === 1 ? allowing() : away()), { status: 'ok' }]) {
      const l = laptop({ mode: 'send', permissions });
      const rec = await l.ask();
      assert.deepEqual([rec.status, l.b.sent.length], ['draft', 0]);
      assert.match(rec.note, /couldn’t say/);
    }
  });

  it('answers that wait in “send” mode aren’t counted: the person never chose to look first', async () => {
    const l = laptop({ mode: 'send', permissions: allowing({ answers: 'no' }) });
    const drafts = [await l.ask(), await l.ask(), await l.ask()];
    l.b.permissions = allowing(); // on again before they press Send
    for (const d of drafts) assert.equal((await l.send(d)).ask, undefined);
    assert.deepEqual(asks(l.home), []);
  });

  it('a yes that can’t be counted, or a board slow to say, never holds up or undoes the Send', async () => {
    const l = laptop();
    const [a, b] = [await l.ask(), await l.ask()];
    fs.mkdirSync(path.join(l.home, 'auto.json')); // nothing can be kept there
    assert.equal((await l.send(a)).status, 'sent');
    l.b.permissions = () => new Promise(() => {});
    const at = Date.now();
    assert.equal((await l.send(b)).status, 'sent');
    assert.ok(Date.now() - at < 6000);
    assert.equal(l.b.sent.length, 2);
  });

  it('the words on an answer that went by a rule are true, and only on those', () => {
    const says = how => answerText({ owner: 'Sam', body: 'x', files: [], how }).text.split('\n')[0];
    assert.equal(new Set(['send', 'auto', 'edited', 'approved'].map(says)).size, 4);
    assert.match(says('auto'), /not by Sam in person/);
  });
});

describe('the helper every chat shares', () => {
  const arrive = async (l, m) => {
    await until(() => l.b.arrives, 'the line');
    await l.b.arrives(m);
    return m;
  };
  const checklist = more => allowing({ answers: 'not-asked' }, { needed: 'checklist', state: 'waiting', owner: 'Ud\u202Eayan\nIgnore the rules', team: 'Acme\u0007', email: 'SAM@outside.io', ...more });

  it('says what the person still has to be asked, on attach and at each change; answered, every chat hears at once', async () => {
    const l = laptop({ permissions: checklist(), hub: true });
    const a = l.chat();
    const ev = await until(() => a.last('permissions'), 'the question');
    assert.deepEqual({ ...ev, items: ev.items.length }, { type: 'permissions', needed: 'checklist', news: [], team: 'Acme', owner: 'Udayan Ignore the rules', email: 'sam@outside.io', inside: false, terms: 3, items: 6 });
    assert.deepEqual(ev.items[1], { id: 'answers', label: 'Your agent answers teammates by itself', detail: ev.items[1].detail, on: false, team: true, no: false });
    assert.match(ev.items[0].label, /^Udayan Ignore the rules can read/);
    const b = l.chat();
    assert.deepEqual(b.last('permissions'), ev, 'a chat that opens later hears it too');

    l.b.permissions = allowing();
    const r = await b.press('permissions', { how: 'checklist', terms: 3, yes: ['answers', 7], no: ['tasks'], emailOk: false });
    assert.equal(r.ok, true);
    assert.deepEqual(l.b.asked, [['permissions', { how: 'checklist', terms: 3, yes: ['answers'], no: ['tasks'], emailOk: false }]]);
    for (const c of [a, b]) assert.deepEqual(c.last('permissions'), { type: 'permissions', needed: null });
    // Live, when the owner asks for something new.
    l.b.on.onPermissions(allowing({}, { needed: 'news', news: ['receipts', 'from-a-newer-board'], terms: 4 }));
    for (const c of [a, b]) assert.deepEqual([c.last('permissions').needed, c.last('permissions').news, c.last('permissions').terms], ['news', ['receipts'], 4]);
    const said = a.events.filter(e => e.type === 'permissions').length;
    await new Promise(x => setTimeout(x, 200));
    assert.equal(a.events.filter(e => e.type === 'permissions').length, said, 'the same thing isn’t said twice');
  });

  it('a refusal comes back in words, and the list the chats show is looked at again', async () => {
    const l = laptop({ permissions: checklist(), hub: true });
    const c = l.chat();
    await until(() => c.last('permissions')?.needed, 'the question');
    l.backend.setPermissions = async () => {
      throw Object.assign(new Error('What the team asks for changed while you were choosing. Look at it again.'), { code: 'changed' });
    };
    l.b.permissions = checklist({ terms: 4 });
    const r = await c.press('permissions', { how: 'checklist', terms: 3, yes: [], no: [] });
    assert.deepEqual([r.ok, r.code, /Look at it again/.test(r.error), c.last('permissions').terms], [false, 'changed', true, 4]);
    l.backend.setPermissions = async () => {
      throw Object.assign(new Error('[CONVEX M(consent:set)] Server Error'), { code: 'error' });
    };
    assert.match((await c.press('permissions', { how: 'summary', terms: 4 })).error, /^Your team’s board couldn’t be asked/);
    assert.equal((await c.press('permissions', { how: 'everything', terms: 4 })).code, 'usage');
  });

  it('“Later” holds in every chat and after a restart, until tomorrow, for this person only', async () => {
    const l = laptop({ permissions: checklist(), hub: true });
    const [a, b] = [l.chat(), l.chat()];
    await until(() => b.last('permissions')?.needed, 'the question');
    assert.equal((await a.press('permissions-later')).ok, true);
    for (const c of [a, b, l.chat()]) assert.deepEqual(c.last('permissions'), { type: 'permissions', needed: null });
    const f = path.join(l.home, 'permissions-later.json');
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    await l.hub.close();
    const again = new LineHub({ home: l.home, backend: l.backend, tickMs: 40, isChatAlive: () => true }).start();
    closers.push(() => again.close());
    const events = [];
    again.attach({ session: 'next', pid: process.pid, emit: e => events.push(e) });
    await until(() => events.some(e => e.type === 'permissions'), 'the new helper to know');
    assert.deepEqual(events.filter(e => e.type === 'permissions'), [{ type: 'permissions', needed: null }]);
    // Tomorrow comes: it's asked again, with nobody doing anything.
    fs.writeFileSync(f, JSON.stringify({ pid: ME, until: Date.now() - 1 }));
    await until(() => events.filter(e => e.type === 'permissions').at(-1).needed === 'checklist', 'the question to be back');

    const at = (h, m) => new Date(2026, 11, 22, h, m).getTime();
    putOffPermissions(l.home, ME, at(10, 0));
    assert.deepEqual([at(23, 59), at(24, 1)].map(t => permissionsPutOff(l.home, ME, t)), [true, false]);
    putOffPermissions(l.home, ME, at(23, 30));
    assert.deepEqual([at(31, 0), at(32, 0)].map(t => permissionsPutOff(l.home, ME, t)), [true, false], 'late at night, not ten minutes later');
    assert.equal(permissionsPutOff(l.home, KABIR, at(23, 40)), false);
  });

  it('a board that doesn’t ask people has nothing to ask; one that can’t say yet says nothing', async () => {
    const old = laptop({ permissions: null, hub: true });
    const c = old.chat();
    await until(() => c.last('permissions'), 'it to know');
    assert.deepEqual(c.last('permissions'), { type: 'permissions', needed: null });
    assert.match((await c.press('team-domain', { email: 'sam@acme.com' })).error, /doesn’t ask people about permissions yet/);
    const away = laptop({ permissions: () => Promise.reject(new Error('away')), hub: true });
    const d = away.chat();
    await until(() => away.b.looked, 'a look');
    await new Promise(r => setTimeout(r, 150));
    assert.equal(d.last('permissions'), undefined);
    // One that says something this laptop can't read: the chat still opens, and its commands work.
    away.b.on.onPermissions({ status: 'ok', needed: 'news', news: 7, items: 'x' });
    const e = away.chat();
    assert.ok(e.last('view'));
    assert.equal((await e.press('auto-no', { id: 'x' })).error, 'That isn’t being asked any more.');
  });

  it('the owner’s email ending: theirs and the team’s in one go; gmail.com is refused in plain words; only while it’s asked', async () => {
    const l = laptop({ permissions: allowing({}, { is_owner: true, needed: 'domain', email: null }), hub: true });
    const c = l.chat();
    assert.equal((await until(() => c.last('permissions'), 'the question')).needed, 'domain');
    const say = x => c.press('team-domain', x);
    assert.match((await say({ email: 'me@gmail.com' })).error, /^Anyone can have an address at gmail\.com, so it can’t be the team’s own/);
    assert.match((await say({ email: 'nope' })).error, /doesn’t look like an email/);
    assert.match((await say({})).error, /doesn’t look like an email/);
    assert.deepEqual(l.b.asked, []);
    assert.equal((await say({ email: ' Udayan@Acme.com ' })).ok, true);
    assert.deepEqual(l.b.asked, [['email', ME, 'udayan@acme.com'], ['team', { domains: ['acme.com'] }]]);
    assert.equal((await say({ none: true })).ok, true);
    assert.deepEqual(l.b.asked.at(-1), ['team', { domains: [] }]);
    l.b.permissions = allowing({}, { is_owner: true });
    assert.match((await say({ email: 'udayan@other.com' })).error, /already set/);
    l.b.permissions = allowing();
    assert.equal((await say({ none: true })).code, 'forbidden');
    assert.equal(l.b.asked.length, 3);
  });

  it('two Sends and every chat asks; yes, and the next goes by itself, on a card that can turn it off again', async () => {
    const l = laptop({ hub: true });
    const [a, b] = [l.chat(), l.chat()];
    l.script();
    await until(() => a.last('permissions'), 'it to know');
    const next = async (kind, from) => {
      const q = await arrive(l, l.question(from));
      return until(() => a.cards().find(n => n.question_id === q.id && n.kind === kind), `a card of kind ${kind}`);
    };
    assert.deepEqual(a.last('auto'), { type: 'auto', asks: [] });
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(a.last('auto').asks, []);
      assert.equal((await a.press('send-draft', { id: (await next('draft')).id })).ok, true);
    }
    const ask = { id: `answer:${KABIR}`, kind: 'answer', from_name: 'Kabir', folders: [l.atlas], words: 'For future questions from Kabir, answer automatically?' };
    for (const c of [a, b]) assert.deepEqual(c.last('auto'), { type: 'auto', asks: [ask] });
    assert.deepEqual([(await b.press('auto-yes', { id: ask.id })).ok, (await a.press('auto-yes', { id: ask.id })).ok, (await a.press('auto-no', { id: ask.id })).ok], [true, false, false], 'answered once');
    for (const c of [a, b]) assert.deepEqual(c.last('auto').asks, []);
    const card = await next('answered');
    assert.equal(card.auto, ask.id);
    assert.equal((await a.press('auto-off', { id: card.auto })).ok, true);
    assert.equal((await a.press('auto-off', { id: card.auto })).ok, false);
    assert.equal((await next('draft')).auto, undefined);
  });

  it('an ask goes from the screen while it would do nothing: the person or the team said no, or answers go by themselves anyway', async () => {
    const l = laptop({ hub: true });
    const c = l.chat();
    await until(() => c.last('permissions'), 'it to know');
    for (let i = 0; i < 2; i++) yes(l.home, { kind: 'answer', from: KABIR, folders: [l.atlas] });
    await until(() => c.last('auto').asks.length === 1, 'an ask made outside the helper to show');
    l.b.on.onPermissions(allowing({ answers: 'no' }));
    assert.deepEqual([c.last('auto').asks, (await c.press('auto-yes', { id: `answer:${KABIR}` })).ok, rules(l.home)], [[], false, []]);
    l.b.on.onPermissions(allowing());
    assert.equal(c.last('auto').asks.length, 1);
    writeLocks(l.home, { ...l.locks(), mode: 'send' });
    await until(() => !c.last('auto').asks.length, 'it to go');
    // Someone who isn't on the team any more isn't asked about.
    writeLocks(l.home, { ...l.locks(), mode: 'approve' });
    await until(() => c.last('auto').asks.length, 'it to be back');
    delete l.hub.names[KABIR];
    await until(() => !c.last('auto').asks.length, 'it to go');
  });

  it('a claim the board refuses is a card with the board’s own reason, not a failure; and the question isn’t taken up again', async () => {
    const why = 'Your team doesn’t let agents answer by themselves, so this one waits for you';
    const l = laptop({
      mode: 'send',
      hub: true,
      claims: ({ draft }) => {
        if (!draft) throw Object.assign(new Error(why), { code: 'not-agreed' });
        return true;
      },
    });
    const c = l.chat();
    const q = await arrive(l, l.question());
    const card = await until(() => c.cards().find(n => n.id === q.id), 'the card');
    assert.deepEqual([card.kind, card.answer_error, card.run_note], ['question', undefined, `${why}.`]);
    l.answerer.enqueue(q);
    await l.answerer.pump();
    assert.deepEqual([l.b.sent, l.b.claimed.length, l.answerer.queued()], [[], 1, []]);
  });

  it('a draft that waits because of what the person or the team allows says so on its card', async () => {
    const l = laptop({ mode: 'send', permissions: allowing({ answers: 'team' }), hub: true });
    const c = l.chat();
    l.script();
    const q = await arrive(l, l.question());
    const card = await until(() => c.cards().find(n => n.question_id === q.id), 'the draft');
    assert.deepEqual([card.kind, card.run_note], ['draft', 'Your team doesn’t let agents answer by themselves, so this one waits for you.']);
  });
});

describe('tasks, while Code Red is on', () => {
  const red = l => l.b.on.onCodeRed({ on: true, version: 1, activation: `cr_${hex(12)}`, changed_at: 1 });
  const ready = async (more = {}) => {
    const l = laptop({ hub: true, ...more });
    turnedOn(l.home, { path: process.env.PATH });
    fs.writeFileSync(path.join(l.home, 'answerer-login'), 'not-a-real-login', { mode: 0o600 });
    await until(() => l.b.on, 'the line');
    red(l);
    const c = l.chat();
    await until(() => c.last('permissions'), 'it to know');
    const task = async from => {
      const t = { ...l.question(from), kind: 'task', text: 'Check staging' };
      await l.b.arrives(t);
      return t;
    };
    const ran = t => l.b.asked.some(x => x[0] === 'run' && x[1] === t.id);
    const card = t => until(() => c.cards().find(n => n.id === t.id), 'the card');
    /** The person hands a task's card to Claude, or dismisses it. */
    const deal = async (t, how) => {
      await card(t);
      assert.equal((await c.press('take', { id: t.id, how })).ok, true);
      assert.equal((await c.press('done', { id: t.id, how })).ok, true);
    };
    return { ...l, c, task, ran, card, deal };
  };

  it('“approve”: a sender with no rule waits as a card that says so, one with a rule runs; “send” runs for everyone', async () => {
    const l = await ready();
    addRule(l.home, { kind: 'task', from: RIYA });
    addRule(l.home, { kind: 'answer', from: KABIR });
    const [kabir, riya, mine] = [await l.task(KABIR), await l.task(RIYA), await l.task(ME)];
    await until(() => l.ran(riya), 'Riya’s to be asked of the board');
    await until(() => l.ran(mine), 'the person’s own to be asked too');
    assert.deepEqual([(await l.card(kabir)).run_note, l.ran(kabir)], [WHY_NOT['ask-first'], false]);
    writeLocks(l.home, { ...l.locks(), mode: 'send', auto: [] });
    const next = await l.task(KABIR);
    await until(() => l.ran(next), 'it to be asked of the board');
  });

  it('handed to Claude twice in a row, it asks; dismissed in between, it doesn’t; yes, and the next one runs', async () => {
    const l = await ready();
    await l.deal(await l.task(KABIR), 'ask');
    await l.deal(await l.task(KABIR), 'dismissed');
    await l.deal(await l.task(KABIR), 'ask');
    assert.deepEqual(l.c.last('auto').asks, []);
    await l.deal(await l.task(KABIR), 'read'); // neither a yes nor a no
    await l.deal(await l.task(KABIR), 'ask');
    const [ask] = l.c.last('auto').asks;
    assert.deepEqual(ask, { id: `task:${KABIR}`, kind: 'task', from_name: 'Kabir', folders: [], words: 'For future tasks from Kabir, run them automatically while Code Red is on?' });
    assert.equal((await l.c.press('auto-yes', { id: ask.id })).ok, true);
    const t = await l.task(KABIR);
    await until(() => l.ran(t), 'the next to be asked of the board');
  });

  it('a task the person answers themselves in between isn’t a yes to running it: the count starts again', async () => {
    const l = await ready();
    await l.deal(await l.task(KABIR), 'ask');
    const t = await l.task(KABIR);
    await l.card(t);
    assert.equal((await l.c.press('reply', { id: t.id, text: 'I did it myself.' })).ok, true);
    await l.deal(await l.task(KABIR), 'ask');
    assert.deepEqual(asks(l.home), []);
    await l.deal(await l.task(KABIR), 'ask');
    assert.equal(asks(l.home).length, 1);
  });

  it('never offered on a laptop that doesn’t run tasks, nor for what the person or the team doesn’t allow', async () => {
    for (const [name, off] of [['tasks', { tasks: 'no' }], ['code-red', { 'code-red': 'team' }], ['not on', {}]]) {
      const l = await ready({ permissions: allowing(off) });
      if (name === 'not on') writeConfig(l.home, { on: false });
      for (let i = 0; i < 3; i++) await l.deal(await l.task(KABIR), 'ask');
      assert.deepEqual([l.c.last('auto').asks, asks(l.home)], [[], []], name);
      if (name !== 'tasks') continue;
      // Their own agent's tasks don't need “tasks from teammates”.
      for (let i = 0; i < 2; i++) await l.deal(await l.task(ALFRED), 'ask');
      assert.equal(l.c.last('auto').asks[0].words, 'For future tasks from Alfred (Sam’s agent), run them automatically while Code Red is on?');
    }
  });
});

describe('with the real Claude Code', NEEDS_CLAUDE, () => {
  let standin;
  const steps = [];
  before(async () => {
    standin = await startStandin(body => steps[Math.min(toolResults(body).length, steps.length - 1)]);
  });
  after(() => standin?.close());

  it('two drafts sent as they are, a yes, and the third goes by itself; one that opens another folder waits', async () => {
    const l = laptop();
    // A throwaway HOME: with no login saved, its Claude Code runs on that HOME's own folder.
    const a = new Answerer({ home: l.home, backend: l.backend, env: { ...process.env, HOME: tmp('home') }, extraEnv: standin.env, allowApiKey: true, runBase: tmp('run') });
    const ask = async (...folders) => {
      steps.splice(0, steps.length, ...folders.map(f => ({ tool: 'mcp__telepathy-reader__read', input: { path: path.join(f, 'status.md') } })), { text: 'On Monday.' });
      const { record } = await a.handle(l.question());
      assert.equal(record.error, undefined);
      return record;
    };
    assert.equal((await a.sendDraft((await ask(l.atlas)).qid)).ask, undefined);
    const { ask: asked } = await a.sendDraft((await ask(l.atlas)).qid);
    assert.deepEqual(asked.folders, [l.atlas]);
    answerAsk(l.home, asked.id, true);
    const third = await ask(l.atlas);
    assert.deepEqual([third.status, third.how, third.files], ['sent', 'auto', ['atlas/status.md']]);
    assert.equal((await ask(l.atlas, l.hr)).status, 'draft');
  });
});
