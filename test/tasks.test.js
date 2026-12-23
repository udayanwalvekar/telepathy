// Tasks as records (agent notes parity, step 2; Udayan, 22 Dec 2026: "Build everything that AgentNotes has into this,
// as is"). On a real board:
//   - a task waits as "Not started yet", and nothing runs it by itself
//   - one taker: a Reply in one chat makes Ask Claude in another refuse with the reason, on one laptop and across two;
//     two takes at once give exactly one winner, 50 times in a row
//   - every change of state is one write (a refused reply leaves no message and no change), and every task reaches an
//     end its sender hears about: done, blocked, failed, cancelled, expired (nobody took it), unknown (nothing heard)
//   - tasks to yourself; each person's list of who may give them tasks; "what happened to my task?"
import './no-keychain.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { anyApi } from 'convex/server';
import { Client } from '../src/client.js';
import { admin, freshTeam, takeBoardLines, tmpHome, waitFor } from './convex-helpers.js';
// Namespace imports: run against older code, a missing piece fails its own test rather than the whole file.
import * as words from '../plugin/hooks/tasks.js';
import * as line from '../src/line.js';
import * as tasks from '../src/tasks.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const closers = [];
after(() => closers.splice(0).forEach(c => c()));

/** One open chat on a laptop's helper, as the add-on sees it: `pid` is its Claude Code process. */
function chat(home, session, pid) {
  const input = new PassThrough();
  const output = new PassThrough();
  const events = [];
  let buf = '';
  output.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      events.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  line.runLine({ home, session, pid, input, output, onExit: () => {}, signals: false });
  let req = 0;
  closers.push(() => input.end());
  return {
    events,
    view: () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [],
    has: id => (events.filter(e => e.type === 'view').at(-1)?.notes ?? []).some(n => n.id === id),
    state: () => events.filter(e => e.type === 'line').at(-1)?.state,
    news: () => events.filter(e => e.type === 'task'),
    async ask(cmd) {
      const r = ++req;
      input.write(JSON.stringify({ ...cmd, req: r }) + '\n');
      await waitFor(() => events.some(e => e.type === 'result' && e.req === r));
      return events.find(e => e.type === 'result' && e.req === r);
    },
  };
}

/** The command, as Claude runs it in one chat (`chat`, the helper's name for that chat). */
function cli(home, args, chat = 'chat-k1') {
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), ...args, '--json'], {
    env: { ...process.env, TELEPATHY_HOME: home, TELEPATHY_CHAT: chat },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const last = r.stdout.trim().split('\n').at(-1);
  return { code: r.status, json: last ? JSON.parse(last) : null, stderr: r.stderr };
}

let team, owner, kabir, kabir2, meera, u, k1, k2, kb;
const all = [];
before(async () => {
  team = await freshTeam();
  owner = team.owner;
  kabir = await team.add('Kabir', { group: 'Product' });
  meera = await team.add('Meera', { group: 'Product' });
  // Kabir's second laptop, added with a line from his first.
  kabir2 = new Client(tmpHome());
  assert.equal((await kabir2.join(team.url, await kabir.invite({ kind: 'laptop' }), { label: 'Kabir’s Mac mini' })).status, 'active');
  await takeBoardLines(kabir);
  all.push(owner, kabir, kabir2, meera);
  for (const c of all) await c.people();
  // Tasks between anyone (the team's default is within a group).
  await owner.setSettings({ rules: { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 1000, retention_days: 90 } } });
  // Udayan's chat that sends tasks; two chats on Kabir's first laptop, one on his second.
  u = chat(owner.dir, 'chat-u', process.ppid);
  k1 = chat(kabir.dir, 'chat-k1', process.pid);
  k2 = chat(kabir.dir, 'chat-k2', process.pid);
  kb = chat(kabir2.dir, 'chat-kb', process.pid);
  await waitFor(() => [u, k1, k2, kb].every(c => c.state() === 'live'), 10_000);
});
after(() => team.cleanup(all));

