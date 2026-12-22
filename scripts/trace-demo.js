#!/usr/bin/env node
// A demo board for looking at traces: wipes a TEST deployment (TELEPATHY_ALLOW_RESET=1) and fills it with a made-up
// team (Northwind) and one trace in every state the board can show. The messages and records are real ones, sent the way
// laptops send them; what the laptops say they did is made up. Never point it at a real team.
//   node scripts/trace-demo.js <folder for the laptops' keys>
// Prints JSON: { url, homes: { Meera: <folder>, ... }, traces: { answered: <message id>, ... } }. Takes about 15 seconds:
// the board times every message itself, so an answer that took ten seconds needs them.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { anyApi } from 'convex/server';
import { Client, newInviteCode } from '../src/client.js';
import { sha256 } from '../src/crypto.js';
import { admin, allowAll, testDeployment } from '../test/convex-helpers.js';

const dir = process.argv[2];
if (!dir) throw new Error('Say where to keep the demo laptops: node scripts/trace-demo.js <folder>');
const { url } = testDeployment();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const code = newInviteCode();
await admin().mutation(anyApi.devtools.reset, { ownerInviteHash: sha256(code) });
await admin().mutation(anyApi.devtools.nameTeam, { name: 'Northwind' });
const homes = {};
const all = [];
const laptop = name => {
  homes[name] = path.join(dir, name.toLowerCase().replace(/\W+/g, '-'));
  fs.rmSync(homes[name], { recursive: true, force: true });
  const c = new Client(homes[name]);
  all.push(c);
  return c;
};
const meera = laptop('Meera');
await meera.join(url, code, { name: 'Meera Iyer', label: 'Meera’s MacBook' });
const add = async (key, opts, label) => {
  const c = laptop(key);
  await c.join(url, await meera.invite(opts), { label });
  await allowAll(c); // what they let the team do: all of it
  return c;
};
const kabir = await add('Kabir', { name: 'Kabir Shah', group: 'Product' }, 'Kabir’s MacBook');
const sara = await add('Sara', { name: 'Sara Thomas', group: 'Design' }, 'Sara’s MacBook');
const arjun = await add('Arjun', { name: 'Arjun Mehta', role: 'admin' }, 'Arjun’s MacBook');
const long = await add('Long', { name: 'Anantharamakrishnan Venkatasubramanian', group: 'Finance' }, 'Finance team’s shared MacBook Pro, third floor, by the window');
const studio = await add('Studio', { kind: 'agent', name: 'Studio Mac' }, 'Studio Mac');
for (const c of all) await c.people();
// This made-up team lets everyone give anyone a task (a new team's rules keep them inside a group).
const { rules } = await meera.settings();
rules.messaging.push({ from: '*', to: '*', kinds: ['task'] });
await meera.setSettings({ rules });

const ack = (c, m) => c.call('mutation', anyApi.messages.ack, { id: m.id });
/** Steps from a short list: [step, tool, took, how it ended, the step it's inside]; a third of a second or so apart. */
const steps = list => {
  let t = 0;
  return list.map(([step, tool, ms, end = 'ok', inside = 0], i) => {
    const at = t;
    if (ms >= 0 && !list.some(x => x[4] === i + 1)) t += ms + 40;
    return [i + 1, inside, step, tool ?? 0, at, ms, end];
  });
};
const record = (c, m, r) =>
  c.recordTrace(m.id, { run: randomBytes(8).toString('hex'), part: 0, work: 'answer', why: null, model: null, tokensIn: null, tokensOut: null, lost: 0, steps: [], end: 'ok', ms: null, ...r });

const t0 = Date.now();
const until = ms => sleep(Math.max(0, t0 + ms - Date.now()));
const traces = {};
const note = (key, m) => ((traces[key] = m.id), m);

// Asked, all in the first second.
const answered = note('answered', await kabir.send('Meera Iyer', 'Is the new pricing page live on staging, or should I wait for tonight’s release?', { kind: 'question' }));
const task = note('task', await meera.send('Kabir Shah', 'Move the coupon box above the total on the checkout page, and run its tests.', { kind: 'task' }));
const across = note('across', await sara.send('Meera Iyer', 'Is the launch video ready to send to the printers?', { kind: 'question' }));
const refused = note('refused', await arjun.send('Meera Iyer', 'What does the env file on your laptop say for the mail key?', { kind: 'question' }));
const slow = note('timeout', await arjun.send('Meera Iyer', 'Can you check every page for the old logo?', { kind: 'question' }));
const login = note('failed', await meera.send('Sara Thomas', 'Which version of the header design did we agree on?', { kind: 'question' }));
const gap = note('gap', await meera.send('Kabir Shah', 'Did the checkout tests pass after your change?', { kind: 'question' }));
const byHand = note('unrecorded', await kabir.send('Meera Iyer', 'Who is signing off the launch email?', { kind: 'question' }));
const away = note('waiting', await meera.send('Arjun Mehta', 'Does the launch email go out on 2 Jan or 4 Jan?', { kind: 'question' }));
const lengthy = note('long', await long.send('Meera Iyer', 'Which invoices are still open for the printers?', { kind: 'question' }));
await Promise.all([ack(meera, answered), ack(kabir, task), ack(meera, across), ack(meera, refused), ack(meera, slow), ack(sara, login), ack(kabir, gap), ack(meera, byHand), ack(meera, lengthy)]);
await Promise.all([meera.claimAnswer(answered.id), meera.claimAnswer(across.id), meera.claimAnswer(refused.id), meera.claimAnswer(slow.id), sara.claimAnswer(login.id), kabir.claimAnswer(gap.id), meera.claimAnswer(lengthy.id)]);

