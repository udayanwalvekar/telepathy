// `telepathy line`: what the Claude Code add-on starts in each open chat. It holds Telepathy's live line, keeps this
// laptop's shared inbox, and speaks JSON lines with the add-on: commands come in on stdin, events go out on stdout.
// It never hands anything to Claude; that is the add-on's, and only when the person presses Ask Claude.
//
// A question a teammate asks goes to the answerer (src/answerer.js), which answers it for the person with a separate,
// locked Claude run when their locks allow; the person then gets a card "Answered Anmol for you" (or, in approve
// mode, a draft with Send / Edit / Don't send). A question the locks don't let it answer shows as an ordinary card.
//
// Events out:   { type: 'line', state: 'connecting' | 'live' | 'offline' | 'cut-off' | 'not-joined', me?, why? }
//                 why 'clock' (this laptop's clock is off) or 'bad-key' when the line stopped for good for that
//               { type: 'view', notes: [{ id, from, from_name, kind, text, reply_to, sent_at, verified, mine,
//                                         new_device?, device_code?, question?, question_id?, files?, refused?,
//                                         answer_error? }] }
//                 kind 'answered' = answered for you and sent; 'draft' = waits for Send
//                 new_device: signed by a laptop of theirs this laptop hasn't trusted yet (`telepathy trust`)
//               { type: 'result', req, ok, error?, to? }
// Commands in:  { req, op: 'take', id, how } | { req, op: 'done', id, how } | { req, op: 'later', id }
//               { req, op: 'reply', id, text } | { req, op: 'release' }
//               { req, op: 'send-draft', id, text? } | { req, op: 'drop-draft', id }
//               { req, op: 'grant-text' }: the add-on switched this chat's tools off because a command is about to read
//                 teammates' words into it; the command may then show them, once, within a minute (see src/grants.js)
//
// A question is kept on disk (the answerer's queue) before the line acknowledges it, and a note is in the inbox before
// then too, so a chat that closes halfway loses nothing: the board sends it again, or another chat picks it up.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Answerer } from './answerer.js';
import { openBackend } from './backend.js';
import { homeDir } from './client.js';
import { chatProcess, grantText } from './grants.js';
import { Inbox } from './inbox.js';

const EXTRA = ['new_device', 'device_code', 'question', 'question_id', 'files', 'refused', 'answer_error'];

/** How a card names someone: an agent always with its person ("Alfred (Udayan's agent)"), so it can't pass for them. */
export function displayNames(people = []) {
  const byId = Object.fromEntries(people.map(p => [p.id, p]));
  return Object.fromEntries(
    people.map(p => [p.id, p.agent_of ? `${p.name} (${byId[p.agent_of]?.name ?? 'someone'}’s agent)` : p.name]),
  );
}