const give = async (text, to = 'Kabir', from = owner) => {
  const m = await from.send(to, text, { kind: 'task', chat: process.ppid });
  if (to === 'Kabir') await waitFor(() => k1.has(m.id) && kb.has(m.id));
  return m;
};
// A fresh client for each read: the live client's one-shot query can answer from its cache when asked the same thing
// twice in a row, which would hide a change. (A fresh one renews its pass, which lasts seconds on a test board.)
const taskOf = async id => {
  const fresh = new Client(owner.dir);
  try {
    return (await fresh.message(id)).message.task;
  } finally {
    await fresh.close();
  }
};
const sweep = () => admin().mutation(anyApi.crons.sweep, {});

describe('a task waits for a person: nothing runs it by itself', () => {
  it('it shows "Not started yet", on both of Kabir’s laptops, and stays so', async () => {
    const m = await give('Fix the flaky coupon test in checkout');
    await sleep(800);
    const t = await taskOf(m.id);
    assert.equal(t.state, 'waiting');
    assert.equal(words.taskWords(t, { who: 'Kabir' }), 'Not started yet');
    assert.deepEqual([k1.has(m.id), kb.has(m.id)], [true, true]);
  });
});

describe('one taker', () => {
  it('a Reply in one chat: Ask Claude in another chat on that laptop refuses, saying why', async () => {
    const m = await give('Bump the checkout timeout to 30 s');
    assert.equal((await k1.ask({ op: 'take', id: m.id, how: 'reply' })).ok, true);
    const r = await k2.ask({ op: 'take', id: m.id, how: 'ask' });
    assert.deepEqual([r.ok, r.error], [false, 'Another chat of yours already has this task.']);
    assert.equal((await k1.ask({ op: 'reply', id: m.id, text: 'Done, it’s 30 s now.' })).ok, true);
    const t = await taskOf(m.id);
    assert.deepEqual([t.state, t.how, words.taskWords(t, { who: 'Kabir', clock: () => '10:42' })], ['done', 'reply', 'Kabir replied 10:42']);
    // His other laptop drops the card, and Ask Claude there refuses with why.
    await waitFor(() => !kb.has(m.id), 3000);
    const there = await tasks.takeTask(kabir2, m.id, 'claude', 'chat-kb');
    assert.deepEqual([there.ok, words.takeRefusal(there.why, there.state)], [false, 'This task is done already.']);
  });

  it('Ask Claude on one laptop: the other laptop’s card goes, and a reply from it is refused with nothing kept', async () => {
    const m = await give('Rename the pricing flag');
    assert.equal((await kb.ask({ op: 'take', id: m.id, how: 'ask' })).ok, true);
    assert.equal((await taskOf(m.id)).state, 'running');
    await waitFor(() => !k1.has(m.id), 3000);
    await assert.rejects(kabir.send(owner.identity.pid, 'On it from here', { kind: 'result', replyTo: m.id, session: 'chat-k1' }), e => e.code === 'taken' && /other laptop/.test(e.message));
    const thread = [owner.identity.pid, kabir.identity.pid].sort().join('|');
    assert.equal((await owner.history(thread)).messages.some(x => x.reply_to === m.id), false, 'the refused reply wasn’t kept');
    assert.equal((await taskOf(m.id)).state, 'running');
    // Claude on the second laptop couldn't take it after all: it's given back, and waits again.
    assert.equal((await kb.ask({ op: 'untake', id: m.id })).ok, true);
    assert.equal((await taskOf(m.id)).state, 'waiting');
  });

  it('two takes at once, from Kabir’s two laptops: exactly one wins, 50 times in a row', async () => {
    const ids = [];
    for (let i = 0; i < 50; i++) ids.push((await owner.send('Kabir', `Race ${i}`, { kind: 'task' })).id);
    let lost = 0;
    for (const id of ids) {
      const both = await Promise.all([tasks.takeTask(kabir, id, 'command', 'chat-a'), tasks.takeTask(kabir2, id, 'command', 'chat-b')]);
      assert.equal(both.filter(r => r.ok).length, 1, id);
      const loser = both.find(r => !r.ok);
      assert.equal(loser.why, 'other-laptop');
      lost++;
    }
    assert.equal(lost, 50);
  });
});

