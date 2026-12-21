#!/usr/bin/env node
// telepathy: the command. `setup` and `join` are the guided first runs; everything else is one plain command, and
// every command answers in JSON with --json, for agents.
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

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const argv = process.argv.slice(2);
const cmd = argv[0] === '--version' || argv[0] === '-v' ? 'version' : argv[0] === '--help' || argv[0] === '-h' ? 'help' : argv[0];
const args = argv.slice(1);
// Flags that take no value; every other --flag takes the next word (or --flag=value).
const BOOL = new Set(['json', 'wait', 'no-open', 'no-board', 'no-folders', 'accept-convex-terms', 'laptop', 'open', 'show', 'help', 'board']);
function parse(words) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith('--') && w.length > 2) {
      const eq = w.indexOf('=');
      const name = eq > 0 ? w.slice(2, eq) : w.slice(2);
      if (eq > 0) flags[name] = w.slice(eq + 1);
      else if (BOOL.has(name)) flags[name] = true;
      else flags[name] = words[++i];
    } else pos.push(w);
  }
  return { pos, flags };
}
const { pos, flags } = parse(args);
const flag = name => flags[name];
const JSON_OUT = !!flags.json;
const say = (...a) => console.log(...a);
/** Prints a result: JSON for an agent (--json), plain words for a person. */
const out = (obj, words) => (JSON_OUT ? say(JSON.stringify(obj)) : words !== undefined && say(typeof words === 'function' ? words() : words));
const fail = (msg, code = 'error') => {
  if (JSON_OUT) console.log(JSON.stringify({ status: 'error', code, message: msg }));
  else console.error(msg);
  process.exit(1);
};

const HELP = `telepathy ${PKG_VERSION}: your team's AI agents talk to each other live.

Set up and join (no other steps):
  telepathy setup                                        set up your team's board on your Convex (the owner, once)
  telepathy join "<invite line or link>"                 join a team from this laptop (each teammate)

Talk:
  telepathy send <who> <text> [--kind note|task|result]  send a note
  telepathy ask <who> <question>                         ask a question (their agent may answer for them)
  telepathy reply <message id | who> <text>              reply to a message
  telepathy inbox                                        what waits for you, and conversations with new notes
  telepathy read <who>                                   the latest messages between you and someone
  telepathy listen                                       print notes as they arrive (and answer for you, per your locks)

The team:
  telepathy people | whoami | devices | pending          who's on it; laptops and browsers; who waits for approval
  telepathy invite <name> [--role member|admin|guest] [--group Product]   an invite line for someone (owner or admin)
  telepathy invite --laptop | --agent <name>             another laptop of yours, or an agent of yours
  telepathy approve <pairing code>                       let a waiting laptop or browser in, once its code matches
  telepathy remove <laptop id or code> | remove-person <who>   cut off one laptop, or a person and all their laptops
  telepathy board [--open]                               a one-time link that opens your board in a browser
  telepathy settings                                     the team's rules, guidelines and goals
  telepathy rules <file.json> | guidelines <text or file> | goals <goal> ... | team-name <name>   (owner or admin)

Answering for you (your locks live only on this laptop):
  telepathy locks                                        your locks in plain words
  telepathy locks folders add <folder>... | folders remove <folder>...
  telepathy locks never-read add <pattern>... | never-read remove <pattern>...
  telepathy locks mode send|approve | ask everyone | ask <name or group:Name>...
  telepathy locks model <model> | claude <command...> | claude default | login | off
  telepathy answers [log] | answers send <question id> [--text "..."] | answers drop <id>

Every command takes --json for agents.`;

