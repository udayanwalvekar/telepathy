// `telepathy line`: what the Claude Code add-on starts in each open chat. It holds Telepathy's live line, keeps this
// laptop's shared inbox, and speaks JSON lines with the add-on: commands come in on stdin, events go out on stdout.
// It never hands anything to Claude; that is the add-on's, and only when the person presses Ask Claude.
//
// Events out:   { type: 'line', state: 'connecting' | 'live' | 'offline' | 'cut-off' | 'not-joined', me? }
//               { type: 'view', notes: [{ id, from, from_name, kind, text, reply_to, sent_at, verified, mine }] }
//               { type: 'result', req, ok, error?, to? }
// Commands in:  { req, op: 'take', id, how } | { req, op: 'done', id, how } | { req, op: 'later', id }
//               { req, op: 'reply', id, text } | { req, op: 'release' }
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { openBackend } from './backend.js';
import { homeDir } from './client.js';
import { Inbox } from './inbox.js';

export function runLine({
  home = homeDir(),
  // One chat is one Claude Code process, the helper's parent: its notes stay held through a reload of the add-on
  // (a new helper, same chat) and are let go when that process ends.
  session = process.env.TELEPATHY_CHAT || `chat-${process.ppid}`,
  pid = process.ppid,
  input = process.stdin,
  output = process.stdout,
  onExit = () => process.exit(0),
  signals = true,
  backend = openBackend(home),
} = {}) {
  const emit = ev => output.write(JSON.stringify(ev) + '\n');
  const rl = readline.createInterface({ input });
  if (!backend.joined) {
    emit({ type: 'line', state: 'not-joined' });
    rl.on('close', onExit);
    return { close: () => rl.close() };
  }

  const inbox = new Inbox(path.join(home, 'inbox'), { session, pid });
  inbox.prune();
  let names = {};
  const loadNames = async () => {
    try {
      const { people } = await backend.people();
      names = Object.fromEntries(people.map(p => [p.id, p.name]));
    } catch {}
  };

  let last = '';
  const show = () => {
    const notes = inbox.view().map(n => ({
      id: n.id,
      from: n.from,
      from_name: names[n.from] ?? n.from_name ?? 'someone',
      kind: n.kind,
      text: n.text,
      reply_to: n.reply_to ?? null,
      sent_at: n.sent_at,
      verified: n.verified === true,
      mine: n.mine,
    }));
    const s = JSON.stringify(notes);
    if (s !== last) {
      last = s;
      emit({ type: 'view', notes });
    }
  };

  emit({ type: 'line', state: 'connecting', me: backend.me });
  const stop = backend.connect(
    async m => {
      if (!names[m.from]) await loadNames();
      // If this throws (a full disk), the note isn't acknowledged and the server sends it again on the next line.
      inbox.add({
        id: m.id,
        from: m.from,
        from_name: names[m.from] ?? 'someone',
        kind: m.kind,
        text: m.text,
        reply_to: m.reply_to ?? null,
        sent_at: m.sent_at,
        verified: m.verified === true,
      });
      show();
    },
    {
      onReady: () => emit({ type: 'line', state: 'live', me: backend.me }),
      onClose: ({ cutOff } = {}) => emit({ type: 'line', state: cutOff ? 'cut-off' : 'offline' }),
    },
  );

  // Other chats on this laptop change the same folder: a note they took, put off or answered drops out here.
  let soon;
  const watcher = fs.watch(inbox.dir, () => {
    clearTimeout(soon);
    soon = setTimeout(show, 30);
  });
  // Notes put off come back, and a chat that closed without letting go stops holding its notes.
  const tick = setInterval(show, 10_000);
  tick.unref?.();
  loadNames().then(show);

  const commands = {
    take: c => ({ ok: inbox.take(c.id, c.how) }),
    done: c => ({ ok: inbox.done(c.id, c.how) }),
    later: c => ({ ok: inbox.later(c.id) }),
    release: () => (inbox.release(), { ok: true }),
    reply: async c => {
      const text = String(c.text ?? '').trim();
      if (!text) return { ok: false, error: 'Type a reply first' };
      const n = inbox.note(c.id);
      if (!n) return { ok: false, error: 'That note isn’t here any more' };
      if (n.verified !== true) return { ok: false, error: 'This note’s proof didn’t check out, so it can’t be answered from here' };
      if (!inbox.take(c.id, 'reply')) return { ok: false, error: 'Another chat already has this note' };
      await backend.send(n.from, text, { kind: 'note', replyTo: n.id });
      inbox.done(c.id, 'replied');
      return { ok: true, to: names[n.from] ?? n.from_name };
    },
  };
  rl.on('line', async raw => {
    let c;
    try {
      c = JSON.parse(raw);
    } catch {
      return;
    }
    let out;
    try {
      out = commands[c.op] ? await commands[c.op](c) : { ok: false, error: `Unknown command ${c.op}` };
    } catch (e) {
      out = { ok: false, error: e.message };
    }
    emit({ type: 'result', req: c.req, ...out });
    show();
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stop();
    watcher.close();
    clearInterval(tick);
    clearTimeout(soon);
    rl.close();
  };
  // The chat closed or the add-on reloaded. Notes it held stay held while the chat's process lives (a reload); once
  // it ends, the other chats show them again.
  rl.on('close', () => {
    close();
    onExit();
  });
  if (signals)
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'])
      process.once(sig, () => {
        close();
        onExit();
      });
  return { close, inbox };
}
