// The laptop's live line, shared by every open chat. One LineHub per laptop (run by the helper, src/daemon.js) holds
// Telepathy's live line, keeps this laptop's shared inbox and runs the answerer; each open Claude Code chat is attached
// to it through a tiny relay the add-on starts, and speaks JSON lines with it: commands in, events out. It never hands
// anything to Claude; that is the add-on's, and only when the person presses Ask Claude.
//
// A question a teammate asks goes to the answerer (src/answerer.js), which answers it for the person with a separate,
// locked Claude run when their locks allow; the person then gets a card "Answered Kabir for you" (or, in approve
// mode, a draft with Send / Edit / Don't send). A question the locks don't let it answer shows as an ordinary card.
//
// Events out:   { type: 'line', state: 'connecting' | 'live' | 'offline' | 'cut-off' | 'not-joined', me?, why? }
//                 why 'clock' (this laptop's clock is off: tried again every minute) or 'bad-key' (it stopped for good)
//               { type: 'view', notes: [{ id, from, from_name, kind, text, reply_to, sent_at, verified, mine,
//                                         new_device?, device_code?, question?, question_id?, files?, refused?,
//                                         answer_error? }] }
//                 kind 'answered' = answered for you and sent; 'draft' = waits for Send; 'settled' = how something your
//                 agent was settling ended (settled: whether it was; question: what you asked for; said: the whole talk)
//                 run_note: why a task, a question or a draft waits for the person, in plain words
//                 new_device: signed by a laptop of theirs this laptop hasn't trusted yet (no laptop of theirs vouched for
//                             it; `telepathy trust`)
//               { type: 'code-red', on, version, changed_at, by, by_me, key }: the team's switch, when a chat attaches
//                 and at every change (nothing until this laptop has heard it: silence never means off)
//               { type: 'result', req, ok, error?, code?, to?, code_red?, touches? }
//               { type: 'receipt', id, to, to_name, kind, how, at }: someone first dealt with a message this chat sent
//                 (how: read, replied, claude); only the chat that sent it is told
//               { type: 'permissions', needed, news, team, owner, email, inside, terms, items: [{ id, label, detail, on, team,
//                 no }] }: what the person still has to be asked about what they let the team do ('summary', 'checklist',
//                 'news' or 'domain'); { needed: null } when nothing, when they said later, or on a board that doesn't ask
//               { type: 'auto', asks: [{ id, kind, from_name, folders, words }] }: questions for the person about doing
//                 the next ones by themselves (src/auto.js). Both when a chat attaches and at every change; an add-on that
//                 doesn't know an event leaves it
//               a card 'answered' by one of the person's rules carries auto: the rule's id
//               view also carries put_off: [{ from_name, until }], notes put off with Later and when each is back
//               { type: 'task', id, state, text }: a task this chat sent changed ("Your task to Kabir: done")
//
// Tasks: Ask Claude on a task first takes it on the board, its one taker across every laptop of the
// person's ('untake' gives it back if Claude couldn't take it); a reply to it ends it. When the board says a task was
// taken on another laptop, or has ended, its card leaves this laptop's chats. Its sender's chat hears each change, and an
// end nobody wrote (nobody took it, or nothing heard) comes to the sender as a card.
// While Code Red is on, a task may run by itself on a laptop that was turned on (src/runner.js): then it's no card, unless
// it can't run or doesn't finish, and the card says why (run_note).
// Commands in:  { req, op: 'take', id, how } | { req, op: 'done', id, how } | { req, op: 'later', id }
//               { req, op: 'reply', id, text } | { req, op: 'release' }
//               { req, op: 'send-draft', id, text? } | { req, op: 'drop-draft', id }
//               { req, op: 'code-red', do: 'status' | 'off' | 'heard' }
//               { req, op: 'grant-text' }: the add-on switched this chat's tools off because a command is about to read
//                 teammates' words into it; the command may then show them, once, within a minute (see src/grants.js)
//               { req, op: 'shown', id }: the card that tells the person about traces, or heads-ups, is on their screen
//               { req, op: 'permissions', how, terms, yes, no, emailOk } | { req, op: 'permissions-later' }
//               { req, op: 'team-domain', email } or { ..., none: true }: the owner, which email ending is the team's
//               { req, op: 'auto-yes' | 'auto-no', id } answers an ask | { req, op: 'auto-off', id } takes a rule away
//               { req, op: 'touching', path } | { req, op: 'touching', dirs, since }: Claude changed this file, or ran a
//                 command in these folders; the result's `touches` are the teammates that concerns (src/speak-up.js)
//               { req, op: 'turn' }: a turn starts in this chat; what Claude sends in it shares one trace (src/trace.js)
//
// Each chat is named by its Claude Code process: notes it takes stay held through a reload of the add-on (a new
// relay, same chat) and are let go when that process ends.
//
// A question is kept on disk (the answerer's queue) before the line acknowledges it, and a note is in the inbox before
// then too, so a helper that stops halfway loses nothing: the board sends it again, or the next helper picks it up.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { cleanName } from '../plugin/hooks/core.js';
import { IDS, cleanEmail, domainOf, isPublicMail, worded } from '../convex/permissions.js';
import { loginWord } from './claude-login.js';
import { Answerer, HELPER_STOPPED } from './answerer.js';
import { Talker } from './talks.js';
import { answerAsk, askWords, asks, byItself, no, removeRule, yes } from './auto.js';
import { openBackend } from './backend.js';
import { boardWords, homeDir } from './client.js';
import { asCodeRed } from './code-red.js';
import { chatProcess, grantText } from './grants.js';
import { Inbox, ReceiptQueue } from './inbox.js';
import { readLocks } from './locks.js';
import { TASK_ENDED, cancelNews, takeRefusal, taskNews } from '../plugin/hooks/tasks.js';
import { Runner, readConfig } from './runner.js';
import { anyWork } from '../convex/digest.js';
import { TRACE_NOTICE, Tracer, heardTeam, keepTurn, markTold, traceState } from './trace.js';
import { CARD_FROM_HOUR, dayCard, dayTimes, readDay } from './trace-day.js';
import { SPEAK_UP_NOTICE } from '../plugin/hooks/speak-up.js';
import { CCD_CARD, GOING_MS, REMIND_MS, ccdStep, copyLine, lineFor, offerCard, readOffer, remindLater, saveOffer } from './ccd-offer.js';
import { AT_ONCE, Lookout, allow, markToldSpeakUp, toldSpeakUp } from './speak-up.js';

const EXTRA = ['new_device', 'device_code', 'question', 'question_id', 'files', 'refused', 'answer_error', 'run_note', 'board_line', 'task_records', 'auto', 'heads_up', 'settled', 'said', 'talk', 'ccd'];
export { HELPER_STOPPED };
/** The card that tells the person about traces, once, before any is kept. Its board_line makes it a line with only Done. */
const TOLD_CARD = 't_trace';
/** The owner's card about yesterday's traces, one a day: its id carries the date it's about. */
const DAY_CARD = 't_day_';
const NEEDED = ['summary', 'checklist', 'news', 'domain']; // what this laptop knows how to ask (consent.ts `mine`)
const NOT_ASKED = 'Your team’s board doesn’t ask people about permissions yet: its owner updates it with telepathy setup';
const NO_BOARD = 'Your team’s board couldn’t be asked. Try again in a moment.';
const NO_ASK = 'That isn’t being asked any more.';

