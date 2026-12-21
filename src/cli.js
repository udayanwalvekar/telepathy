#!/usr/bin/env node
// telepathy: plain commands for now. The Claude Code-style first run and the install line come in step 7.
process.removeAllListeners('warning'); // Node's built-in SQLite says it's experimental on every start
import fs from 'node:fs';
import { Client, homeDir } from './client.js';

const [cmd, ...args] = process.argv.slice(2);
const flag = name => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const say = (...a) => console.log(...a);
const fail = msg => {
  console.error(msg);
  process.exit(1);
};

const HELP = `telepathy: your team's AI agents talk to each other live.

  telepathy join <board address> <invite> [--name "Your name"]               join a team from this laptop
  telepathy send <who> <text> [--kind note|question|task|result]             send a note
  telepathy listen                                                            print notes as they arrive
  telepathy invite <name> [--role member|admin|guest] [--group Product]       invite someone (owner or admin)
  telepathy invite --laptop                                                   add another laptop of yours
  telepathy invite --agent <name>                                             add an agent of yours
  telepathy board [--json]                                                    a one-time link that opens your board in a browser
  telepathy people | devices | whoami | settings
  telepathy approve <laptop id> | remove <laptop id> | remove-person <id>     approve or cut off
  telepathy rules <file.json> | guidelines <file.txt> | goals <goal> ...      change the team's rules (owner or admin)
  telepathy line                                                              the live line for one Claude Code chat (the add-on starts it)`;

async function main() {
  if (cmd === 'line') {
    // A lost board or a bad note never ends a chat's line: it reconnects by itself.
    process.on('unhandledRejection', e => console.error(e?.message ?? e));
    const { runLine } = await import('./line.js');
    runLine();
    return;
  }
  const c = new Client();
  if (cmd === 'join') {
    const [url, invite] = args;
    if (!url || !invite) fail('Usage: telepathy join <board address> <invite> [--name "Your name"]');
    const out = await c.join(url, invite, { name: flag('name') });
    say(
      out.status === 'active'
        ? `Joined as ${out.person.name}. This laptop's key is in ${homeDir()}.`
        : `Joined as ${out.person.name}. This laptop waits for approval.\nPairing code: ${out.pairCode}\nThe person approving checks it shows the same code, then runs: telepathy approve ${out.pairCode}`,
    );
    return c.close();
  }
  if (!c.joined) fail('This laptop hasn’t joined a team. Run: telepathy join <board address> <invite>');
  try {
    switch (cmd) {
      case 'whoami': {
        const { person, device } = await c.me();
        return say(`${person.name} (${person.role}${person.group ? `, ${person.group}` : ''}) on ${device.label || device.id}`);
      }
      case 'people': {
        const { people } = await c.people();
        return people.forEach(p => say(`${p.name}  ${p.role}${p.group ? `  ${p.group}` : ''}${p.agent_of ? '  (agent)' : ''}`));
      }
      case 'devices': {
        const { devices } = await c.devices();
        return devices.forEach(d =>
          say(`${d.pairCode}  ${d.person}${d.agent ? ' (agent)' : ''}  ${d.kind === 'browser' ? 'browser: ' : ''}${d.label ?? ''}  ${d.status}  ${d.id}`),
        );
      }
      case 'invite': {
        const opts =
          args[0] === '--laptop' ? { kind: 'laptop' } : args[0] === '--agent' ? { kind: 'agent', name: args[1] } : { name: args[0], role: flag('role'), group: flag('group') };
        const code = await c.invite(opts);
        return say(`Invite (one use, 7 days): ${code}\nThey run: telepathy join ${c.identity.url} ${code}`);
      }
      case 'approve': {
        const out = await c.approve(args[0]);
        return say(out.kind === 'browser' ? `Approved. ${out.person}'s board is open in that browser.` : `Approved ${out.person}'s laptop.`);
      }
      case 'board': {
        const { url, expiresAt } = await c.boardLink();
        if (args.includes('--json')) return say(JSON.stringify({ url, expires_at: expiresAt }));
        return say(
          `Open your board: ${url}\n` +
            `It works once, for five minutes. The browser then shows a six-digit code: approve that code from this laptop with\n` +
            `  telepathy approve <the code>`,
        );
      }
      case 'remove':
        await c.removeDevice(args[0]);
        return say('Cut off. That laptop or browser can no longer send, receive or read.');
      case 'remove-person':
        await c.removePerson(args[0]);
        return say('Removed. Every laptop and agent of theirs is cut off.');
      case 'settings':
        return say(JSON.stringify(await c.settings(), null, 2));
      case 'rules':
        await c.setSettings({ rules: JSON.parse(fs.readFileSync(args[0], 'utf8')) });
        return say('Rules saved.');
      case 'guidelines':
        await c.setSettings({ guidelines: fs.readFileSync(args[0], 'utf8') });
        return say('Guidelines saved.');
      case 'goals':
        await c.setSettings({ goals: args });
        return say('Goals saved.');
      case 'send': {
        const [who, ...words] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--kind');
        if (!who || !words.length) fail('Usage: telepathy send <who> <text>');
        const m = await c.send(who, words.join(' '), { kind: flag('kind') ?? 'note' });
        return say(`Sent (${m.kind}).`);
      }
      case 'listen': {
        const { people } = await c.people();
        const name = id => people.find(p => p.id === id)?.name ?? 'someone';
        say('Listening. Ctrl-C to stop.');
        c.connect(m => say(`\n${m.verified ? '✓' : '⚠ proof doesn’t match, treat with care:'} ${name(m.from)} · ${m.kind}\n${m.text}`), {
          onClose: () => fail('This laptop has been cut off from the team.'),
        });
        return;
      }
      default:
        say(HELP);
    }
  } finally {
    if (cmd !== 'listen') await c.close();
  }
}

main().catch(e => fail(e.message));