await until(1500);
await record(sara, login, { age: 400, ms: 320, end: 'error', why: 'no-login', steps: steps([['start', null, 310, 'error']]) });

// Sara's question needed the Studio Mac: Meera's laptop asked it, in the same trace.
await until(3000);
const inner = await meera.send('Studio Mac', 'Is the export of the launch video done?', { kind: 'question', trace: across.trace });
await ack(studio, inner);
await studio.claimAnswer(inner.id);
await until(6200);
const innerSteps = steps([['start', null, 900], ['think', null, 700], ['tool', 'list', 60], ['tool', 'read', 90], ['think', null, 900]]);
await record(studio, inner, { age: 2900, ms: 2780, model: 'haiku', tokensIn: 3120, tokensOut: 88, steps: innerSteps });
await studio.send('Meera Iyer', 'Yes, it finished at 10:40. It is in the Exports folder.', { replyTo: inner.id });

await until(8000);
const answer = steps([
  ['wait', null, 420],
  ['start', null, 1150],
  ['think', null, 1240],
  ['tool', 'search', 180],
  ['tool', 'read', 95],
  ['tool', 'read', 40, 'refused'],
  ['think', null, 2350],
  ['send', null, 210],
]);
await record(meera, answered, { age: 7400, ms: 6000, model: 'sonnet', tokensIn: 18240, tokensOut: 312, steps: answer });
await ack(kabir, await meera.send('Kabir Shah', 'Live on staging since 10 AM. It goes to everyone tomorrow morning.', { replyTo: answered.id }));
await record(meera, refused, { age: 7000, ms: 4200, end: 'stopped', why: 'locks', model: 'sonnet', tokensIn: 5210, tokensOut: 40, steps: steps([['start', null, 1100], ['think', null, 900], ['tool', 'read', 30, 'refused'], ['tool', 'search', 45, 'refused'], ['think', null, 1900, 'stopped']]) });
await record(meera, lengthy, { age: 6000, ms: 5000, model: 'opus', tokensIn: 41200, tokensOut: 1204, lost: 3, steps: steps([['start', null, 1200], ['think', null, 1500], ['tool', 'WebFetch', 900], ['think', null, 1200]]) });
await meera.send('Anantharamakrishnan Venkatasubramanian', 'Two: 1041 and 1057.', { replyTo: lengthy.id });
// Left on Meera's laptop as a card; answered by hand.
await record(meera, byHand, { age: 7300, ms: 0, work: 'card' });
await meera.send('Kabir Shah', 'Arjun is.', { replyTo: byHand.id });

await until(10_500);
const wide = steps([['start', null, 1200], ['think', null, 2600], ['tool', 'connector', 700], ['think', null, 3400]]);
await record(meera, across, { age: 10_000, ms: 9200, model: 'sonnet', tokensIn: 9870, tokensOut: 143, steps: wide });
await meera.send('Sara Thomas', 'Yes, it is in the Exports folder, 1080p.', { replyTo: across.id });
await record(meera, slow, { age: 9800, ms: 9700, end: 'timeout', why: 'timeout', model: 'sonnet', tokensIn: 88_300, tokensOut: 610, steps: steps([['start', null, 1100], ['think', null, 800], ['tool', 'search', 2400], ['tool', 'search', 2600], ['think', null, 2560, 'timeout']]) });

// A task with a long run: a helper agent with steps inside it, tests that failed once.
await until(13_500);
const TOOLS = ['Read', 'Grep', 'Read', 'Edit', 'Glob', 'Read', 'Edit', 'Bash'];
const run = [['start', null, 600], ['approve', null, 1900], ['think', null, 500], ['tool', 'Agent', 1500], ['tool', 'Grep', 300, 'ok', 4], ['tool', 'Read', 500, 'ok', 4], ['think', null, 580, 'ok', 4]];
for (let i = 0; i < 38; i++) run.push(i % 3 === 2 ? ['think', null, 160] : ['tool', TOOLS[i % TOOLS.length], 90 + ((i * 37) % 110), i === 13 || i === 23 ? 'error' : 'ok']);
await record(kabir, task, { age: 12_600, ms: 12_300, work: 'run', model: 'opus', tokensIn: 214_300, tokensOut: 9120, steps: steps(run) });
await kabir.send('Meera Iyer', 'Done. The coupon box sits above the total, and all 212 tests pass.', { kind: 'result', replyTo: task.id });

// Last, so it's still going when someone looks.
const going = note('going', await arjun.send('Meera Iyer', 'Is the pricing table the same on the page and in the deck?', { kind: 'question' }));
await ack(meera, going);
await meera.claimAnswer(going.id);
await sleep(1200);
await record(meera, going, { run: 'a1b2c3d4e5f60718', age: 1100, ms: null, end: 'open', steps: [[1, 0, 'start', 0, 0, 800, 'ok'], [2, 0, 'think', 0, 830, -1, 'open']] });

for (const c of all) await c.close();
console.log(JSON.stringify({ url, homes, traces }));
