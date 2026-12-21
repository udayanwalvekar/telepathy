#!/usr/bin/env node
// telepathy: plain commands for now. The Claude Code-style first run and the install line come in step 7.
process.removeAllListeners('warning'); // Node's built-in SQLite says it's experimental on every start
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Answerer } from './answerer.js';
import { openBackend } from './backend.js';
import { Client, homeDir } from './client.js';
import { Inbox } from './inbox.js';
import { answerCard } from './line.js';
import { DEFAULT_LOCKS, checkFolder, describeLocks, readLocks, writeLocks } from './locks.js';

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
  telepathy line                                                              the live line for one Claude Code chat (the add-on starts it)

Answering for you (your locks live only on this laptop, in ~/.telepathy/locks.json):
  telepathy locks                                                             your locks in plain words
  telepathy locks folders add <folder>... | folders remove <folder>...        what your answerer may read
  telepathy locks never-read add <pattern>... | never-read remove <pattern>... files it never opens, beyond the built-in list
  telepathy locks mode send|approve                                           answers go by themselves, or wait for your Send
  telepathy locks ask everyone | ask <name or group:Name>...                  who may ask
  telepathy locks model <model> | claude <command...> | claude default        how the answerer's Claude starts
  telepathy locks login                                                       save a Claude login for the answerer
  telepathy locks off                                                         stop answering (forget the folders)
  telepathy answers [log]                                                     recent answers and drafts; what was refused
  telepathy answers send <question id> [--text "..."] | answers drop <id>     send or drop a draft`;

async function main() {
  if (cmd === 'line') {
    // A lost board or a bad note never ends a chat's line: it reconnects by itself.
    process.on('unhandledRejection', e => console.error(e?.message ?? e));
    const { runLine } = await import('./line.js');
    runLine();
    return;
  }
  if (cmd === 'locks') return locksCommand(args);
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
        // Prints what arrives, and answers questions for you when your locks allow (one chat or listener on this
        // laptop takes each question).
        const { people } = await c.people();
        const name = id => people.find(p => p.id === id)?.name ?? 'someone';
        const answerer = new Answerer({ home: homeDir(), backend: openBackend(homeDir(), c) });
        // Open chats on this laptop show the same answer as a card.
        const inbox = new Inbox(path.join(homeDir(), 'inbox'), { session: `listen-${process.pid}` });
        say('Listening. Ctrl-C to stop.');
        const plain = m => say(`\n${m.verified ? '✓' : '⚠ proof doesn’t match, treat with care:'} ${name(m.from)} · ${m.kind}\n${m.text}`);
        c.connect(
          m => {
            if (m.kind !== 'question') return plain(m);
            void answerer.handle(m).then(async out => {
              if (!out.handled) return plain(m);
              const rec = out.record ?? (await answerer.settled(m.id));
              if (!rec) return plain(m);
              if (out.record) inbox.add(answerCard(rec, m));
              say(`\n${describeAnswer(rec)}`);
            });
          },
          { onClose: () => fail('This laptop has been cut off from the team.') },
        );
        return;
      }
      case 'answers': {
        const a = new Answerer({ home: homeDir(), backend: openBackend(homeDir(), c) });
        if (args[0] === 'send') {
          const rec = await a.sendDraft(args[1], flag('text'));
          return say(`Sent to ${rec.from_name}.`);
        }
        if (args[0] === 'drop') {
          const rec = a.dropDraft(args[1]);
          return say(`Not sent. ${rec.from_name} gets no answer from your answerer.`);
        }
        if (args[0] === 'log') {
          const f = path.join(homeDir(), 'answerer', 'reads.jsonl');
          const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-40) : [];
          if (!lines.length) return say('Your answerer hasn’t read anything yet.');
          return lines.forEach(l => {
            const r = JSON.parse(l);
            say(`${new Date(r.at).toISOString().slice(0, 19)}  ${r.ok ? 'read   ' : 'REFUSED'}  ${r.tool} ${r.path ?? r.query ?? ''}${r.ok ? '' : `  (${r.why}${r.pattern ? `: ${r.pattern}` : ''})`}`);
          });
        }
        const list = a.list().slice(0, 20);
        if (!list.length) return say('No questions answered for you yet.');
        return list.forEach(r => say(`${r.qid}  ${r.status.padEnd(8)}  ${r.from_name}: ${String(r.question ?? '').split('\n')[0].slice(0, 70)}`));
      }
      default:
        say(HELP);
    }
  } finally {
    if (cmd !== 'listen') await c.close();
  }
}

/** An answer, as `telepathy listen` prints it for the person it answered for. */
function describeAnswer(r) {
  const refused = (r.refused ?? []).map(x => `${x.path} (${x.why})`);
  const files = `Files used: ${r.files?.length ? r.files.join(', ') : 'none'}`;
  const locked = refused.length ? `\nRefused while answering: ${refused.join(', ')}` : '';
  if (r.status === 'sent') return `✦ Answered ${r.from_name} for you:\n  Q: ${r.question}\n${r.answer}\n${files}${locked}`;
  if (r.status === 'draft')
    return `✎ Draft answer for ${r.from_name} waits for you:\n  Q: ${r.question}\n${r.answer}\n${files}${locked}\nSend: telepathy answers send ${r.qid} [--text "..."]   Don't send: telepathy answers drop ${r.qid}`;
  return `? ${r.from_name} asked you (couldn’t answer for you: ${r.error}):\n${r.question}`;
}

