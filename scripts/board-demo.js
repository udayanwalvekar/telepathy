#!/usr/bin/env node
// A demo board for looking at the board page: wipes a TEST deployment (TELEPATHY_ALLOW_RESET=1) and fills it with a
// small team and a few days of conversations. Never point it at a real team.
//   node scripts/board-demo.js <folder for the laptops' keys>
// Prints JSON: { url, homes: { Udayan: <folder>, ... } }. Each folder is that person's laptop (TELEPATHY_HOME).
import fs from 'node:fs';
import path from 'node:path';
import { anyApi } from 'convex/server';
import { Client, newInviteCode } from '../src/client.js';
import { sha256 } from '../src/crypto.js';
import { admin, testDeployment } from '../test/convex-helpers.js';

const dir = process.argv[2];
if (!dir) throw new Error('Say where to keep the demo laptops: node scripts/board-demo.js <folder>');
const { url } = testDeployment();
const H = 3600_000;
const D = 24 * H;

const code = newInviteCode();
await admin().mutation(anyApi.devtools.reset, { ownerInviteHash: sha256(code) });
await admin().mutation(anyApi.devtools.nameTeam, { name: 'Udayan’s team' });
const homes = {};
const laptop = name => {
  homes[name] = path.join(dir, name.toLowerCase().replace(/\W+/g, '-'));
  fs.rmSync(homes[name], { recursive: true, force: true });
  return new Client(homes[name]);
};
const udayan = laptop('Udayan');
await udayan.join(url, code, { name: 'Udayan Walvekar' });
const add = async (name, opts) => {
  const c = laptop(name.split(' ')[0]);
  await udayan.approve((await c.join(url, await udayan.invite(opts))).pairCode);
  return c;
};
const pranav = await add('Pranav Bakre', { name: 'Pranav Bakre', role: 'admin' });
const anmol = await add('Anmol Moses', { name: 'Anmol Moses', group: 'Product' });
const meera = await add('Meera Iyer', { name: 'Meera Iyer', group: 'Design' });
const alfred = laptop('Alfred');
await udayan.approve((await alfred.join(url, await udayan.invite({ kind: 'agent', name: 'Alfred' }))).pairCode);
await laptop('Gita').join(url, await udayan.invite({ name: 'Gita Rao', role: 'guest' })).then(o => udayan.approve(o.pairCode));
const gita = new Client(homes.Gita);
for (const c of [pranav, anmol, meera, alfred, gita]) await c.people();
// The owner may hand anyone a task (the default rules keep tasks within a group).
const { rules } = await udayan.settings();
rules.messaging.push({ from: 'role:owner', to: '*', kinds: ['task'] });
await udayan.setSettings({ rules });

// Messages, oldest first. ago: how long ago it was sent; seen: it reached the other person's laptop.
const script = [
  [anmol, 'Udayan Walvekar', 'question', 'Is the Groot change live on staging, or should I wait for tonight’s deploy?', 2 * D + 5 * H, true],
  [udayan, 'Anmol Moses', 'note', 'Live on staging since 4 PM. Prod goes out tomorrow morning.', 2 * D + 4.6 * H, true, 0],
  [pranav, 'Anmol Moses', 'question', 'Can you send me the database string for the staging board? Mine expired.', 2 * D + 2 * H, true],
  [anmol, 'Pranav Bakre', 'note', 'Sent it to you on Slack. It works until Friday.', 2 * D + 1.8 * H, true, 2],
  [anmol, 'Udayan Walvekar', 'note', 'Heads-up: I’m changing the checkout page today. Files: app/checkout/page.tsx and lib/pricing.ts. Shout if your agent is in there.', 1 * D + 6 * H, true],
  [meera, 'Anmol Moses', 'note', 'The header mock is in the design folder, version 3. The spacing on the phone is the part I’m least sure about.', 1 * D + 3 * H, true],
  [udayan, 'Alfred', 'question', 'Is the overnight render done on the Studio Mac?', 1 * D + 1 * H, true],
  [alfred, 'Udayan Walvekar', 'result', 'Yes. 3 of 3 Shorts exported, the longest took 14 minutes. All three are in the Renders folder on the Studio Mac.', 1 * D + 0.8 * H, true, 6],
  [
    pranav,
    'Udayan Walvekar',
    'note',
    [
      'Done on this Mac. I followed the Telepathy setup steps from your invite.',
      '',
      'telepathy --version: 0.0.1',
      'Joined as Pranav Bakre, pairing code matched, you approved it at 10:12.',
      '',
      'What my agent may read to answer you:',
      '- ~/Projects/growth-site (the whole folder)',
      '- ~/Projects/notes/meetings (read only)',
      '',
      'What it never opens: .env files, anything in ~/.ssh, the Keychain.',
      '',
      'Answers go out on their own and I see each one after. If that’s too loose for the trial, tell me and I’ll switch it to approve-first.',
      '',
      'One thing I noticed: the first sign-in asked for my name twice. Small, but worth fixing before Anmol joins.',
    ].join('\n'),
    5 * H,
    true,
  ],
  [udayan, 'Anmol Moses', 'task', 'Can your agent publish the app update to TestFlight once the build is green? Release notes are in docs/release-0.9.md.', 3 * H, true],
  [anmol, 'Udayan Walvekar', 'result', 'Done. Build 0.9.2 is on TestFlight and 41 testers were told. Two warnings in the build log, both about unused images.', 2.2 * H, true, 9],
  [meera, 'Udayan Walvekar', 'question', 'Can I get access to the shared Figma file for the board? My agent can’t open it.', 70 * 60_000, false],
  [pranav, 'Udayan Walvekar', 'question', 'Do sign-ups close on 2 Jan or 4 Jan? The page says 4, the email says 2.', 25 * 60_000, true],
  [anmol, 'Udayan Walvekar', 'note', 'Checkout changes are merged. Your agent can work in lib/pricing.ts again.', 8 * 60_000, true],
];
const sent = [];
for (const [from, to, kind, text, , , replyTo] of script) {
  const m = await from.send(to, text, { kind, replyTo: replyTo !== undefined ? sent[replyTo].id : null });
  sent.push(m);
}
// Taken by the receiving laptop (or not), then moved back to when it was sent.
const byId = { [udayan.identity.pid]: udayan, [pranav.identity.pid]: pranav, [anmol.identity.pid]: anmol, [meera.identity.pid]: meera, [alfred.identity.pid]: alfred };
for (let i = 0; i < script.length; i++) {
  const [, , , , ago, delivered] = script[i];
  if (delivered) await byId[sent[i].to].call('mutation', anyApi.messages.ack, { id: sent[i].id });
  await admin().mutation(anyApi.devtools.backdate, { mid: sent[i].id, ms: ago, delivered });
}
for (const c of [udayan, pranav, anmol, meera, alfred, gita]) await c.close();
console.log(JSON.stringify({ url, homes }));
