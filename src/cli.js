#!/usr/bin/env node
// telepathy: plain commands for now. The Claude Code-style first run and the install line come in step 7.
process.removeAllListeners('warning'); // Node's built-in SQLite says it's experimental on every start
import fs from 'node:fs';
import path from 'node:path';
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

  telepathy serve [--port 7777] [--host 0.0.0.0] [--data ./telepathy.db]   run your team's server
  telepathy join <server> <invite> [--name "Your name"]                      join a team from this laptop
  telepathy invite <name> [--role member|admin|guest] [--group Product]       invite someone (owner or admin)
  telepathy invite --laptop                                                   add another laptop of yours
  telepathy send <who> <text> [--kind note|question|task|result]             send a note
  telepathy listen                                                            print notes as they arrive
  telepathy line                                                              the live line for one Claude Code chat (the add-on starts it)
  telepathy people | devices | whoami | rules
  telepathy approve <laptop id> | remove <laptop id>                         approve or cut off a laptop
  telepathy rules set <file.json>                                             change the team's rules`;

async function main() {
  if (cmd === 'serve') {
    const { createServer } = await import('./server/app.js');
    const dbFile = path.resolve(flag('data') ?? 'telepathy.db');
    const srv = createServer({ dbFile });
    const port = await srv.listen(Number(flag('port') ?? 7777), flag('host') ?? '127.0.0.1');
    say(`Telepathy server on port ${port}. Data: ${dbFile}`);
    const invite = srv.ownerInvite();
    if (invite) say(`\nYou're the owner. Join from your laptop with:\n  telepathy join http://<this machine>:${port} ${invite}\n(one use, 7 days)`);
    return;
  }
  if (cmd === 'line') {
    // A lost server or a bad note never ends a chat's line: it reconnects by itself.
    process.on('unhandledRejection', e => console.error(e?.message ?? e));
    const { runLine } = await import('./line.js');
    runLine();
    return;
  }
  const c = new Client();
  if (cmd === 'join') {
    const [server, invite] = args;
    if (!server || !invite) fail('Usage: telepathy join <server> <invite> [--name "Your name"]');
    const out = await c.join(server, invite, { name: flag('name') });
    say(
      out.device.status === 'active'
        ? `Joined as ${out.person.name}. Keys for this laptop are in ${homeDir()}.`
        : `This laptop waits for the owner's approval. Its id: ${out.device.id}`,
    );
    return;
  }
  if (!c.joined) fail('This laptop hasn’t joined a team. Run: telepathy join <server> <invite>');
  switch (cmd) {
    case 'whoami': {
      const { person, device } = await c.request('GET', '/me');
      return say(`${person.name} (${person.role}${person.group ? `, ${person.group}` : ''}) on ${device.label || device.id}`);
    }
    case 'people': {
      const { people } = await c.people();
      return people.forEach(p => say(`${p.name}  ${p.role}${p.group ? `  ${p.group}` : ''}`));
    }
    case 'devices': {
      const { devices } = await c.request('GET', '/devices');
      return devices.forEach(d => say(`${d.id}  ${d.person}  ${d.label ?? ''}  ${d.status}`));
    }
    case 'invite': {
      const body = args[0] === '--laptop' ? { kind: 'laptop' } : { name: args[0], role: flag('role'), group: flag('group') };
      const { invite } = await c.request('POST', '/invites', body);
      return say(`Invite (one use, 7 days): ${invite}\nThey run: telepathy join ${c.identity.server} ${invite}`);
    }
    case 'approve':
      await c.request('POST', '/devices/approve', { id: args[0] });
      return say('Approved.');
    case 'remove':
      await c.request('POST', '/devices/remove', { id: args[0] });
      return say('Cut off. That laptop can no longer send or receive.');
    case 'rules': {
      if (args[0] === 'set') {
        const rules = JSON.parse(fs.readFileSync(args[1], 'utf8'));
        await c.request('PUT', '/rules', { rules });
        return say('Rules saved.');
      }
      return say(JSON.stringify((await c.request('GET', '/rules')).rules, null, 2));
    }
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
      c.connect(m =>
        say(`\n${m.verified ? '✓' : '⚠ proof doesn’t match, treat with care:'} ${name(m.from)} · ${m.kind}\n${m.text}`),
      );
      return;
    }
    default:
      say(HELP);
  }
}

main().catch(e => fail(e.message));