/** "Later" on the question about what the person lets the team do: until tomorrow, and never less than a night. */
const laterFile = home => path.join(home, 'permissions-later.json');
export function putOffPermissions(home, pid, now = Date.now()) {
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  const f = laterFile(home);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid, until: Math.max(midnight.getTime(), now + 8 * 3600_000) }), { mode: 0o600 });
  fs.renameSync(tmp, f);
}
export function permissionsPutOff(home, pid, now = Date.now()) {
  try {
    const l = JSON.parse(fs.readFileSync(laterFile(home), 'utf8'));
    return l.pid === pid && l.until > now;
  } catch {
    return false;
  }
}

/** And the one that tells them their Claude speaks up first, before it can. */
const SPEAK_UP_CARD = 't_speak-up';
/** How long who-does-this-touch may take: less than the add-on waits for it (2.5 s, plugin/hooks/register.tsx). */
const TOUCHING_MS = 2000;

/** How a card names someone: an agent always with its person ("Alfred (Udayan's agent)"), so it can't pass for them. */
export function displayNames(people = []) {
  const byId = Object.fromEntries(people.map(p => [p.id, p]));
  return Object.fromEntries(
    people.map(p => [p.id, p.agent_of ? `${p.name} (${byId[p.agent_of]?.name ?? 'someone'}’s agent)` : p.name]),
  );
}

/** The card an answer leaves for the person: answered and sent, a draft waiting, or the question when it failed. */
export function answerCard(rec, m) {
  // In a talk, one card for all of its answers: the newest.
  const id = rec.talk ? `k_${rec.talk}` : `a_${rec.qid}`;
  const base = { from: rec.from, from_name: rec.from_name, trace: rec.trace, reply_to: null, verified: true, question: rec.question, question_id: rec.qid, files: rec.files ?? [], refused: rec.refused ?? [] };
  if (rec.status === 'sent') return { ...base, id, ...(rec.talk ? { talk: rec.talk, said: [{ mine: false, text: rec.question }, { mine: true, text: rec.answer }] } : {}), kind: 'answered', text: rec.answer, sent_at: rec.sent_at, ...(rec.auto ? { auto: rec.auto } : {}) };
  const talk = rec.talk ? { talk: rec.talk } : {};
  if (rec.status === 'draft') return { ...base, ...talk, id: `a_${rec.qid}`, kind: 'draft', text: rec.answer, sent_at: rec.at, ...(rec.note ? { run_note: rec.note } : {}) };
  return { id: rec.qid, from: rec.from, from_name: rec.from_name, kind: 'question', text: m?.text ?? rec.question, reply_to: m?.reply_to ?? null, sent_at: m?.sent_at ?? rec.at, verified: m ? m.verified === true : true, trace: m?.trace ?? rec.trace, ...talk, ...(m?.new_device ? { new_device: true, device_code: m.device_code } : {}), answer_error: rec.error ?? 'It couldn’t be answered for you.' };
}

/** Puts up the card of an answer that went, or waits. In a talk it takes the place of the one before, and comes back if
 * that one was dealt with: something new went out for the person. It keeps every answer of the talk, and what was read or
 * refused for each. */
export function putAnswer(inbox, card) {
  const talk = card.talk && card.kind === 'answered';
  // How it ended can get here before this: then it goes on that card.
  const end = talk ? inbox.view({ putOff: true }).find(n => n.talk === card.talk && n.from === card.from && n.kind === 'note') : null;
  const was = talk ? inbox.note(end?.id ?? card.id) : null;
  if (!was) return inbox.add(card);
  const all = { said: [...(was.said ?? []), ...(card.said ?? [])], files: [...new Set([...(was.files ?? []), ...card.files])], refused: [...(was.refused ?? []), ...card.refused] };
  return end ? inbox.again({ ...was, ...all }, { back: false }) : inbox.again({ ...card, ...all });
}

/** The note that says how a talk ended, as the one card for it. Everything this person's agent answered in it is on it: the
 * words of the note are the other side's, and may leave that out. */
export function endTalk(inbox, m, card) {
  const was = inbox.note(`k_${m.talk.id}`);
  for (const n of inbox.view({ putOff: true })) if (n.talk === m.talk.id && n.from === m.from) inbox.close(n.id, 'talk-ended');
  return inbox.add({ ...card, ...(was?.from === m.from ? { said: was.said ?? [], files: was.files ?? [], refused: was.refused ?? [] } : {}) });
}

/**
 * The message a card stands for and how the person dealt with it, for the board and its sender to hear; null when
 * there's nothing to tell. A line the board wrote counts as seen and tells nobody (the board knows it's its own). An
 * answer card stands for the teammate's question. A note whose proof didn't check out tells nobody: it may not be from
 * whoever the board says.
 */