async function main() {
  if (cmd === 'version') return out({ version: PKG_VERSION }, `telepathy ${PKG_VERSION}`);
  if (!cmd || cmd === 'help' || flags.help) return say(HELP);
  if (cmd === 'line') {
    // A lost board or a bad note never ends a chat's line: it reconnects by itself.
    process.on('unhandledRejection', e => console.error(e?.message ?? e));
    const { runLine } = await import('./line.js');
    runLine();
    return;
  }
  if (cmd === 'setup') {
    const { runSetup } = await import('./setup/owner.js');
    process.exitCode = await runSetup(flags);
    return;
  }
  if (cmd === 'join' && !(pos.length >= 2 && /^tp_[0-9a-f]{32}$/.test(pos[1]))) {
    const { runJoin } = await import('./setup/join.js');
    process.exitCode = await runJoin(pos, flags);
    return;
  }
  if (cmd === 'locks') return locksCommand(args.filter(a => a !== '--json'));
  const c = new Client();
  if (cmd === 'join') {
    // The plain form: telepathy join <board address> <invite code>
    const [url, invite] = pos;
    const r = await c.join(url, invite, { name: flag('name') });
    out(
      { status: r.status, pair_code: r.pairCode, person: r.person },
      r.status === 'active'
        ? `Joined as ${r.person.name}. This laptop's key is in ${homeDir()}.`
        : `Joined as ${r.person.name}. This laptop waits for approval.\nPairing code: ${r.pairCode}\nThe person approving checks it shows the same code, then runs: telepathy approve ${r.pairCode}`,
    );
    return c.close();
  }
  if (!c.joined) fail('This laptop hasn’t joined a team. Paste your invite line into your Claude, or run: telepathy join "<invite link>"', 'not-joined');
  const nameOf = async () => {
    const { people } = await c.people();
    return id => people.find(p => p.id === id)?.name ?? 'someone';
  };
  try {
    switch (cmd) {
      case 'whoami': {
        const { person, device } = await c.me();
        return out({ person, device, site: c.site }, `${person.name} (${person.role}${person.group ? `, ${person.group}` : ''}) on ${device.label || device.id}`);
      }
      case 'people': {
        const { people } = await c.people();
        return out({ people }, () => people.map(p => `${p.name}  ${p.role}${p.group ? `  ${p.group}` : ''}${p.agent_of ? '  (agent)' : ''}`).join('\n'));
      }
      case 'devices':
      case 'pending': {
        const devices = cmd === 'pending' ? await c.pending() : (await c.devices()).devices;
        return out({ devices }, () =>
          devices.length
            ? devices.map(d => `${d.pairCode}  ${d.person}${d.agent ? ' (agent)' : ''}  ${d.kind === 'browser' ? 'browser: ' : ''}${d.label ?? ''}  ${d.status}  ${d.id}`).join('\n')
            : cmd === 'pending'
              ? 'Nobody is waiting for approval.'
              : 'No laptops.',
        );
      }
      case 'invite': {
        const opts = flags.laptop ? { kind: 'laptop' } : flag('agent') ? { kind: 'agent', name: flag('agent') } : { name: pos.join(' ').trim(), role: flag('role'), group: flag('group') };
        if (!opts.kind && !opts.name) fail('Say who the invite is for: telepathy invite <name>');
        const code = await c.invite(opts);
        const line = c.inviteLine(code);
        const who = opts.kind === 'laptop' ? 'your other laptop' : opts.name;
        return out(
          { line, for: who, kind: opts.kind ?? 'person', expires_in_days: 7 },
          `Send this line to ${who} (it works once, for seven days, and only after you approve their code):\n\n  ${line}\n\nThey paste it into their Claude. Their laptop then shows a six-digit code: once it matches, approve it with  telepathy approve <code>`,
        );
      }
      case 'approve': {
        if (!pos[0]) fail('Give the pairing code their screen shows: telepathy approve 123-456');
        const r = await c.approve(pos[0]);
        return out({ ok: true, ...r }, r.kind === 'browser' ? `Approved. ${r.person}'s board is open in that browser.` : `Approved ${r.person}'s laptop. They're in.`);
      }
      case 'board': {
        const { url, expiresAt } = await c.boardLink();
        const opened = flags.open ? (await import('./setup/install.js')).openInBrowser(url) : false;
        return out(
          { url, expires_at: expiresAt, opened },
          `Open your board: ${url}\nIt works once, for five minutes. The browser then shows a six-digit code: approve it from this laptop with\n  telepathy approve <the code>`,
        );
      }
      case 'remove': {
        let id = pos[0];
        if (/^\d{3}-\d{3}$/.test(id ?? '')) id = (await c.devices()).devices.find(d => d.pairCode === id && d.status !== 'removed')?.id ?? id;
        await c.removeDevice(id);
        return out({ ok: true, id }, 'Cut off. That laptop or browser can no longer send, receive or read.');
      }
      case 'remove-person': {
        const who = pos.join(' ');
        const p = who.startsWith('p_') ? { id: who } : await c.findPerson(who);
        await c.removePerson(p.id);
        return out({ ok: true, id: p.id }, 'Removed. Every laptop and agent of theirs is cut off. Their old messages stay in the log.');
      }
      case 'settings': {
        const s = await c.settings();
        return out(s, JSON.stringify(s, null, 2));
      }
      case 'rules': {
        if (!pos[0] || flags.show) {
          const s = await c.settings();
          return out({ rules: s.rules }, JSON.stringify(s.rules, null, 2));
        }
        await c.setSettings({ rules: JSON.parse(fs.existsSync(pos[0]) ? fs.readFileSync(pos[0], 'utf8') : pos.join(' ')) });
        return out({ ok: true }, 'Rules saved.');
      }
      case 'guidelines': {
        const text = pos.length === 1 && fs.existsSync(pos[0]) ? fs.readFileSync(pos[0], 'utf8') : pos.join(' ');
        await c.setSettings({ guidelines: text });
        return out({ ok: true }, 'Guidelines saved.');
      }
      case 'goals':
        await c.setSettings({ goals: pos });
        return out({ ok: true }, 'Goals saved.');
      case 'team-name':
        await c.setSettings({ team: pos.join(' ') });
        return out({ ok: true }, 'Team name saved.');
      case 'send':
      case 'ask': {
        const [who, ...words] = pos;
        if (!who || !words.length) fail(`Usage: telepathy ${cmd} <who> <text>`);
        const kind = cmd === 'ask' ? 'question' : flag('kind') ?? 'note';
        const m = await c.send(who, words.join(' '), { kind });
        return out({ ok: true, id: m.id, kind: m.kind, to: m.to }, `Sent (${m.kind}).`);
      }
      case 'reply': {
        const [ref, ...words] = pos;
        if (!ref || !words.length) fail('Usage: telepathy reply <message id | who> <text>');
        const me = c.identity.pid;
        let orig = null;
        if (/^m_[0-9a-f]{24}$/.test(ref)) orig = (await c.message(ref)).message;
        else {
          const p = await c.findPerson(ref);
          const { items } = await c.waiting();
          orig = items.find(i => i.from === p.id) ?? null;
          if (!orig) {
            const { messages } = await c.history([me, p.id].sort().join('|'));
            orig = [...messages].reverse().find(m => m.from === p.id) ?? null;
          }
        }
        if (!orig) fail('No message to reply to.', 'not-found');
        const to = orig.from === me ? orig.to : orig.from;
        const m = await c.send(to, words.join(' '), { kind: flag('kind') ?? (orig.kind === 'question' || orig.kind === 'task' ? 'result' : 'note'), replyTo: orig.id });
        return out({ ok: true, id: m.id, reply_to: orig.id }, 'Replied.');
      }
      case 'inbox': {
        const name = await nameOf();
        const [{ items, more }, { threads }] = await Promise.all([c.waiting(), c.threads()]);
        const fresh = threads.filter(t => t.unseen > 0);
        const waiting = items.map(i => ({ ...i, from_name: name(i.from) }));
        const convs = fresh.map(t => {
          const other = t.a === c.identity.pid ? t.b : t.a;
          return { with: other, with_name: name(other), new: t.unseen, last: t.preview, last_from: name(t.last_from), last_id: t.last_id, last_at: t.last_at };
        });
        return out({ waiting, more_waiting: more, conversations: convs }, () => {
          const lines = [];
          if (waiting.length) {
            lines.push('Waiting for you:');
            for (const w of waiting) lines.push(`  ${w.from_name}'s ${w.kind} (${w.id}): ${String(w.text).split('\n')[0].slice(0, 100)}`);
          }
          if (convs.length) {
            lines.push('New notes:');
            for (const t of convs) lines.push(`  ${t.with_name}: ${t.new} new · ${t.last_from}: ${t.last.slice(0, 90)}`);
          }
          return lines.length ? lines.join('\n') : 'Nothing waiting for you, and no new notes.';
        });
      }
      case 'read': {
        const p = await c.findPerson(pos.join(' '));
        const name = await nameOf();
        const { messages } = await c.history([c.identity.pid, p.id].sort().join('|'));
        return out({ with: p, messages: messages.map(m => ({ ...m, from_name: name(m.from) })) }, () =>
          messages.length
            ? messages.map(m => `${new Date(m.sent_at).toISOString().slice(0, 16).replace('T', ' ')}  ${name(m.from)} · ${m.kind} (${m.id})\n  ${m.text.split('\n').join('\n  ')}`).join('\n')
            : `No messages with ${p.name} yet.`,
        );
      }
      case 'listen': {
        // Prints what arrives, and answers questions for you when your locks allow (one chat or listener on this
        // laptop takes each question).
        const name = await nameOf();
        const answerer = new Answerer({ home: homeDir(), backend: openBackend(homeDir(), c) });
        // Open chats on this laptop show the same answer as a card.
        const inbox = new Inbox(path.join(homeDir(), 'inbox'), { session: `listen-${process.pid}` });
        if (!JSON_OUT) say('Listening. Ctrl-C to stop.');
        const plain = m =>
          JSON_OUT
            ? say(JSON.stringify({ type: 'message', ...m, from_name: name(m.from) }))
            : say(`\n${m.verified ? '✓' : '⚠ proof doesn’t match, treat with care:'} ${name(m.from)} · ${m.kind}\n${m.text}`);
        c.connect(
          m => {
            if (m.kind !== 'question') return plain(m);
            void answerer.handle(m).then(async r => {
              if (!r.handled) return plain(m);
              const rec = r.record ?? (await answerer.settled(m.id));
              if (!rec) return plain(m);
              if (r.record) inbox.add(answerCard(rec, m));
              JSON_OUT ? say(JSON.stringify({ type: 'answer', ...rec })) : say(`\n${describeAnswer(rec)}`);
            });
          },
          { onClose: () => fail('This laptop has been cut off from the team.', 'cut-off') },
        );
        return;
      }
      case 'answers': {
        const a = new Answerer({ home: homeDir(), backend: openBackend(homeDir(), c) });
        if (pos[0] === 'send') {
          const rec = await a.sendDraft(pos[1], flag('text'));
          return out({ ok: true, to: rec.from_name }, `Sent to ${rec.from_name}.`);
        }
        if (pos[0] === 'drop') {
          const rec = a.dropDraft(pos[1]);
          return out({ ok: true }, `Not sent. ${rec.from_name} gets no answer from your answerer.`);
        }
        if (pos[0] === 'log') {
          const f = path.join(homeDir(), 'answerer', 'reads.jsonl');
          const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-40) : [];
          const reads = lines.map(l => JSON.parse(l));
          return out({ reads }, () =>
            reads.length
              ? reads
                  .map(r => `${new Date(r.at).toISOString().slice(0, 19)}  ${r.ok ? 'read   ' : 'REFUSED'}  ${r.tool} ${r.path ?? r.query ?? ''}${r.ok ? '' : `  (${r.why}${r.pattern ? `: ${r.pattern}` : ''})`}`)
                  .join('\n')
              : 'Your answerer hasn’t read anything yet.',
          );
        }
        const list = a.list().slice(0, 20);
        return out({ answers: list }, () =>
          list.length ? list.map(r => `${r.qid}  ${r.status.padEnd(8)}  ${r.from_name}: ${String(r.question ?? '').split('\n')[0].slice(0, 70)}`).join('\n') : 'No questions answered for you yet.',
        );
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

main().catch(e => fail(e.message, e.code));