/** `telepathy locks ...`: your answerer's locks. Every change is shown in plain words. */
async function locksCommand(words) {
  const home = homeDir();
  const { locks: current, problem } = readLocks(home);
  if (problem) say(`Your locks file had a problem (${problem}); starting from the safe defaults.`);
  const l = { ...DEFAULT_LOCKS, ...current, ask: { ...current.ask } };
  const [what, verb, ...rest] = words;
  const save = () => {
    writeLocks(home, l);
    say(`Saved.\n${describeLocks(l)}`);
  };
  if (!what) return say(describeLocks(l));
  if (what === 'folders' && verb === 'add') {
    for (const f of rest) {
      const real = checkFolder(f, l.never_read);
      if (!l.folders.includes(real)) l.folders.push(real);
    }
    return save();
  }
  if (what === 'folders' && verb === 'remove') {
    const gone = rest.map(f => path.resolve(f));
    l.folders = l.folders.filter(f => !gone.includes(f) && !gone.some(g => fs.existsSync(g) && fs.realpathSync.native(g) === f));
    return save();
  }
  if (what === 'never-read' && verb === 'add') {
    l.never_read = [...new Set([...l.never_read, ...rest])];
    return save();
  }
  if (what === 'never-read' && verb === 'remove') {
    l.never_read = l.never_read.filter(p => !rest.includes(p));
    return save();
  }
  if (what === 'mode' && ['send', 'approve'].includes(verb)) {
    l.mode = verb;
    return save();
  }
  if (what === 'ask') {
    if (verb === 'everyone') l.ask = { everyone: true };
    else {
      const c = new Client(home);
      if (!c.joined) fail('Join a team first: names are checked against it.');
      const people = [];
      const groups = [];
      try {
        for (const w of [verb, ...rest].filter(Boolean)) {
          if (w.startsWith('group:')) groups.push(w.slice(6));
          else people.push((await c.findPerson(w)).id);
        }
      } finally {
        await c.close();
      }
      if (!people.length && !groups.length) fail('Name who may ask, or say everyone.');
      l.ask = { people, groups };
    }
    return save();
  }
  if (what === 'model' && verb) {
    l.model = verb;
    return save();
  }
  if (what === 'claude' && verb) {
    l.claude = verb === 'default' ? null : [verb, ...rest];
    return save();
  }
  if (what === 'off') {
    l.folders = [];
    return save();
  }
  if (what === 'login') {
    say('Your answerer runs Claude with its own empty settings, so it needs its own login. In a terminal run:\n  claude setup-token\nsign in, then paste the token it prints here. It is kept only on this laptop (mode 600).');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const token = (await new Promise(r => rl.question('Token: ', r))).trim();
    rl.close();
    if (!/^sk-ant-oat[0-9A-Za-z_-]{20,}$/.test(token)) fail('That doesn’t look like a token from claude setup-token. Nothing saved.');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, 'answerer-login'), token + '\n', { mode: 0o600 });
    return say('Saved. Your answerer signs in with it from now on.');
  }
  fail('Usage: see telepathy help, "Answering for you".');
}

main().catch(e => fail(e.message));