export function receiptFor(n, how) {
  if (!n || !['read', 'replied', 'claude'].includes(how)) return null;
  if (n.board_line === 'trace') return null; // said by this laptop, not by the board: it knows no such message
  if (n.board_line === 'trace-day') return null; // the same
  if (n.board_line === 'speak-up') return null; // the same
  if (n.board_line === 'ccd') return null; // the same
  if (n.board_line === 'task-ended') return null; // this laptop's own card about a task, not a message
  if (n.board_line) return { id: n.id, how: 'read' };
  // An answer card tells the asker only when the person sends them words of their own (Reply, or Send on a draft):
  // they already have the answer, and Done or Don't send isn't the person reading their question.
  if (['answered', 'draft', 'settled'].includes(n.kind)) return n.question_id && how === 'replied' ? { id: n.question_id, how } : null;
  if (n.verified !== true) return null;
  return { id: n.id, how };
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * One laptop's live line, inbox and answerer, shared by every chat attached to it. start() opens the line; attach()
 * adds a chat (a session name, its Claude Code process, and how to talk to it) and returns { onLine, detach }.
 */
export class LineHub {
  constructor({ home = homeDir(), backend = openBackend(home), answerer, runner, runnerOptions, tickMs = 10_000, isChatAlive = isAlive, now = Date.now, copy = copyLine } = {}) {
    Object.assign(this, { home, backend, answerer, runner, runnerOptions, tickMs, isChatAlive, now, copy });
    this.chats = new Set();
    this.inflight = 0; // chats' commands still running (a reply or an answer on its way out)
    this.sending = new Set(); // the notes whose reply is on its way
    this.names = {};
    // What this person lets the team do, as the board last said: undefined until it has, null when it doesn't ask people.
    this.permissions = backend.permissions ? undefined : null;
    this.looks = 0;
    this.lineEvent = backend.joined ? { type: 'line', state: 'connecting', me: backend.me } : { type: 'line', state: 'not-joined' };
    this.closed = false;
    this.loginStop = new AbortController();
    this.over = new Set(); // talks that were stopped (onStopped)
  }

  get joined() {
    return !!this.backend.joined;
  }

  /** Something the hub is doing that a helper shouldn't stop in the middle of: an answer or a task running, or a chat's
   * command (a reply, a draft being sent) not finished yet. */
  get busy() {
    return this.inflight > 0 || !!this.answerer?.working || !!this.runner?.working || !!this.talker?.working;
  }

  /** This laptop runs tasks: its helper stays with no chat open. */
  get staysUp() {
    return !!this.runner?.staysUp;
  }

  start() {
    if (!this.joined || this.started) return this;
    this.started = true;
    const { home, backend } = this;
    // The hub's own door to the inbox: adding a note doesn't depend on which chat it is.
    this.inbox = new Inbox(path.join(home, 'inbox'), { session: 'helper' });
    this.inbox.prune();
    // What the person dealt with in Claude, until the board has it: their sender hears.
    this.receiptsOut = new ReceiptQueue(path.join(home, 'receipts-out'));
    this.receiptsOut.prune();
    const answerer = (this.answerer ??= new Answerer({ home, backend }));
    this.tracer = answerer.tracer ?? new Tracer({ home, backend });
    this.tracer.recover();
    // A board that can say whether the team keeps traces is asked first (onTraces below).
    if (!backend.traceDay) this.tellTraces();
    if (backend.speakUpLook) this.lookout = new Lookout({ home, look: since => backend.speakUpLook(since), people: () => backend.people(), me: backend.meId });
    // A question from the queue that was dealt with here: an answer card, or the question as a card when it wasn't
    // answered here (the locks don't allow it, a new laptop, an unchecked proof, it failed).
    answerer.onResult = (out, m) => {
      if (out.record) putAnswer(this.inbox, answerCard(out.record, m));
      else if (!out.handled) this.addCard(m, out.note);
      else if (out.by === 'talk-over') this.over.add(m.talk.id);
      if (out.record?.ran_out) void this.offerCcd('ran-out');
      this.dropStopped();
      this.showAll();
    };
    // An answer that was running in a helper (or an older chat's helper) that stopped: the question comes back as a card.
    for (const rec of answerer.list())
      if (rec.status === 'running' && !isAlive(rec.pid)) {
        Object.assign(rec, { status: 'failed', error: HELPER_STOPPED });
        answerer.save(rec);
        this.inbox.add(answerCard(rec));
      }

    const runner = (this.runner ??= new Runner({
      home,
      backend,
      tracer: this.tracer,
      onCard: (m, note, tried) => {
        this.cardAgain(m, note, tried);
        this.showAll();
      },
      onStart: mid => {
        if (this.inbox.close(mid, 'task-running')) this.showAll();
      },
      allowed: () => {
        const i = this.permissions?.items?.find(x => x.id === 'code-red');
        return !i || i.on ? null : i.team === false ? 'team-off' : i.no ? 'not-agreed' : 'not-asked';
      },
      // Whether the person approves this sender's tasks first. One they sent themselves is theirs already.
      byItself: (at, task) => (task.from === backend.meId ? { auto: true } : byItself(at, task)),
      onRanOut: () => void this.offerCcd('ran-out'),
      ...this.runnerOptions,
    }));
    runner.start();

    // What this laptop's agent is settling with someone else's (src/talks.js).
    if (backend.talk)
      this.talker ??= new Talker({
        home,
        backend,
        answerer,
        onEnd: card => {
          this.inbox.add(card);
          this.showAll();
        },
        onLate: m => {
          this.addCard(m);
          this.showAll();
        },
      });

    this.setLine({ type: 'line', state: 'connecting', me: backend.me });
    this.stop = backend.connect(
      async m => {
        if (!this.names[m.from]) await this.loadNames();
        // Kept on disk before this returns; only then is it acknowledged. If keeping it throws (a full disk), it isn't,
        // and the board sends it again.
        if (m.kind === 'question') {
          answerer.enqueue({ ...m, from_name: this.names[m.from] ?? 'someone' });
          // Answering takes a while: the line goes on, and the card comes when the answer is done.
          void answerer.pump();
          return;
        }
        if (m.talk && this.heardTalk(m)) return this.showAll();
        // A task may run by itself here; kept on disk the same way. If it doesn't run, or doesn't finish, it's a card.
        const offered = m.kind === 'task' ? runner.offer({ ...m, from_name: this.names[m.from] ?? 'someone' }) : { kept: false };
        if (offered.kept) return;
        this.addCard(m, offered.note);
        this.showAll();
      },
      {
        onReady: () => {
          this.setLine({ type: 'line', state: 'live', me: backend.me });
          // Questions kept earlier and not yet dealt with (a helper stopped halfway): picked up now.
          void answerer.pump();
          void this.talker?.pump();
          void this.tracer.flush();
          void this.flushReceipts();
          // A board that doesn't ask people never says so by itself (onPermissions).
          if (!this.permissions) void this.lookPermissions();
          void this.tellSpeakUp();
        },
        onReceipt: r => void this.onReceipt(r),
        onCodeRed: state => this.setCodeRed(state),
        onTraces: on => this.heardTraces(on),
        onStopped: ids => this.stopped(ids),
        onTask: t => void this.onTask(t),
        onPermissions: p => this.heardPermissions(p),
        onClose: ({ cutOff, why } = {}) => this.setLine({ type: 'line', state: cutOff ? 'cut-off' : 'offline', ...(why ? { why } : {}) }),
      },
    );

    // Other programs on this laptop change the same folder (an older chat's helper, `telepathy listen`): a note they
    // took, put off or answered drops out of every chat here.
    this.watcher = fs.watch(this.inbox.dir, () => this.showSoon());
    // Notes put off come back, a chat that closed without letting go stops holding its notes, and a chat whose
    // Claude Code ended is let go.
    this.dropOldDay();
    this.tick = setInterval(() => {
      this.reap();
      this.dropOldDay();
      this.dropStopped();
      this.showAll();
      if (this.lineEvent.state === 'live') void this.tracer.flush();
      if (this.lineEvent.state === 'live') void this.talker?.pump();
      void this.flushReceipts();
      void this.tellDay();
      void this.lookCcd();
      if (this.lineEvent.state === 'live') void this.tellLogin();
    }, this.tickMs);
    this.tick.unref?.();
    this.loadNames().then(() => this.showAll());
    return this;
  }

  async loadNames() {
    try {
      const { people } = await this.backend.people();
      this.names = displayNames(people);
      this.isOwner = people.some(p => p.id === this.backend.pid && p.role === 'owner' && !p.agent_of);
      // A person and their agents are one person for tasks (convex/consent.ts mayRun).
      const root = id => people.find(p => p.id === id)?.agent_of ?? id;
      this.same = new Set(people.filter(p => root(p.id) === root(this.backend.meId)).map(p => p.id));
    } catch {}
  }

  /** A message left for the person. A teammate's question or task leaves a record that it was, and nothing about why. */
  addCard(m, note) {
    const fresh = this.inbox.add({ ...this.asCard(m), ...(note ? { run_note: note } : {}) });
    if (fresh && m.verified === true && (m.kind === 'question' || m.kind === 'task'))
      this.tracer.start({ mid: m.id, trace: m.trace, work: 'card' }).finish('ok');
  }

  /** The board says which talks were stopped, each time one is. */
  stopped(ids) {
    this.over = new Set(ids);
    this.dropStopped();
    this.showAll();
    this.talker?.stopped(ids);
  }

  /** What waits for the person in a talk that was stopped: nobody waits for it any more, so its card goes and its draft can't
   * be sent. A card a chat holds stays until it lets go: they may be writing in it. What their agent already said stays too. */
  dropStopped() {
    if (!this.over.size) return;
    for (const n of this.inbox.view({ putOff: true })) {
      if (!this.over.has(n.talk) || !['question', 'draft'].includes(n.kind)) continue;
      if (n.kind === 'draft') {
        const rec = this.answerer.waitingDraft(n.question_id);
        if (!rec) continue; // on its way at this moment
        this.answerer.endDraft(rec);
      }
      this.inbox.close(n.id, 'talk-ended');
    }
  }

  /** A message in a talk, not a question. True when it needs no card of its own: an answer this laptop's agent reads now, or
   * another laptop of this person's does, and the note that says how a talk ended, which takes the place of the cards before it. */
  heardTalk(m) {
    const ok = m.verified === true && !m.new_device;
    if (m.talk.ends) {
      if (ok) endTalk(this.inbox, m, this.asCard(m));
      return ok;
    }
    if (m.talk.did === this.backend.did) return !!this.talker?.heard(m);
    return ok && m.talk.open === true;
  }

  // ---------- What the person lets the team do, and what may go by itself ----------

  /** The board said what this person lets the team do: every chat hears what's new to it. */
  heardPermissions(p) {
    this.looks++;
    this.permissions = p ?? null;
    this.showAll();
  }

  /** Asks the board now. An answer that was overtaken by newer news is dropped. */
  async lookPermissions() {
    if (!this.backend.permissions) return;
    const look = ++this.looks;
    try {
      const p = await this.backend.permissions();
      if (look === this.looks) this.heardPermissions(p);
    } catch {}
  }

  /** What the person still has to be asked, or null while that isn't known. The team's words are cleaned, and only ever
   * shown to the person: nothing here is for Claude. */
  permissionsEvent() {
    const p = this.permissions;
    if (p === undefined) return null;
    if (!NEEDED.includes(p?.needed) || permissionsPutOff(this.home, this.backend.meId)) return { type: 'permissions', needed: null };
    const owner = cleanName(p.owner);
    return {
      type: 'permissions',
      needed: p.needed,
      news: (p.news ?? []).filter(id => IDS.includes(id)),
      team: p.team ? cleanName(p.team) : null,
      owner,
      email: cleanEmail(p.email),
      inside: p.inside === true,
      terms: p.terms,
      items: worded(p.items ?? [], owner).map(({ id, label, detail, on, team, no }) => ({ id, label, detail, on, team, no })),
    };
  }

  /** Whether a rule for this sender would do anything here, so whether it's worth counting and asking: only while the
   * person approves things first, and never for what they or the team don't allow. */
  offers({ kind, from }) {
    const p = this.permissions;
    if (p === undefined) return false;
    const { locks, problem } = readLocks(this.home);
    if (problem || locks.mode !== 'approve') return false;
    const on = id => p === null || p.items?.find(i => i.id === id)?.on === true;
    return kind === 'task' ? readConfig(this.home).on && on('code-red') && (!!this.same?.has(from) || on('tasks')) : on('answers');
  }

  /** The asks to put to the person now. One whose teammate isn't known (yet, or any more) isn't shown. */
  asksNow() {
    return asks(this.home).filter(a => this.names[a.from] && this.offers(a));
  }
  autoEvent() {
    return { type: 'auto', asks: this.asksNow().map(a => ({ id: a.id, kind: a.kind, from_name: cleanName(this.names[a.from]), folders: a.folders, words: askWords(a, this.names[a.from]) })) };
  }

  /** Both of these as they are now. A board that says something this laptop can't read keeps no chat from its notes. */
  asking() {
    try {
      return this.joined ? [this.permissionsEvent(), this.autoEvent()] : [];
    } catch {
      return [];
    }
  }
  /** Tells a chat what of it is new to it. */
  tell(c, events = this.asking()) {
    if (!c.inbox) return;
    for (const ev of events) {
      const s = ev && JSON.stringify(ev);
      if (!s || c.told[ev.type] === s) continue;
      c.told[ev.type] = s;
      c.emit(ev);
    }
  }

  /** A teammate's task was handed to Claude (a yes) or dismissed (the count starts again). Never in the way of either. */
  countTask(n, how) {
    if (n?.kind !== 'task' || n.verified !== true || n.board_line || n.from === this.backend.meId) return;
    try {
      if (how === 'dismissed' || how === 'replied') no(this.home, { kind: 'task', from: n.from });
      else if (how === 'ask' && this.offers({ kind: 'task', from: n.from })) yes(this.home, { kind: 'task', from: n.from });
    } catch {}
  }

  /** Nothing is recorded until the person was told: a card says it, and counts once a chat says it drew it, whole (`shown`).
   * An add-on from before traces doesn't say so: the card comes back the next time the helper starts. */
  tellTraces() {
    try {
      const { on, team, told } = traceState(this.home);
      if (!on || !team || told !== null) return;
      fs.rmSync(this.inbox.file(TOLD_CARD, 'done'), { force: true });
      this.inbox.add({ id: TOLD_CARD, from: '', from_name: 'Board', kind: 'trace', board_line: 'trace', text: TRACE_NOTICE, reply_to: null, sent_at: Date.now(), verified: false });
    } catch {}
  }

  /** Whether the team keeps traces, now and whenever its owner changes it (null: the board couldn't say, so what it said
   * before holds). Off: this laptop keeps none, and nobody is told that it does. */
  heardTraces(on) {
    try {
      if (on !== null) heardTeam(this.home, on);
      if (on !== false) this.tellTraces();
      else if (traceState(this.home).told === null) this.dropCard(TOLD_CARD);
    } catch {}
    this.showAll();
  }

  /** A card this laptop wrote itself goes, from every chat. */
  dropCard(id) {
    for (const ext of ['json', 'taken', 'later', 'done']) fs.rmSync(this.inbox.file(id, ext), { force: true });
  }

  /** Yesterday's card says "yesterday", so it goes when that day is over. */
  dropOldDay() {
    const { date } = dayTimes('yesterday', this.now());
    if (this.dayNow === date) return;
    try {
      for (const f of fs.readdirSync(this.inbox.dir)) if (f.startsWith(DAY_CARD) && f.endsWith('.json') && f !== `${DAY_CARD}${date}.json`) this.dropCard(f.slice(0, -5));
      this.dayNow = date;
    } catch {}
  }

  /** Once a day, in the morning, the owner gets a card about yesterday's traces, on the first of their laptops with a chat
   * open. A day with no work has none. */
  async tellDay() {
    if (this.isOwner === false || !this.backend.traceDay || this.lineEvent.state !== 'live' || !this.chats.size || this.closed) return;
    const now = this.now();
    if (new Date(now).getHours() < CARD_FROM_HOUR || this.askedDay > now - 15 * 60_000) return;
    const { date } = dayTimes('yesterday', now);
    if (this.dayTold === date || !traceState(this.home).team) return;
    this.askedDay = now;
    const id = `${DAY_CARD}${date}`;
    try {
      // The card is here already, or was dealt with: this only started again.
      if (fs.existsSync(this.inbox.file(id, 'json'))) return void (this.dayTold = date);
      await this.loadNames(); // whoever joined since this started has a name too
      if (!this.isOwner) return;
      // The day is taken before it's added up, so the owner's other laptops needn't. If this stops halfway, it's still its
      // to take.
      if (!(await this.backend.takeTraceDay(date)).mine) return void (this.dayTold = date);
      const r = await readDay((from, to) => this.backend.traceDay(from, to), 'yesterday', now);
      this.dayTold = date;
      if (!anyWork(r.day)) return;
      const text = dayCard(r, { name: id => this.names[id] ?? 'someone', me: this.backend.pid });
      this.inbox.add({ id, from: '', from_name: 'Board', kind: 'trace', board_line: 'trace-day', text, reply_to: null, sent_at: now, verified: false });
      this.showAll();
    } catch (e) {
      // Asked again later: soon when the board was away, in a few hours when it's older than this.
      if (e?.code === 'old-board') this.askedDay = now + 6 * 3600_000;
    }
  }

  /** Their Claude can't speak up first until they were told it does: a card says so, once, when the team has listed a
   * project, unless they have it off. Counts once a chat says it drew it (`shown`). */
  async tellSpeakUp() {
    try {
      if (!this.lookout || toldSpeakUp(this.home)) return;
      await this.lookout.refresh();
      if (this.closed || toldSpeakUp(this.home)) return;
      // Asked again when a chat next changes something (touching), so the card still comes once there's a project.
      if (!this.lookout.ready || !this.lookout.board.projects?.length || this.inbox.note(SPEAK_UP_CARD)) return;
      fs.rmSync(this.inbox.file(SPEAK_UP_CARD, 'done'), { force: true });
      this.inbox.add({ id: SPEAK_UP_CARD, from: '', from_name: 'Board', kind: 'speak-up', board_line: 'speak-up', text: SPEAK_UP_NOTICE, reply_to: null, sent_at: Date.now(), verified: false });
      this.showAll();
    } catch {}
  }

  /** The team's owner can see whether each agent can answer, and that it uses ccd: this laptop says how its own signs in, in
   * one word, when it changes and once a day. Looked at every hour, and every ten minutes while it can't answer. */
  async tellLogin() {
    const { backend, home } = this;
    const now = Date.now();
    if (!backend.sayLogin || this.closed || this.tellingLogin || now < (this.loginAgain ?? 0)) return;
    this.tellingLogin = true;
    try {
      this.loginAgain = now + 60 * 60_000;
      if (!(await backend.keepsLogins())) return; // an older board: Claude Code isn't even asked
      const how = await loginWord(home, this.answerer?.env, { signal: this.loginStop.signal });
      this.loginAgain = now + (how === 'none' ? 10 : 60) * 60_000;
      if (!how || this.closed || (this.saidLogin?.how === how && now - this.saidLogin.at < 86_400_000)) return;
      if (await backend.sayLogin(how)) this.saidLogin = { how, at: now };
    } catch {
      this.loginAgain = now + 10 * 60_000; // it matters to nobody's work: later is fine
    } finally {
      this.tellingLogin = false;
    }
  }

  // ---------- ccd, for someone it would help (src/ccd-offer.js) ----------

  ccdStep() {
    return ccdStep(this.home, this.answerer?.env);
  }
  /** Its card while it's up, or null. */
  ccdCard() {
    return this.inbox.isDone(CCD_CARD) ? null : this.inbox.note(CCD_CARD);
  }
  /** Up, or changed where it is: it keeps its place among the other cards. */
  putCcd(card) {
    this.inbox.again({ id: CCD_CARD, from: '', from_name: 'Board', kind: 'ccd', board_line: 'ccd', ...card, reply_to: null, sent_at: this.ccdCard()?.sent_at ?? this.now(), verified: false });
    this.showAll();
  }
  closeCcd(how) {
    if (this.inbox.close(CCD_CARD, how)) this.showAll();
  }

  /** Their one Claude account ran out, or a week is over since they said later: the card, unless it's up already, they
   * never want it, or ccd isn't for them. */
  async offerCcd(why) {
    const quiet = () => {
      const o = readOffer(this.home);
      return this.closed || o.state === 'never' || (o.state === 'later' && o.until > this.now()) || !!this.ccdCard();
    };
    if (this.offering || quiet()) return;
    this.offering = true;
    try {
      const step = await this.ccdStep();
      if (step === 'unknown' || quiet()) return; // a reminder waits until ccd can be asked; or they said something meanwhile
      if (lineFor(step)) this.putCcd(offerCard('offer', step, { why }));
      saveOffer(this.home, { state: 'told' });
    } catch {
    } finally {
      this.offering = false;
    }
  }

  /** Every few seconds: a reminder that's due, what they said in a terminal, and what changed on the laptop since the card
   * was put up. */
  async lookCcd() {
    if (this.lookingCcd) return;
    this.lookingCcd = true;
    try {
      const o = readOffer(this.home);
      if (o.state === 'later' && o.until <= this.now()) return void (await this.offerCcd('reminder'));
      const card = this.ccdCard();
      if (!card) return;
      if (o.state === 'later' || o.state === 'never') return this.closeCcd(o.state);
      const { at, step, why, since } = card.ccd ?? {};
      if (at === 'ready') return;
      if (at === 'going' && this.now() - since > GOING_MS) {
        remindLater(this.home, this.now()); // they pressed Set it up, and nothing came of it
        return this.closeCcd('later');
      }
      if (at === 'offer' && this.now() - card.sent_at > REMIND_MS) return this.closeCcd('old'); // long ago: told again when it happens again
      const next = await this.ccdStep();
      if (next === step || next === 'unknown') return;
      if (this.closed || this.ccdCard()?.ccd?.at !== at || ['later', 'never'].includes(readOffer(this.home).state)) return; // they pressed something meanwhile
      if (next === null) return this.closeCcd('not-needed');
      this.putCcd(next === 'none' ? offerCard('ready') : offerCard(at, next, { why, since }));
    } catch {
    } finally {
      this.lookingCcd = false;
    }
  }

  /** What they pressed on it. 'done' is for the card that says ccd is there; on the others, an add-on from before their
   * buttons has nothing else, and it means later. */
  async onCcd(press) {
    if (!['start', 'later', 'never', 'done'].includes(press)) return { ok: false, code: 'usage', error: 'Nothing changed: say start, later, never or done' };
    const over = () => !this.ccdCard() || readOffer(this.home).state === 'never'; // dealt with in another chat, or in a terminal
    if (over()) {
      this.closeCcd('never');
      return { ok: true };
    }
    if (press === 'start') {
      let step = await this.ccdStep();
      if (over()) return { ok: true };
      if (step === 'unknown') step = this.ccdCard().ccd?.step;
      if (step === null) {
        this.closeCcd('not-needed');
        return { ok: false, error: 'Your agent doesn’t need ccd any more: it signs in another way now.' };
      }
      if (step === 'none') this.putCcd(offerCard('ready'));
      else this.putCcd(offerCard('going', step, { why: this.ccdCard().ccd?.why, since: this.now(), copied: await this.copy(lineFor(step)) }));
      return { ok: true };
    }
    if (press === 'never') saveOffer(this.home, { state: 'never' });
    else if (press === 'later' || this.ccdCard().ccd?.at !== 'ready') remindLater(this.home, this.now());
    this.closeCcd(press);
    return { ok: true };
  }

  /** The person dealt with a card in Claude: kept, then told to the board (see receiptFor). */
  tellSeen(n, how) {
    const r = receiptFor(n, how);
    if (!r || !this.receiptsOut || !this.backend.seen) return;
    try {
      this.receiptsOut.add(r.id, r.how);
    } catch {
      return;
    }
    void this.flushReceipts();
  }

  /** Tells the board what waits, oldest first. Refused for good (not this person's, a board older than 0.1.3): dropped.
   * The board away: tried again on the next tick. */
  async flushReceipts() {
    if (!this.receiptsOut || !this.backend.seen || this.flushing || this.closed) return;
    this.flushing = true;
    try {
      for (const r of this.receiptsOut.waiting()) {
        try {
          await this.backend.seen(r.id, r.how);
          this.receiptsOut.told(r.id);
        } catch (e) {
          if (/Could not find/i.test(String(e?.message ?? ''))) this.receiptsOut.told(r.id, 'old-board');
          else if (e?.code && e.code !== 'error') this.receiptsOut.told(r.id, e.code);
          else break;
        }
      }
    } catch {
    } finally {
      this.flushing = false;
    }
  }

  /** Someone dealt with a message this person sent: said in the chat on this laptop that sent it, if it's open. */
  async onReceipt(r) {
    const chat = this.backend.sentFrom?.(r.id);
    if (!chat) return;
    if (!this.names[r.to]) await this.loadNames();
    const ev = { type: 'receipt', id: r.id, to: r.to, to_name: this.names[r.to] ?? 'They', kind: r.kind, how: r.how, at: r.at, ...(r.heads_up ? { heads_up: true } : {}) };
    for (const c of this.chats) if (c.pid === chat) c.emit(ev);
  }

  /** A task this person sent or got changed on the board (see the top of this file). */
  async onTask(t) {
    const me = this.backend.meId;
    if (!me || !this.inbox) return;
    if (t.to === me) this.runner?.taskChanged(t);
    // A run of this laptop's that didn't end as done leaves a card, and the runner puts it up: news of that end, whenever
    // it comes, isn't news of an end for the person.
    const itsRun = t.here && t.how === 'laptop' && ['blocked', 'failed', 'unknown'].includes(t.state);
    if (t.to === me && ((TASK_ENDED.includes(t.state) && !itsRun) || (t.state === 'running' && !t.here)))
      if (this.inbox.close(t.id, `task-${t.state}`)) this.showAll();
    // Called off while a chat here works on it: that chat hears it at once.
    if (t.to === me && t.state === 'cancelled' && t.chat) {
      if (!this.names[t.from]) await this.loadNames();
      for (const c of this.chats) if (c.session === t.chat) c.emit({ type: 'task', id: t.id, state: t.state, text: cancelNews(this.names[t.from]) });
    }
    if (t.from !== me) return;
    if (!this.names[t.to]) await this.loadNames();
    const self = t.to === me;
    const toName = self ? 'yourself' : (this.names[t.to] ?? 'someone');
    // An end nobody wrote comes as a card, so it isn't missed. (Your own laptop's stop has a card of its own.)
    if (t.state === 'expired' || t.state === 'unknown' || (t.state === 'failed' && t.why === 'stopped' && !self)) {
      this.inbox.add({ id: `t_${t.id}_${t.state}`, from: t.to, from_name: toName, kind: 'note', board_line: 'task-ended', text: taskNews(t, toName), reply_to: null, sent_at: t.at, verified: true });
      this.showAll();
    }
    // Said in the chat that sent it. Ask Claude and a reply are already said by their receipts.
    const said = (t.state === 'running' && ['command', 'laptop'].includes(t.how)) || ['blocked', 'failed', 'unknown', 'expired'].includes(t.state) || (t.state === 'done' && t.how !== 'reply');
    const chat = said && !self ? this.backend.sentFrom?.(t.id) : null;
    if (chat) for (const c of this.chats) if (c.pid === chat) c.emit({ type: 'task', id: t.id, state: t.state, text: taskNews(t, toName) });
  }

  /** A task's card, new or back again, with why it's here (src/runner.js). One the person dealt with while it waited its
   * turn stays away, unless this laptop has `tried` the task since. */
  cardAgain(m, note, tried = false) {
    if (!this.inbox.note(m.id)) return this.addCard(m, note);
    if (tried || !this.inbox.isDone(m.id)) this.inbox.again({ ...this.asCard(m), ...(note ? { run_note: note } : {}) }, { back: tried });
  }

  asCard(m) {
    return {
      id: m.id,
      from: m.from,
      from_name: this.names[m.from] ?? m.from_name ?? 'someone',
      kind: m.kind,
      // A board line's label is the joiner's own words: a card shows fixed words instead (it's never handed to Claude,
      // but its title sits in the chat's view).
      text: m.board_line ? boardWords(m, id => this.names[id] ?? 'someone') : m.text,
      reply_to: m.reply_to ?? null,
      sent_at: m.sent_at,
      verified: m.verified === true,
      ...(m.trace ? { trace: m.trace } : {}),
      ...(m.talk ? { talk: m.talk.id } : {}),
      ...(m.new_device ? { new_device: true, device_code: m.device_code } : {}),
      // A line the board wrote itself: the card says so, and offers nothing but Done.
      ...(m.board_line ? { board_line: m.board_line } : {}),
      // A task on a board that keeps task records: the card can say what a reply does to it.
      ...(m.kind === 'task' && m.tasks === true ? { task_records: true } : {}),
      // Their agent sent it by itself (speaking up first): the card says so.
      ...(m.heads_up === true ? { heads_up: true } : {}),
    };
  }

  setLine(ev) {
    this.lineEvent = ev;
    for (const c of this.chats) c.emit(ev);
  }

  /** The switch as this laptop says it: names from the team's list, "you" for this person. */
  codeRedOf(r) {
    return asCodeRed(r, { me: this.backend.pid, name: id => this.names[id] });
  }

  /** The team's switch, or a change to it: every chat hears, at once. */
  setCodeRed(state) {
    this.codeRedState = state;
    this.runner?.setSwitch(state);
    const ev = { type: 'code-red', ...this.codeRedOf({ state }) };
    if (this.codeRedEvent?.changed_at === ev.changed_at) return;
    this.codeRedEvent = ev;
    for (const c of this.chats) c.emit(ev);
  }

  show(c) {
    if (!c.inbox) return;
    const notes = c.inbox.view().map(n => ({
      id: n.id,
      from: n.from,
      from_name: this.names[n.from] ?? n.from_name ?? 'someone',
      kind: n.kind,
      text: n.text,
      reply_to: n.reply_to ?? null,
      sent_at: n.sent_at,
      verified: n.verified === true,
      mine: n.mine,
      ...Object.fromEntries(EXTRA.filter(k => n[k] !== undefined).map(k => [k, n[k]])),
    }));
    // Notes put off with Later, and when each is back: the add-on says so in a quiet line.
    const put_off = c.inbox.putOff().map(p => ({ from_name: this.names[p.from] ?? p.from_name ?? 'someone', until: p.until }));
    const s = JSON.stringify([notes, put_off]);
    if (s !== c.last) {
      c.last = s;
      c.emit({ type: 'view', notes, put_off });
    }
  }

  showAll() {
    const events = this.chats.size ? this.asking() : [];
    for (const c of this.chats) {
      try {
        this.show(c);
        this.tell(c, events);
      } catch {}
    }
  }

  showSoon(ms = 30) {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => this.showAll(), ms);
    this.soon.unref?.();
  }

  /** Chats whose Claude Code process ended: let go (their relay may linger a moment after). */
  reap() {
    for (const c of [...this.chats]) if (c.pid && !this.isChatAlive(c.pid)) c.end();
  }

  /**
   * A chat joins: `session` names it (its notes are held under that name), `pid` is its Claude Code process, `emit`
   * sends it an event, `end` closes its connection. Returns { onLine(raw), detach() }.
   */
  attach({ session, pid, emit, end = () => {} }) {
    const c = { session, pid, emit, last: '', told: {}, inbox: null, detached: false };
    c.end = () => {
      try {
        end();
      } catch {}
      detach();
    };
    const detach = () => {
      if (c.detached) return;
      c.detached = true;
      this.chats.delete(c);
      // Notes it held stay held while its Claude Code process lives (a reload); once that ends, the others show them.
      this.showSoon(300);
    };
    if (this.joined) c.inbox = new Inbox(path.join(this.home, 'inbox'), { session, pid });
    this.chats.add(c);
    emit(this.lineEvent);
    if (this.codeRedEvent) emit(this.codeRedEvent);
    this.show(c);
    this.tell(c);

    const commands = this.joined ? this.commands(c) : {};
    const onLine = async raw => {
      let cmd;
      try {
        cmd = JSON.parse(raw);
      } catch {
        return;
      }
      if (!cmd || typeof cmd !== 'object') return;
      let out;
      this.inflight++;
      try {
        out = !this.joined
          ? { ok: false, error: 'This laptop hasn’t joined a team' }
          : this.quiet
            ? { ok: false, error: 'Telepathy is reconnecting; try again in a moment' }
            : commands[cmd.op]
              ? await commands[cmd.op](cmd)
              : { ok: false, error: `Unknown command ${cmd.op}` };
      } catch (e) {
        out = { ok: false, error: e.message, ...(e.code ? { code: e.code } : {}) };
      } finally {
        this.inflight--;
      }
      if (c.detached) return;
      emit({ type: 'result', req: cmd.req, ...out });
      this.showAll();
    };
    return { onLine, detach, chat: c };
  }

  commands(c) {
    const { inbox } = c;
    const name = n => this.names[n.from] ?? n.from_name;
    // Read, Reply and Ask Claude are the ways a person deals with a note in Claude: each is told to the board (once, the
    // first), so the sender hears. Later, Dismiss and opening a reply box aren't.
    const seenBy = { read: 'read', ask: 'claude' };
    return {
      take: async x => {
        const n = inbox.note(x.id);
        if (!inbox.take(x.id, x.how)) return { ok: false, ...(n?.kind === 'task' ? { error: 'Another chat of yours already has this task.' } : {}) };
        // Ask Claude on a task: on a board that keeps task records (its task messages say so), the board's one taker
        // decides, across every laptop of theirs, and if the board can't be asked, nothing goes: never two takers. A
        // board without task records has no takers: it goes on as before.
        if (x.how === 'ask' && n?.kind === 'task' && n.verified === true && n.task_records === true && this.backend.takeTask) {
          let r;
          try {
            r = await this.backend.takeTask(x.id, 'claude', c.session);
          } catch (e) {
            inbox.let(x.id);
            return { ok: false, error: `Not handed to Claude: the board couldn’t say whether another chat has this task (${e?.code === 'error' || !e?.code ? 'try again in a moment' : e.message}).` };
          }
          if (r && !r.ok) {
            inbox.let(x.id);
            if (r.why !== 'another-chat') inbox.close(x.id, `task-${r.state}`);
            return { ok: false, error: takeRefusal(r.why, r.state, r.how) };
          }
        }
        if (x.how === 'read') this.tellSeen(n, 'read');
        return { ok: true };
      },
      // Claude couldn't take a task this chat took: the board gives it back, for another chat or laptop.
      untake: async x => {
        const n = inbox.note(x.id);
        if (n?.kind === 'task' && this.backend.releaseTask) await this.backend.releaseTask(x.id, c.session).catch(() => {});
        // And on this laptop: the other chats can take it again.
        inbox.let(x.id);
        return { ok: true };
      },
      done: x => {
        const ok = inbox.done(x.id, x.how);
        if (ok && x.id === CCD_CARD && inbox.note(x.id)?.ccd?.at !== 'ready') remindLater(this.home, this.now()); // an add-on from before its buttons has only Done
        if (ok && seenBy[x.how]) this.tellSeen(inbox.note(x.id), seenBy[x.how]);
        if (ok) this.countTask(inbox.note(x.id), x.how);
        return { ok };
      },
      later: x => ({ ok: inbox.later(x.id) }),
      ccd: x => this.onCcd(x.do),
      release: () => (inbox.release(), { ok: true }),
      'code-red': async x => {
        const { codeRed } = this.backend;
        // Any program on this laptop can write here, so nothing here switches it on (an older add-on still asks).
        if (x.do === 'on') return { ok: false, code: 'touch-id', error: 'Nothing changed. On takes the owner’s Touch ID. In a new chat type /code-red on, or run telepathy code-red on' };
        if (x.do === 'off') {
          const r = await codeRed.off();
          const code_red = this.codeRedOf(r);
          return r.state.on ? { ok: false, code: 'newer-on', error: 'Code Red was switched on again after your off, so it’s still on. Say it again to stop this one.', code_red } : { ok: true, code_red };
        }
        if (x.do !== 'status' && x.do !== 'heard') return { ok: false, code: 'usage', error: 'Nothing changed: ask for status, off or heard' };
        const now = await codeRed.read();
        return { ok: true, code_red: this.codeRedOf(x.do === 'heard' ? await codeRed.heard(now.state.version) : now) };
      },
      // This chat's own Claude Code process only: a grant never goes to a shell or terminal above it.
      'grant-text': () => (grantText(this.home, chatProcess(c.pid)), { ok: true }),
      shown: x => {
        if (x.id === TOLD_CARD) markTold(this.home);
        if (x.id === SPEAK_UP_CARD) markToldSpeakUp(this.home);
        return { ok: true };
      },
      // Claude in this chat changed a file, or ran a command that may have: the teammates that touches, each named once
      // per chat for each thing.
      touching: async x => {
        if (!this.lookout) return { ok: true, touches: [] };
        const look = x.path ? this.lookout.touches(x.path) : this.lookout.touchesSince(Array.isArray(x.dirs) ? x.dirs : [], x.since);
        // Sooner than the chat gives up on it: a slow one is left out, and not counted as told.
        const all = await Promise.race([look, new Promise(r => setTimeout(r, TOUCHING_MS, []).unref())]);
        c.named ??= new Set();
        const touches = all.filter(t => !c.named.has(t.key)).slice(0, AT_ONCE);
        for (const t of touches) c.named.add(t.key);
        allow(this.home, touches);
        // Not told yet, and the team has listed a project since: now the card can come.
        if (!toldSpeakUp(this.home)) void this.tellSpeakUp();
        return { ok: true, touches: touches.map(({ key, ...t }) => t) };
      },
      // What the person said about what they let the team do. The board holds them to it; every chat hears what's left.
      permissions: async x => {
        if (!this.backend.setPermissions) return { ok: false, error: NOT_ASKED };
        const ids = l => (Array.isArray(l) ? l.filter(id => typeof id === 'string') : []);
        if (!['summary', 'checklist', 'news', 'change'].includes(x.how) || !Number.isInteger(x.terms)) return { ok: false, code: 'usage', error: 'Nothing changed: say how, and which list you were shown' };
        return this.onBoard(() => this.backend.setPermissions({ how: x.how, terms: x.terms, yes: ids(x.yes), no: ids(x.no), ...(typeof x.emailOk === 'boolean' ? { emailOk: x.emailOk } : {}) }));
      },
      'permissions-later': () => (putOffPermissions(this.home, this.backend.meId), { ok: true }),
      'team-domain': async x => {
        const email = x.none === true ? null : cleanEmail(x.email);
        if (x.none !== true && !email) return { ok: false, error: 'That doesn’t look like an email address.' };
        if (email && isPublicMail(domainOf(email))) return { ok: false, code: 'public-mail', error: `Anyone can have an address at ${domainOf(email)}, so it can’t be the team’s own. Use your work email, or say your team has none.` };
        return this.onBoard(async () => {
          // As it is now: this sets the whole list, so it's only for a team whose owner hasn't said yet.
          const p = await this.backend.permissions?.();
          if (!p) return { ok: false, error: NOT_ASKED };
          if (!p.is_owner) return { ok: false, code: 'forbidden', error: 'Only the team’s owner says which email ending is the team’s.' };
          if (p.needed !== 'domain') return { ok: false, error: 'That’s already set for your team. To change it: telepathy permissions domain <acme.com>, or none' };
          // Their own email first: if it stops halfway, the ending is still asked for.
          if (email) await this.backend.setEmail(this.backend.meId, email);
          await this.backend.setTeamPermissions({ domains: email ? [domainOf(email)] : [] });
        });
      },
      'auto-yes': x => {
        // Only what's on their screen now: never for something they've since said no to.
        if (!this.asksNow().some(a => a.id === x.id)) return { ok: false, error: NO_ASK };
        return answerAsk(this.home, x.id, true) ? { ok: true } : { ok: false, error: NO_ASK };
      },
      'auto-no': x => (answerAsk(this.home, x.id, false) ? { ok: true } : { ok: false, error: NO_ASK }),
      'auto-off': x => (removeRule(this.home, x.id) ? { ok: true } : { ok: false, error: 'That rule is already gone.' }),
      turn: () => (keepTurn(this.home, (c.claude ??= chatProcess(c.pid))), { ok: true }),
      reply: async x => {
        const text = String(x.text ?? '').trim();
        if (!text) return { ok: false, error: 'Type a reply first' };
        const n = inbox.note(x.id);
        if (!n) return { ok: false, error: 'That note isn’t here any more' };
        if (n.verified !== true) return { ok: false, error: 'This note’s proof didn’t check out, so it can’t be answered from here' };
        if (!inbox.take(x.id, 'reply')) return { ok: false, error: 'Another chat already has this note' };
        // A slow board: pressed again while the first is still on its way, it would go twice.
        if (this.sending.has(x.id)) return { ok: false, code: 'sending', error: 'That reply is already being sent' };
        this.sending.add(x.id);
        // A reply on an answer card answers the teammate's question itself.
        // A reply to a task is its result: it ends the task, or is refused if another laptop or chat has it (this chat
        // lets go of the card) or it has ended (the card goes).
        try {
          const opts = { kind: n.kind === 'task' ? 'result' : 'note', replyTo: n.question_id ?? n.id, chat: c.pid, session: c.session, ...(n.trace ? { trace: n.trace } : {}) };
          await (n.kind === 'task' && this.backend.sendTaking ? this.backend.sendTaking(n.from, text, opts) : this.backend.send(n.from, text, opts));
        } catch (e) {
          if (n.kind === 'task' && e?.code === 'taken') inbox.let(x.id);
          if (n.kind === 'task' && e?.code === 'ended') inbox.close(x.id, 'task-ended');
          throw e;
        } finally {
          this.sending.delete(x.id);
        }
        inbox.close(x.id, 'replied'); // it has gone, so the card goes, also one put off or let go of meanwhile
        this.tellSeen(n, 'replied');
        this.countTask(n, 'replied'); // they answered it themselves: not a yes to running it
        return { ok: true, to: name(n) };
      },
      'send-draft': async x => {
        const n = inbox.note(x.id);
        if (n?.kind !== 'draft' || inbox.isDone(x.id)) return { ok: false, error: 'That draft isn’t here any more' };
        if (!inbox.take(x.id, 'send')) return { ok: false, error: 'Another chat already has this draft' };
        try {
          await this.answerer.sendDraft(n.question_id, x.text);
        } catch (e) {
          if (e?.code === 'talk-over') inbox.close(x.id, 'talk-ended');
          throw e;
        }
        inbox.close(x.id, 'sent');
        this.tellSeen(n, 'replied');
        return { ok: true, to: name(n) };
      },
      'drop-draft': async x => {
        const n = inbox.note(x.id);
        if (n?.kind !== 'draft' || inbox.isDone(x.id)) return { ok: false, error: 'That draft isn’t here any more' };
        if (!inbox.take(x.id, 'drop')) return { ok: false, error: 'Another chat already has this draft' };
        this.answerer.dropDraft(n.question_id);
        inbox.done(x.id, 'dropped');
        this.tellSeen(n, 'read');
        return { ok: true, to: name(n) };
      },
    };
  }

  /** A command that changes something on the board, then a look at what applies now, whatever came of it. A refusal in
   * words is the board's own; anything else is said in ours. */
  async onBoard(run) {
    try {
      return (await run()) ?? { ok: true };
    } catch (e) {
      if (e?.code && e.code !== 'error') throw e;
      return { ok: false, error: NO_BOARD };
    } finally {
      await this.lookPermissions();
    }
  }

  /** No more notes and no more chats (they reconnect to the next helper); answers already running go on. */
  quiesce() {
    if (this.quiet) return;
    this.quiet = true;
    this.runner?.quiesce();
    this.talker?.quiesce();
    this.stop?.();
    this.watcher?.close();
    clearInterval(this.tick);
    clearTimeout(this.soon);
    for (const c of [...this.chats]) c.end();
  }

  /** Stops everything, answers and tasks still running included (Answerer.close, Runner.close). Resolves once they've
   * stopped. */
  close() {
    if (this.closed) return this.closing;
    this.closed = true;
    this.loginStop.abort(); // a Claude Code asked for its login doesn't outlive the helper
    this.quiesce();
    this.closing = Promise.all([this.answerer?.close(), this.runner?.close(), this.talker?.close()]);
    return this.closing;
  }
}

/**
 * One chat on its own line, over a pair of streams: what a test (or anything in one process) uses. The add-on itself
 * goes through the laptop's one helper (src/daemon.js), which runs the same LineHub for every chat at once.
 */
export function runLine({
  home = homeDir(),
  session = process.env.TELEPATHY_CHAT || `chat-${process.ppid}`,
  pid = process.ppid,
  input = process.stdin,
  output = process.stdout,
  onExit = () => process.exit(0),
  signals = true,
  backend = openBackend(home),
  answerer,
} = {}) {
  const hub = new LineHub({ home, backend, answerer }).start();
  const rl = readline.createInterface({ input });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    hub.close();
    rl.close();
  };
  const chat = hub.attach({ session, pid, emit: ev => output.write(JSON.stringify(ev) + '\n'), end: () => rl.close() });
  rl.on('line', chat.onLine);
  rl.on('close', () => {
    chat.detach();
    close();
    onExit();
  });
  if (signals)
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'])
      process.once(sig, () => {
        close();
        onExit();
      });
  return { close, inbox: chat.chat.inbox, answerer: hub.answerer, hub };
}