/** The card an answer leaves for the person: answered and sent, a draft waiting, or the question when it failed. */
export function answerCard(rec, m) {
  const base = { from: rec.from, from_name: rec.from_name, reply_to: null, verified: true, question: rec.question, question_id: rec.qid, files: rec.files ?? [], refused: rec.refused ?? [] };
  if (rec.status === 'sent') return { ...base, id: `a_${rec.qid}`, kind: 'answered', text: rec.answer, sent_at: rec.sent_at };
  if (rec.status === 'draft') return { ...base, id: `a_${rec.qid}`, kind: 'draft', text: rec.answer, sent_at: rec.at };
  return { id: rec.qid, from: rec.from, from_name: rec.from_name, kind: 'question', text: m?.text ?? rec.question, reply_to: m?.reply_to ?? null, sent_at: m?.sent_at ?? rec.at, verified: m ? m.verified === true : true, ...(m?.new_device ? { new_device: true, device_code: m.device_code } : {}), answer_error: rec.error ?? 'It couldn’t be answered for you.' };
}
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
  answerer,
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
  answerer ??= new Answerer({ home, backend });
  // A question from the queue that this chat dealt with: an answer card, or the question as a card when it wasn't
  // answered here (the locks don't allow it, a new laptop, an unchecked proof, it failed).
  answerer.onResult = (out, m) => {
    if (out.record) inbox.add(answerCard(out.record, m));
    else if (!out.handled) inbox.add(asCard(m));
    show();
  };
  // An answer that was running in a chat that closed: the question comes back as a card.
  for (const rec of answerer.list())
    if (rec.status === 'running' && !isAlive(rec.pid)) {
      Object.assign(rec, { status: 'failed', error: 'The chat answering it closed before it finished.' });
      answerer.save(rec);
      inbox.add(answerCard(rec));
    }
  let names = {};
  const loadNames = async () => {
    try {
      const { people } = await backend.people();
      names = displayNames(people);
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
      ...Object.fromEntries(EXTRA.filter(k => n[k] !== undefined).map(k => [k, n[k]])),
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
      // Kept on disk before this returns; only then is it acknowledged. If keeping it throws (a full disk), it isn't,
      // and the board sends it again.
      if (m.kind === 'question') {
        answerer.enqueue({ ...m, from_name: names[m.from] ?? 'someone' });
        // Answering takes a while: the line goes on, and the card comes when the answer is done.
        void answerer.pump();
        return;
      }
      inbox.add(asCard(m));
      show();
    },
    {
      onReady: () => {
        emit({ type: 'line', state: 'live', me: backend.me });
        // Questions kept earlier and not yet dealt with (a chat closed halfway): picked up now.
        void answerer.pump();
      },
      onClose: ({ cutOff, why } = {}) => emit({ type: 'line', state: cutOff ? 'cut-off' : 'offline', ...(why ? { why } : {}) }),
    },
  );
  function asCard(m) {
    return {
      id: m.id,
      from: m.from,
      from_name: names[m.from] ?? m.from_name ?? 'someone',
      kind: m.kind,
      text: m.text,
      reply_to: m.reply_to ?? null,
      sent_at: m.sent_at,
      verified: m.verified === true,
      ...(m.new_device ? { new_device: true, device_code: m.device_code } : {}),
    };
  }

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
    'grant-text': () => (grantText(home, chatProcess(pid)), { ok: true }),
    reply: async c => {
      const text = String(c.text ?? '').trim();
      if (!text) return { ok: false, error: 'Type a reply first' };
      const n = inbox.note(c.id);
      if (!n) return { ok: false, error: 'That note isn’t here any more' };
      if (n.verified !== true) return { ok: false, error: 'This note’s proof didn’t check out, so it can’t be answered from here' };
      if (!inbox.take(c.id, 'reply')) return { ok: false, error: 'Another chat already has this note' };
      // A reply on an answer card answers the teammate's question itself.
      await backend.send(n.from, text, { kind: 'note', replyTo: n.question_id ?? n.id });
      inbox.done(c.id, 'replied');
      return { ok: true, to: names[n.from] ?? n.from_name };
    },
    'send-draft': async c => {
      const n = inbox.note(c.id);
      if (n?.kind !== 'draft' || inbox.isDone(c.id)) return { ok: false, error: 'That draft isn’t here any more' };
      if (!inbox.take(c.id, 'send')) return { ok: false, error: 'Another chat already has this draft' };
      await answerer.sendDraft(n.question_id, c.text);
      inbox.done(c.id, 'sent');
      return { ok: true, to: names[n.from] ?? n.from_name };
    },
    'drop-draft': async c => {
      const n = inbox.note(c.id);
      if (n?.kind !== 'draft' || inbox.isDone(c.id)) return { ok: false, error: 'That draft isn’t here any more' };
      if (!inbox.take(c.id, 'drop')) return { ok: false, error: 'Another chat already has this draft' };
      answerer.dropDraft(n.question_id);
      inbox.done(c.id, 'dropped');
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
  return { close, inbox, answerer };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
