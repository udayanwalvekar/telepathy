// What people let the team do, end to end and for real (not part of `npm test`):
//   node --no-warnings test/live-permissions.mjs <results folder>
//
// A fresh local board, set up by the real `telepathy setup`, and people who join with the real `telepathy join`, each in a
// throwaway home (test/sandbox.js). The owner's work email is at acme.com.
//   Udayan  the owner              Meera, Kabir  invited with their acme.com emails
//   Sam     invited as sam@outside.io: goes through the list
// Sam's laptop runs the real helper code with the real Claude Code, pointed at a stand-in model on this computer: no
// tokens, no login. Everything said and seen goes to permissions-live.txt in the results folder.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { anyApi as api } from 'convex/server';
import { Answerer } from '../src/answerer.js';
import { openBackend } from '../src/backend.js';
import { Client } from '../src/client.js';
import { LineHub } from '../src/line.js';
import { readLocks } from '../src/locks.js';
import { turnedOn } from './touch-id-standin.mjs';
import { ConvexHttpClient } from 'convex/browser';
import { freshBackend } from './fresh-backend.js';
import { ROOT, person } from './sandbox.js';
import { startStandin, toolResults } from './standin-model.js';

const OUT = process.argv[2];
if (!OUT) {
  console.error('node --no-warnings test/live-permissions.mjs <results folder>');
  process.exit(2);
}
fs.mkdirSync(OUT, { recursive: true });
const lines = [];
const log = (...a) => {
  const s = a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  lines.push(s);
  console.log(s);
};
let failed = 0;
const check = (ok, what, detail) => {
  if (!ok) failed++;
  log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail !== undefined ? `  (${typeof detail === 'string' ? detail : JSON.stringify(detail)})` : ''}`);
  return !!ok;
};
const until = async (look, ms = 90_000, every = 100) => {
  for (const end = Date.now() + ms; ; await new Promise(r => setTimeout(r, every))) {
    const v = await look();
    if (v) return v;
    if (Date.now() > end) return null;
  }
};
const TEAM_SOURCE = '@udayanwalvekar/telepathy@9.9.9';
const from = ['--source', ROOT];

const people = [];
const newPerson = name => (people.push(person(name)), people.at(-1));
const clients = [];
const clientOf = p => (clients.push(new Client(p.tp)), clients.at(-1));
let backend;
let standin;
let hub;
const stopAll = async () => {
  await hub?.close();
  for (const c of clients) await c.close().catch(() => {});
  await standin?.close();
  await backend?.stop();
  for (const p of people) p.cleanup();
  fs.writeFileSync(path.join(OUT, 'permissions-live.txt'), lines.join('\n') + '\n');
};

/** A chat on this laptop's helper: what it was shown last, and a way to press things. */
function openChat(h) {
  const seen = { cards: new Map(), last: {}, results: new Map() };
  let req = 0;
  const { onLine } = h.attach({
    session: 'live-permissions',
    pid: process.pid,
    emit: ev => {
      seen.last[ev.type] = ev;
      if (ev.type === 'view') for (const n of ev.notes) seen.cards.set(n.id, n);
      if (ev.type === 'result') seen.results.set(ev.req, ev);
    },
  });
  seen.press = async (op, more = {}) => {
    const id = `r${++req}`;
    await onLine(JSON.stringify({ op, req: id, ...more }));
    return until(() => seen.results.get(id));
  };
  seen.card = look => until(() => [...seen.cards.values()].find(look));
  return seen;
}

try {
  backend = await freshBackend();
  const admin = new ConvexHttpClient(backend.url);
  admin.setAdminAuth(backend.adminKey);

  log('1. The owner sets up the team; "who’s on it" takes emails, theirs included');
  const owner = newPerson('udayan');
  const setup = await owner.run([
    'setup', '--json', '--convex-url', backend.url, '--convex-admin-key', backend.adminKey, '--name', 'Udayan', ...from, '--team-source', TEAM_SOURCE,
    '--no-board', '--team', 'Acme', '--use', 'software', '--answers', 'send', '--people', 'you <udayan@acme.com>, Meera <meera@acme.com>, Kabir <kabir@acme.com>',
  ]);
  check(setup.json?.status === 'done', 'setup finishes with the four questions answered', setup.json?.status === 'done' ? undefined : (setup.json ?? setup.stderr.slice(-400)));
  const lineFor = n => setup.json.invites.find(i => i.name === n)?.line;
  const all = async () => (await owner.run(['permissions', 'everyone', '--json'])).json;
  check((await all())?.domains?.join() === 'acme.com', 'the team’s email ending is the owner’s', (await all())?.domains);

  log('\n2. Meera (acme.com) sees one screen and says OK');
  const meera = newPerson('meera');
  let r = await meera.run(['join', lineFor('Meera'), '--json', ...from, '--no-folders']);
  check(r.json?.status === 'needs-answer' && r.json.question?.id === 'permissions' && !r.json.question.many, 'Meera is shown what applies, as one question', r.json);
  r = await meera.run(['join', '--json', ...from, '--agree', '--email-ok', '--answers', 'send']);
  check(r.json?.status === 'done', 'OK, and Meera is in', r.json);
  const kabir = newPerson('kabir');
  await kabir.run(['join', lineFor('Kabir'), '--json', ...from, '--no-folders']);
  r = await kabir.run(['join', '--json', ...from, '--agree', '--email-ok', '--answers', 'send']);
  check(r.json?.status === 'done', 'Kabir (acme.com) the same');

  log('\n3. Sam (outside.io) goes through the list, and unticks two');
  const inv = await owner.run(['invite', 'Sam', '--email', 'sam@outside.io', '--json']);
  const sam = newPerson('sam');
  const docs = path.join(sam.home, 'Projects', 'atlas');
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'status.md'), 'Atlas went live on Monday.\n');
  const samLine = inv.json?.line ?? inv.stdout;
  r = await sam.run(['join', samLine, '--json', ...from, '--folders', docs, '--answers', 'approve']);
  check(r.json?.status === 'needs-answer' && r.json.question?.id === 'permissions' && r.json.question.items?.length === 6, 'Sam is asked about every one', r.json);
  r = await sam.run(['join', '--json', ...from, '--agree']);
  check(r.json?.status !== 'done', 'Sam can’t skip the list with OK', r.json?.question?.problem ?? r.json?.message);
  r = await sam.run(['join', '--json', ...from, '--allow', 'answers,tasks']);
  check(r.json?.status === 'needs-answer', 'part of the list isn’t an answer: Sam is asked again', r.json?.question?.problem);
  r = await sam.run(['join', '--json', ...from, '--allow', 'answers,tasks,owner-traces,receipts', '--dont-allow', 'owner-reads,code-red', '--email-ok']);
  check(r.json?.status === 'done', 'Sam’s own ticks, and Sam is in', r.json);

  log('\n4. The board holds everyone to it');
  await meera.run(['send', 'Sam', 'lunch at one?', '--json']);
  r = await owner.run(['read', 'Sam', '--with', 'Meera', '--json']);
  check(r.code !== 0 && r.json?.status === 'error', 'the owner’s `read Sam --with Meera` is refused', r.json);
  const oc = clientOf(owner);
  const pid = async n => (await oc.people()).people.find(p => p.name === n).id;
  const [samId, meeraId] = [await pid('Sam'), await pid('Meera')];
  const direct = await oc.history([samId, meeraId].sort().join('|')).then(x => x.status, e => e.code);
  check(direct === 'forbidden', 'asked straight, without the command, the board itself refuses', direct);
  r = await owner.run(['inbox', '--everyone', '--json']);
  check(r.json && !JSON.stringify(r.json).includes('Meera and Sam') && !(r.json.threads ?? r.json.conversations ?? []).some(t => JSON.stringify(t).includes(samId) && JSON.stringify(t).includes(meeraId)), 'their conversation isn’t in the owner’s list');
  const e = await all();
  const row = e?.people?.find(p => p.name === 'Sam');
  check(row && row.no.join() === 'owner-reads,code-red' && row.inside === false, 'the owner sees what Sam doesn’t allow', row);
  r = await owner.run(['permissions', 'everyone']);
  log(r.stdout.trimEnd().split('\n').map(l => `      ${l}`).join('\n'));

  log('\n5. Code Red on: a task to Sam waits as a card, and never runs by itself');
  // The stand-in: a task’s run says it’s done; an answer reads one file first, then says what it found.
  standin = await startStandin(body => {
    if (/"name":"mcp__[^"]*read"/.test(JSON.stringify(body.tools ?? []))) {
      const tool = body.tools.find(t => /read$/.test(t.name)).name;
      return toolResults(body).length ? { text: 'Atlas went live on Monday.' } : { tool, input: { path: path.join(docs, 'status.md') } };
    }
    return { text: 'The task ran by itself.\n\nRESULT: done' };
  });
  const sc = clientOf(sam);
  turnedOn(sam.tp, { path: sam.env.PATH, at: Date.now() });
  const samBackend = openBackend(sam.tp, sc);
  // Sam's own throwaway HOME: with no login saved, the answerer's Claude Code runs on that HOME's folder, never this Mac's.
  const answerer = new Answerer({ home: sam.tp, backend: samBackend, env: { ...process.env, HOME: sam.home }, extraEnv: standin.env, allowApiKey: true });
  hub = new LineHub({ home: sam.tp, backend: samBackend, answerer, tickMs: 500, runnerOptions: { userHome: sam.home, extraEnv: standin.env, allowApiKey: true } }).start();
  const chat = openChat(hub);
  await until(() => chat.last.line?.state === 'live');
  const task = async words => (await oc.send(samId, words, { kind: 'task' })).id;
  const runsOf = async mid => (await sc.call('query', api.runs.list, { limit: 100 })).runs.filter(x => x.mid === mid);
  const rules = await owner.run(['rules', JSON.stringify({ messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 300, retention_days: 90 } }), '--json']);
  check(rules.code === 0, 'the team’s rules let anyone give anyone a task (a new software team starts with tasks inside a group)', rules.code === 0 ? undefined : (rules.json ?? rules.stderr.slice(-300)));
  // The owner's own command, with the key setup made (test/touch-id-standin.mjs: no window, never this Mac's chip).
  const red = await owner.run(['code-red', 'on', '--json']);
  check(red.json?.changed || red.json?.code_red === 'on' || red.json?.on, 'the owner switches Code Red on', red.json ?? red.stderr.slice(-300));
  await until(() => hub.runner?.status?.().code_red === 'on' || chat.last.code_red?.on, 10_000);
  // Sam's laptop is set to let things go by themselves here, so what holds the task back is Sam's no and nothing else.
  const mode = readLocks(sam.tp).locks.mode;
  await sam.run(['locks', 'mode', 'send', '--json']);
  check(readLocks(sam.tp).locks.mode === 'send', `for this step Sam’s laptop lets things go by themselves (it was on "${mode}")`);
  const t1 = await task('Check the staging page still loads.');
  const c1 = await chat.card(n => n.id === t1);
  check(/you chose not to let tasks run by themselves/.test(c1?.run_note), 'the task is a card on Sam’s laptop, and says why', c1?.run_note);
  await new Promise(x => setTimeout(x, 6000));
  check((await runsOf(t1)).length === 0, 'six seconds on, the board has no run for it');
  // And a laptop that asks the board anyway, past its own check.
  const forced = await samBackend.runs.start(t1, `r_${randomBytes(12).toString('hex')}`).catch(e => ({ ok: false, why: e.code ?? e.message }));
  check(!forced.ok && (await runsOf(t1)).length === 0, 'asked to start it anyway, the board refuses', forced);
  await sam.run(['locks', 'mode', mode, '--json']);

  log('\n6. Sam ticks both back');
  r = await sam.run(['permissions', 'yes', 'owner-reads', 'code-red', '--json']);
  check(r.code === 0, 'telepathy permissions yes owner-reads code-red', r.json);
  r = await owner.run(['read', 'Sam', '--with', 'Meera', '--json']);
  check(r.code === 0 && r.json?.status !== 'error', 'the owner can read it now', r.json?.status ?? r.json?.messages?.length);
  check((await until(async () => (await all())?.people?.find(p => p.name === 'Sam')?.no.length === 0, 5000)) !== null, 'and the owner sees the change');
  // Sam chose to approve things first, so a task still asks until there's a rule: that's the laptop's own setting.
  const locks = readLocks(sam.tp).locks;
  r = await sam.run(['locks', 'mode', 'send', '--json']);
  log(`      (Sam’s laptop was on "${locks.mode}"; for this check: ${r.json?.mode ?? r.json?.locks?.mode ?? r.stdout.trim()})`);
  const t2 = await task('Check the staging page loads now.');
  const done = await until(async () => (await runsOf(t2)).find(x => !['running', 'stopping'].includes(x.state)));
  check(done?.state === 'done', 'the next task ran by itself, and is done', done && { state: done.state, why: done.why ?? null });
  await sam.run(['locks', 'mode', 'approve', '--json']);

  log('\n7. Smart rules: the second yes in a row to Kabir’s questions asks once');
  const kc = clientOf(kabir);
  const kabirId = kc.me ? (await kc.people()).people.find(p => p.name === 'Kabir').id : null;
  const askSam = async words => (await kc.send(samId, words, { kind: 'question' })).id;
  const draftFor = q => chat.card(n => n.kind === 'draft' && n.question_id === q);
  const answered = async q => (await kc.call('query', api.board.one, { id: q })).message?.answered_by ?? null;
  const q1 = await askSam('Is Atlas live?');
  const d1 = await draftFor(q1);
  check(!!d1, 'the first answer waits as a draft', d1?.files);
  await chat.press('send-draft', { id: d1.id });
  check(!(chat.last.auto?.asks ?? []).length, 'after one yes, nothing is asked');
  const q2 = await askSam('Which day did Atlas go live?');
  const d2 = await draftFor(q2);
  await chat.press('send-draft', { id: d2.id });
  const asked = await until(() => chat.last.auto?.asks?.[0], 5000);
  check(!!asked, 'after the second, it asks', asked?.words);
  check((await chat.press('auto-yes', { id: asked.id })).ok, 'Yes, automatically');
  const q3 = await askSam('Did Atlas go live on Monday?');
  check(!!(await until(() => answered(q3))), 'the third answer went by itself');
  check(!(await until(() => [...chat.cards.values()].find(n => n.kind === 'draft' && n.question_id === q3), 1000)), 'with no draft to press');
  r = await sam.run(['permissions']);
  log(r.stdout.trimEnd().split('\n').map(l => `      ${l}`).join('\n'));
  r = await sam.run(['permissions', 'auto', 'off', 'Kabir', '--json']);
  check(r.code === 0, 'telepathy permissions auto off Kabir', r.json);
  const q4 = await askSam('And is it still live?');
  check(!!(await draftFor(q4)), 'the fourth waits as a draft again');
  check((await answered(q4)) === null, 'nothing went to Kabir');

  log('\n8. A rule never beats a no');
  await sam.run(['permissions', 'auto', 'on', 'Kabir', '--json']);
  await sam.run(['permissions', 'no', 'answers', '--json']);
  const q5 = await askSam('Is Atlas live today?');
  check(!!(await draftFor(q5)), 'with a rule for Kabir and "answers by itself" off, it waits as a draft');
  check((await answered(q5)) === null, 'nothing went to Kabir');
  log(`\n${kabirId ? '' : 'Kabir wasn’t found. '}${failed ? `${failed} FAILED` : 'All passed'}`);
} catch (err) {
  failed++;
  log(`FAIL  the check couldn’t go on: ${err.stack}`);
} finally {
  await stopAll();
}
process.exit(failed ? 1 : 0);
