#!/usr/bin/env node
// A demo board for looking at the board page: wipes a TEST deployment (TELEPATHY_ALLOW_RESET=1) and fills it with a
// made-up team (Northwind) and two days of questions and answers. Never point it at a real team.
//   node scripts/board-demo.js <folder for the laptops' keys> [--tasks] [--code-red]
//     --tasks     two tasks Meera gave Kabir: one done, one he handed to Claude
//     --code-red  Code Red on, and one task running by itself on Kabir's laptop (look within a minute: after that the
//                 board says it isn't sure how the task ended, as it does when a laptop goes quiet)
// Prints JSON: { url, homes: { Meera: <folder>, ... } }. Each folder is that person's laptop (TELEPATHY_HOME).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { anyApi } from 'convex/server';
import { Client, newInviteCode } from '../src/client.js';
import { switchOnCodeRed } from '../src/code-red.js';
import { sha256 } from '../src/crypto.js';
import { giveHeadsUp, setProject } from '../src/speak-up.js';
import { takeTask } from '../src/tasks.js';
import { touchKey } from '../src/touch-id.js';
import { admin, allowAll, testDeployment } from '../test/convex-helpers.js';
import { standInTouch } from '../test/touch-id-standin.mjs';

const dir = process.argv[2];
if (!dir) throw new Error('Say where to keep the demo laptops: node scripts/board-demo.js <folder>');
const { url } = testDeployment();
const H = 3600_000;
const D = 24 * H;

const code = newInviteCode();
await admin().mutation(anyApi.devtools.reset, { ownerInviteHash: sha256(code) });
await admin().mutation(anyApi.devtools.nameTeam, { name: 'Northwind' });
const homes = {};
const laptop = name => {
  homes[name] = path.join(dir, name.toLowerCase().replace(/\W+/g, '-'));
  fs.rmSync(homes[name], { recursive: true, force: true });
  return new Client(homes[name]);
};
const meera = laptop('Meera');
await meera.join(url, code, { name: 'Meera Iyer', label: 'Meera’s MacBook' });
// Meera is the owner. What takes their Touch ID is answered by the tests' stand-in, so no window ever shows.
standInTouch(homes.Meera);
await admin().mutation(anyApi.codeRed.setOnKey, { public_key: await touchKey(homes.Meera), label: 'Meera’s MacBook' });
// The invite is the key: each laptop is in as soon as it joins.
const add = async (name, opts) => {
  const first = name.split(' ')[0];
  const c = laptop(first);
  await c.join(url, await meera.invite(opts), { label: `${first}’s MacBook` }); // or the board would show this Mac's own name
  await allowAll(c); // what they let the team do: all of it
  return c;
};
const arjun = await add('Arjun Mehta', { name: 'Arjun Mehta', role: 'admin' });
const kabir = await add('Kabir Shah', { name: 'Kabir Shah', group: 'Product' });
const sara = await add('Sara Thomas', { name: 'Sara Thomas', group: 'Design' });
const studio = laptop('Studio');
await studio.join(url, await meera.invite({ kind: 'agent', name: 'Studio Mac' }), { label: 'Studio Mac' });
for (const c of [arjun, kabir, sara, studio]) await c.people();
// This made-up team lets everyone give anyone a task (a new team's rules keep them inside a group).
const { rules } = await meera.settings();
rules.messaging.push({ from: '*', to: '*', kinds: ['task'] });
await meera.setSettings({ rules });