describe('every change is told, and every task ends', () => {
  it('Ask Claude, then the person says it’s done: one write, and the sender’s chat hears it', async () => {
    const m = await give('Update the release notes for 2.4');
    assert.equal((await k1.ask({ op: 'take', id: m.id, how: 'ask' })).ok, true);
    assert.equal((await k1.ask({ op: 'done', id: m.id, how: 'ask' })).ok, true);
    const r = cli(kabir.dir, ['task', 'done', m.id, 'Release notes updated in docs/releases/2.4.md']);
    assert.equal(r.code, 0, r.stderr + JSON.stringify(r.json));
    const t = await taskOf(m.id);
    assert.deepEqual([t.state, t.how], ['done', 'claude']);
    assert.ok(t.result, 'its result is the message that ended it');
    await waitFor(() => u.news().some(e => e.id === m.id && e.state === 'done'), 3000);
    assert.equal(u.news().find(e => e.id === m.id).text, 'Your task to Kabir: done');
  });

  it('blocked and didn’t finish need a reason, and the sender hears each', async () => {
    const b = await give('Ship the new onboarding emails');
    assert.equal(cli(kabir.dir, ['task', 'blocked', b.id]).json.code, 'bad-request');
    assert.equal(cli(kabir.dir, ['task', 'blocked', b.id, 'I need the final copy from Meera first']).code, 0);
    const f = await give('Move the cron to 2 AM');
    await kabir.send(owner.identity.pid, 'The host refused the change', { kind: 'result', replyTo: f.id, ends: 'failed' });
    assert.deepEqual([(await taskOf(b.id)).state, (await taskOf(f.id)).state], ['blocked', 'failed']);
    await waitFor(() => u.news().some(e => e.id === b.id) && u.news().some(e => e.id === f.id), 3000);
    assert.deepEqual(
      [u.news().find(e => e.id === b.id).text, u.news().find(e => e.id === f.id).text],
      ['Your task to Kabir is blocked: their result says why', 'Your task to Kabir didn’t finish: their result says why'],
    );
  });

  it('its sender calls it off: it ends, and its card goes from Kabir’s chats', async () => {
    const m = await give('Clean up the old feature flags');
    const r = cli(owner.dir, ['task', 'cancel', m.id]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal((await taskOf(m.id)).state, 'cancelled');
    await waitFor(() => !k1.has(m.id) && !kb.has(m.id), 3000);
    assert.equal((await tasks.takeTask(kabir, m.id, 'claude', 'chat-k1')).why, 'ended');
    assert.equal(cli(kabir.dir, ['task', 'cancel', m.id]).json.code, 'forbidden', 'only whoever gave it');
  });

  it('nobody takes it in 3 days: it expires, and the sender gets a card saying so', async () => {
    const m = await give('Archive last quarter’s dashboards');
    await admin().mutation(anyApi.devtools.ageTask, { mid: m.id, ms: 3 * 86_400_000 + 1000 });
    await sweep();
    const t = await taskOf(m.id);
    assert.deepEqual([t.state, t.why], ['expired', 'nobody-took-it']);
    await waitFor(() => u.view().some(n => n.id === `t_${m.id}_expired`), 3000);
    const card = u.view().find(n => n.id === `t_${m.id}_expired`);
    assert.deepEqual([card.board_line, card.text], ['task-ended', 'Your task to Kabir ended: nobody took it within 3 days']);
    await waitFor(() => !k1.has(m.id), 3000);
  });

  it('taken, then nothing heard for a day: "not sure how it ended", told; a late end still settles it', async () => {
    const m = await give('Check the export job’s memory use');
    assert.equal((await tasks.takeTask(kabir, m.id, 'command')).ok, true);
    await admin().mutation(anyApi.devtools.ageTask, { mid: m.id, ms: 86_400_000 + 1000 });
    await sweep();
    assert.deepEqual([(await taskOf(m.id)).state, (await taskOf(m.id)).why], ['unknown', 'no-end-heard']);
    await waitFor(() => u.view().some(n => n.id === `t_${m.id}_unknown`), 3000);
    assert.equal(cli(kabir.dir, ['task', 'done', m.id, 'It peaks at 2 GB; fine.']).code, 0);
    assert.equal((await taskOf(m.id)).state, 'done');
  });

  it('a task from before tasks had records gets one at the next sweep, so it can end too', async () => {
    const m = await give('An old task');
    await admin().mutation(anyApi.devtools.untask, { mid: m.id });
    await sweep();
    assert.equal((await taskOf(m.id)).state, 'waiting');
  });
});

describe('one taker holds up when chats close, and nothing is lost', () => {
  // A process that has already ended: its number stands for a chat that was closed or restarted.
  const gone = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
  const open = `chat-${process.pid}`;
  const closed = `chat-${gone}`;

  it('the board names the chat that has a task to its own laptop, and takes it over only for a chat that’s gone', async () => {
    const m = await give('Tidy the release checklist');
    assert.equal((await tasks.takeTask(kabir, m.id, 'claude', open)).ok, true);
    const r = await tasks.takeTask(kabir, m.id, 'claude', 'chat-other');
    assert.deepEqual([r.ok, r.why, r.holder], [false, 'another-chat', open]);
    assert.equal((await tasks.takeOrTakeOver(kabir, m.id, 'claude', 'chat-other')).ok, false, 'that chat is still open');
    const n = await give('Tidy the release checklist again');
    assert.equal((await tasks.takeTask(kabir, n.id, 'claude', closed)).ok, true);
    assert.equal((await tasks.takeOrTakeOver(kabir, n.id, 'claude', 'chat-new')).ok, true, 'a closed chat’s task is taken over');
    const other = await tasks.takeTask(kabir2, n.id, 'claude', closed, 'chat-new');
    assert.deepEqual([other.ok, other.why], [false, 'other-laptop'], 'another laptop never takes over');
  });

  it('a reply from the command goes with its chat: refused while another open chat has the task, taken over from a closed one', async () => {
    const m = await give('Rotate the staging certificate');
    assert.equal((await tasks.takeTask(kabir, m.id, 'claude', open)).ok, true);
    const r = cli(kabir.dir, ['reply', m.id, 'Rotated it'], 'chat-elsewhere');
    assert.deepEqual([r.code, r.json.code, r.json.message], [1, 'taken', 'Another chat of yours already has this task.']);
    assert.equal((await taskOf(m.id)).state, 'running');
    const n = await give('Rotate the production certificate');
    assert.equal((await tasks.takeTask(kabir, n.id, 'claude', closed)).ok, true);
    const ok = cli(kabir.dir, ['task', 'done', n.id, 'Rotated it'], 'chat-elsewhere');
    assert.equal(ok.code, 0, ok.stderr + JSON.stringify(ok.json));
    assert.equal((await taskOf(n.id)).state, 'done');
  });

  it('tasks that end in one sweep each get their own time, so a sender’s live read never skips one', async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await give(`Old task ${i}`)).id);
    for (const id of ids) await admin().mutation(anyApi.devtools.ageTask, { mid: id, ms: 3 * 86_400_000 + 1000 });
    await sweep();
    const times = [];
    for (const id of ids) times.push((await taskOf(id)).at);
    assert.equal(new Set(times).size, 3, JSON.stringify(times));
  });

  it('a guest can’t send anything, a task to themselves included', async () => {
    const gita = await team.add('Gita', { role: 'guest' });
    all.push(gita);
    await gita.people();
    await assert.rejects(gita.send('me', 'Note to self', { kind: 'task' }), e => e.code === 'rules' && /Guests can read but never send/.test(e.message));
  });
});

describe('review, round 2: take-over names the chat it checked, ends nobody wrote can be corrected, no news missed', () => {
  const dead = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);

  it('a take-over is for the very chat this laptop checked: one that took over since is still refused, named', async () => {
    const a = `chat-${dead()}`;
    const b = `chat-${process.pid}`;
    const m = await give('Update the status page copy');
    assert.equal((await tasks.takeTask(kabir, m.id, 'claude', a)).ok, true);
    assert.equal((await tasks.takeTask(kabir, m.id, 'claude', b, a)).ok, true, 'B takes over from A, which is gone');
    const late = await tasks.takeTask(kabir, m.id, 'claude', 'chat-c', a);
    assert.deepEqual([late.ok, late.why, late.holder], [false, 'another-chat', b], 'C checked A, but B has it now');
    await assert.rejects(
      kabir.send(owner.identity.pid, 'Done from C', { kind: 'result', replyTo: m.id, session: 'chat-c', takeOver: a }),
      e => e.code === 'taken' && e.holder === b,
    );
    assert.equal((await taskOf(m.id)).state, 'running');
  });

  it('"expired" isn’t final: its person’s late reply settles it', async () => {
    const m = await give('Rename the billing cron');
    await admin().mutation(anyApi.devtools.ageTask, { mid: m.id, ms: 3 * 86_400_000 + 1000 });
    await sweep();
    assert.equal((await taskOf(m.id)).state, 'expired');
    await kabir.send(owner.identity.pid, 'Renamed it on Monday, sorry for the silence', { kind: 'result', replyTo: m.id });
    const t = await taskOf(m.id);
    assert.deepEqual([t.state, t.how], ['done', 'reply']);
  });

  it('a task an older laptop handed to Claude (seen, never taken on the board) ends as "not sure", not "nobody took it"', async () => {
    const m = await give('Check the backup job');
    await kabir.markSeen(m.id, 'claude');
    await admin().mutation(anyApi.devtools.ageTask, { mid: m.id, ms: 3 * 86_400_000 + 1000 });
    await sweep();
    const t = await taskOf(m.id);
    assert.deepEqual([t.state, t.why], ['unknown', 'no-end-heard']);
  });

  it('the sender still hears an end written with an earlier time than one it already read (a sweep that finished late)', async () => {
    const m = await give('Prune the old preview builds');
    const sender = new Client(owner.dir);
    // This laptop's place is already a few seconds past the time the sweep will write.
    sender.keepCursor('tasks', Date.now() + 5000);
    const heard = [];
    let ready = false;
    const stop = sender.connect(() => {}, { onReady: () => (ready = true), onTask: t => heard.push(t) });
    closers.push(stop);
    await waitFor(() => ready);
    await admin().mutation(anyApi.devtools.ageTask, { mid: m.id, ms: 3 * 86_400_000 + 1000 });
    await sweep();
    await waitFor(() => heard.some(t => t.id === m.id && t.state === 'expired'), 4000);
    stop();
    await sender.close();
  });

  it('a cancel reaches the chat working on the task, and only that chat', async () => {
    const m = await give('Draft the incident summary');
    assert.equal((await k1.ask({ op: 'take', id: m.id, how: 'ask' })).ok, true);
    assert.equal((await k1.ask({ op: 'done', id: m.id, how: 'ask' })).ok, true);
    assert.equal(cli(owner.dir, ['task', 'cancel', m.id], 'chat-u').code, 0);
    await waitFor(() => k1.news().some(e => e.id === m.id && e.state === 'cancelled'), 4000);
    assert.equal(k1.news().find(e => e.id === m.id).text, 'Udayan called off the task this chat has. You can stop working on it.');
    await sleep(300);
    assert.equal(k2.news().some(e => e.id === m.id), false);
  });
});