// When it was sent, as a clock time on a day before today: how long ago that is.
const at = (daysAgo, h, m = 0) => {
  const t = new Date();
  t.setDate(t.getDate() - daysAgo);
  t.setHours(h, m, 0, 0);
  return Date.now() - t.getTime();
};
// The one project agents speak up about. It was listed, and everyone joined, longer ago than messages are kept: the
// board's own lines about that are gone.
const WEB = 'github.com/northwind/web';
await setProject(meera, WEB, true);
await admin().mutation(anyApi.crons.sweep, { now: Date.now() + 91 * D });
// Messages, oldest first. ago: how long ago it was sent; seen: it reached the other person's laptop; the last number
// is the message it answers; 'heads-up': their agent sent it by itself.
const script = [
  [arjun, 'Kabir Shah', 'question', 'Which test card works on staging checkout? Mine gets declined.', at(2, 15, 10), true],
  [kabir, 'Arjun Mehta', 'note', 'Use the one in docs/testing.md, the card ending 4242. Any future date works.', at(2, 15, 11), true, 0],
  [kabir, 'Meera Iyer', 'question', 'Is the new pricing page live on staging, or should I wait for tonight’s release?', at(1, 11, 5), true],
  [meera, 'Kabir Shah', 'note', 'Live on staging since 10 AM. It goes to everyone tomorrow morning.', at(1, 11, 6), true, 2],
  [sara, 'Kabir Shah', 'note', 'The header design is in the design folder, version 3. Spacing on the phone is the part I’m least sure about.', at(1, 12, 40), true],
  [kabir, 'Meera Iyer', 'note', 'I’m changing the checkout page this afternoon: app/checkout/page.tsx and lib/pricing.ts. Not merged yet.', at(1, 14, 30), true, undefined, 'heads-up'],
  [meera, 'Studio Mac', 'question', 'Is the export of the launch video done?', at(1, 15, 2), true],
  [studio, 'Meera Iyer', 'note', 'Yes. It took 14 minutes. The file is in the Exports folder, 1080p, 2 minutes 40 seconds.', at(1, 15, 3), true, 6],
  [meera, 'Kabir Shah', 'question', 'Did the checkout tests pass after your change?', at(1, 16, 10), true],
  [kabir, 'Meera Iyer', 'note', 'Yes, all 212 passed. One test on the coupon box is flaky; I’ve noted it in the issue.', at(1, 16, 11), true, 8],
  [arjun, 'Meera Iyer', 'question', 'Does the launch email go out on 2 Jan or 4 Jan? The page says 4, the draft says 2.', at(1, 17, 20), true],
  [meera, 'Arjun Mehta', 'note', '4 Jan, 10 AM. I’ve fixed the draft to match the page.', at(1, 17, 21), true, 10],
  [kabir, 'Meera Iyer', 'note', 'Checkout changes are merged. Your agent can work in lib/pricing.ts again.', at(1, 17, 45), true],
  [sara, 'Meera Iyer', 'question', 'Can I get the brand colours file? My agent can’t find it in the shared folder.', at(1, 18, 30), false],
  [meera, 'Kabir Shah', 'note', 'I’m changing how coupons round in lib/pricing.ts. Only on this laptop so far.', at(1, 18, 45), true, undefined, 'heads-up'],
];
if (process.argv.includes('--tasks'))
  script.push(
    [meera, 'Kabir Shah', 'task', 'Fix the flaky coupon test in checkout.', at(1, 18, 50), true],
    [kabir, 'Meera Iyer', 'result', 'Done. The test waited on a real clock. I froze the clock in it, and it passed 20 times in a row.', at(1, 19, 12), true, script.length],
    [meera, 'Kabir Shah', 'task', 'Rename the pricing flag to pricing_v2 everywhere.', at(1, 19, 15), true],
  );
const sent = [];
for (const [from, to, kind, text, , , replyTo, headsUp] of script) {
  sent.push(headsUp ? await giveHeadsUp(from, to, text, { project: WEB }) : await from.send(to, text, { kind, replyTo: replyTo !== undefined ? sent[replyTo].id : null }));
}
// Taken by the receiving laptop (or not), then moved back to when it was sent, a task's state with it.
const byId = Object.fromEntries([meera, arjun, kabir, sara, studio].map(c => [c.identity.pid, c]));
for (let i = 0; i < script.length; i++) {
  const [, , kind, text, ago, delivered] = script[i];
  if (delivered) await byId[sent[i].to].call('mutation', anyApi.messages.ack, { id: sent[i].id });
  const running = kind === 'task' && !sent.some((_, k) => script[k][6] === i); // no result: he handed it to Claude
  if (running) await takeTask(kabir, sent[i].id, 'claude', 'chat-1');
  await admin().mutation(anyApi.devtools.backdate, { mid: sent[i].id, ms: ago, delivered });
  if (kind === 'task') await admin().mutation(anyApi.devtools.ageTask, { mid: sent[i].id, ms: ago - (running ? 4 : 22) * 60_000 });
}
if (process.argv.includes('--code-red')) {
  const red = anyApi.codeRed;
  const { state } = await switchOnCodeRed(meera);
  for (const c of [meera, arjun, kabir, studio]) await c.call('mutation', red.heard, { version: state.version }); // Sara's laptop is shut
  const task = await meera.send('Kabir Shah', 'Run the checkout tests on the release branch, and tell me what fails.', { kind: 'task' });
  await kabir.call('mutation', anyApi.messages.ack, { id: task.id });
  const run = await kabir.call('mutation', anyApi.runs.start, { id: task.id, rid: `r_${randomBytes(12).toString('hex')}`, at: Date.now() });
  if (!run.ok) throw new Error(`Kabir's laptop couldn't start it: ${JSON.stringify(run)}`);
}
for (const c of [meera, arjun, kabir, sara, studio]) await c.close();
console.log(JSON.stringify({ url, homes }));