describe('tasks to yourself, who may give you tasks, and "what happened to my task?"', () => {
  it('Kabir takes tasks only from Meera: Udayan is told plainly, Meera’s goes, his own to himself goes', async () => {
    let r = cli(kabir.dir, ['tasks', 'from', 'Meera']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.json.tasks_from, [meera.identity.pid]);
    await assert.rejects(owner.send('Kabir', 'Another one', { kind: 'task' }), e => e.code === 'rules' && e.message === 'Kabir doesn’t take tasks from you. Send it as a note, or ask them to add you.');
    assert.ok((await meera.send('Kabir', 'Review my pricing copy', { kind: 'task' })).id);
    assert.ok((await kabir.send('me', 'Rebuild the search index tonight', { kind: 'task' })).id, 'a task to yourself');
    assert.ok((await owner.send('Kabir', 'A plain note still goes')).id);
    r = cli(kabir.dir, ['tasks', 'from', 'everyone']);
    assert.equal(r.json.tasks_from, null);
  });

  it('a task to yourself goes even when the team’s rules allow no tasks', async () => {
    await owner.setSettings({ rules: { messaging: [{ from: '*', to: '*', kinds: ['note', 'question', 'result'] }], limits: { messages_per_hour: 1000 } } });
    try {
      const m = await owner.send('me', 'Rotate my laptop’s backups', { kind: 'task' });
      assert.equal((await taskOf(m.id)).state, 'waiting');
      await assert.rejects(owner.send('Kabir', 'Not allowed', { kind: 'task' }), e => e.code === 'rules');
    } finally {
      await owner.setSettings({ rules: { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 1000, retention_days: 90 } } });
    }
  });

  it('"what happened to my task?": each task with where it stands, in the board’s words; the owner sees everyone’s', async () => {
    const r = cli(owner.dir, ['tasks', '--with', 'Kabir']);
    assert.equal(r.code, 0, r.stderr);
    const by = Object.fromEntries(r.json.tasks.map(t => [t.state, t.words]));
    assert.equal(by.waiting, 'Not started yet');
    assert.match(by.done, /^(Kabir replied|Done) \d{1,2} \w{3,4} \d{4}, \d\d:\d\d$/, 'on this laptop’s own clock');
    assert.equal(by.cancelled.startsWith('Cancelled'), true);
    assert.equal(by.expired, 'Nobody took it within 3 days');
    assert.equal(r.json.tasks.some(t => 'text' in t), false, 'no one’s words');
    const one = cli(owner.dir, ['task', r.json.tasks[0].id]);
    assert.equal(one.json.task.id, r.json.tasks[0].id);
    assert.ok(cli(owner.dir, ['tasks', '--everyone']).json.tasks.some(t => t.from === meera.identity.pid), 'the owner sees Meera’s task to Kabir');
    assert.equal(cli(meera.dir, ['tasks', '--everyone']).json.code, 'forbidden');
  });
});

// Last in the file: its sixty tasks push the ones before off the lists above.
describe('after a busy few seconds', () => {
  it('more changes than the board gives at once, and a late one lands among them: heard, and each once', async () => {
    const busy = [];
    for (let i = 0; i < 60; i++) busy.push(await owner.send('Kabir', `Bump package ${i}`, { kind: 'task', chat: process.ppid }));
    const sender = new Client(owner.dir);
    sender.keepCursor('tasks', Date.now());
    const heard = [];
    const stop = sender.connect(() => {}, { onTask: t => heard.push(t) });
    try {
      await waitFor(() => busy.every(m => heard.some(t => t.id === m.id)), 8000);
      const times = busy.map(m => heard.find(t => t.id === m.id).at).sort((a, b) => a - b);
      const newest = heard.find(t => t.at === times.at(-1));
      // Written again with a time in the first half of the burst: well before the newest page.
      await admin().mutation(anyApi.devtools.ageTask, { mid: newest.id, ms: times.at(-1) - times[20] - 1 });
      await waitFor(() => heard.some(t => t.id === newest.id && t.at === times[20] + 1), 4000);
      assert.equal(new Set(heard.map(t => `${t.id}:${t.state}:${t.at}`)).size, heard.length, 'each change is heard once');
    } finally {
      stop();
      await sender.close();
    }
  });
});
