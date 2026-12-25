// The one door between the Claude Code add-on's helper (src/line.js) and the team's message board. Today the board
// is Telepathy's own server (src/client.js). Another board, a Convex project say, only has to give the same things:
//
//   joined                       whether this laptop is set up for a team
//   me                           this person's name, or null
//   connect(onMessage, { onReady, onClose })
//                                keep a live line open; call onMessage({ id, from, kind, text, reply_to, sent_at,
//                                verified, new_device? }) once per message, `verified` being this laptop's own check
//                                of the sender's proof and person, `new_device` a laptop of theirs not trusted yet.
//                                onMessage keeps the message before it resolves; only then is it acknowledged.
//                                onClose({ cutOff, why }) when the line stops, cutOff once the team has cut this
//                                laptop off, why 'clock' (it tries again every minute) or 'bad-key'. Returns stop().
//                                onReceipt({ id, to, kind, how, at }) when someone first dealt with a message this
//                                person sent (how: read, replied, claude).
//                                onPermissions(p) with what this person lets the team do, each time it changes;
//                                never on a board that doesn't ask people.
//   send(to, text, { kind, replyTo, chat, trace })   send a message to a person, by id (chat: the chat it came from;
//                                trace: the one it belongs to)
//   seen(id, how)                this person dealt with a message in Claude (read, replied, claude): its sender hears
//                                onTask({ id, from, to, here, state, at, how, why, result }) when a task of theirs changed
//   takeTask(id, how, chat), releaseTask(id, chat)   one chat takes a task, or gives it back (src/tasks.js)
//   speakUpLook(since)           what the laptop needs to see who a change touches (src/speak-up.js); throws
//                                'no-speak-up' on a board without it
//   keepsLogins()                whether the board keeps that
//   sayLogin(how)                how this laptop's agent signs in to Claude, in one word, for the team's owner; false on a
//                                board that doesn't keep it
//   people()                     { people: [{ id, name, group, agent_of }], devices: [{ id, person_id }] }
//   settings()                   the team's { rules, guidelines, goals }, for the answerer's instructions
//   codeRed                      the team's Code Red switch: read() asks the board afresh, off() stops it,
//                                heard(version) waits a moment for the laptops to say they heard. connect's
//                                onCodeRed(state) hears it live. Each resolves with what the board said, or throws
//                                with a code ('no-answer' when it can't tell).
//   runs                         a task this laptop runs by itself (src/runner.js): start(task, run), renew(run),
//                                ended(run, { gone, why }), giveBack(run). Each is the board's own yes or no.
//   claimAnswer(id, { draft })   true for exactly one of this person's laptops: that one answers the question. `draft`:
//                                it will wait for the person's Send. Throws `not-agreed` when they don't let their agent
//                                answer by itself and it isn't one
//   permissions()                what this person lets the team do (convex/consent.ts `mine`), once: null on a board that
//                                doesn't ask people
//   setPermissions({ how, terms, yes, no, emailOk })   keeps what they said
//   setTeamPermissions({ domains }), setEmail(id, email)   the owner's: the team's email endings, someone's email
//   talk(id), stopTalk(id)       a talk this person is in: { talk: { state, turns, max, … }, messages }, and stopping it. send's
//                                `talk` says a message is part of one (src/talks.js)
//   verifyPast(m)                this laptop's own check of a message read back, from or to this person
//   connected()                  whether the connection to the board is up right now
//   recordTrace(mid, record)     what this laptop did about a message: steps and times, never words (src/trace.js)
//   traceDay(from, to)           what the team's laptops did between two times, added up, for the owner
//   takeTraceDay(day)            { mine }: whether this laptop is the one to show the owner that day's card (asked again, the same)
//                                connect's onTraces(on) hears whether the team keeps traces, now and at every change
//                                (null: the board couldn't say)
//
// Nothing in the add-on or its helper knows URLs, routes, the live line's protocol or how messages are stored.
import { anyApi as api } from 'convex/server';
import { Client, homeDir, sentFrom } from './client.js';
import { followCodeRed, heardBy, readCodeRed, switchOffCodeRed } from './code-red.js';
import { look } from './speak-up.js';
import { releaseTask, sendTaking, takeOrTakeOver } from './tasks.js';

// A chat waiting on the helper falls back to the command after about 6 s, so the helper gives up a little sooner.
const CHAT_MS = 2500;

export function openBackend(home = homeDir(), c = new Client(home)) {
  return {
    joined: c.joined,
    me: c.identity?.name ?? null,
    pid: c.identity?.pid ?? null,
    connect: (onMessage, { onReady, onClose, onReceipt, onTask, onCodeRed, onTraces, onStopped, onPermissions, clockRetry = 60_000 } = {}) =>
      c.connect(onMessage, {
        clockRetry,
        onReady,
        onReceipt,
        onTask,
        onPermissions,
        also: () => {
          const stops = [onCodeRed && followCodeRed(c, onCodeRed), onTraces && c.followTraces(onTraces), onStopped && c.followTalks(onStopped)].filter(Boolean);
          return () => stops.forEach(stop => stop());
        },
        onClose: code => onClose?.({ cutOff: code === 4003, ...(typeof code === 'string' ? { why: code } : {}) }),
      }),
    send: (to, text, opts) => c.send(to, text, opts),
    seen: (id, how) => c.markSeen(id, how),
    // Tasks: this person's id, and one chat taking a task or giving it back (src/tasks.js).
    meId: c.identity?.pid ?? null,
    takeTask: (id, how, chat) => takeOrTakeOver(c, id, how, chat),
    sendTaking: (to, text, opts) => sendTaking(c, to, text, opts),
    releaseTask: (id, chat) => releaseTask(c, id, chat),
    // Which chat of this laptop's sent a message (its Claude Code process), if one did.
    sentFrom: id => sentFrom(c.dir, id)?.chat ?? null,
    runs: {
      start: (id, rid) => c.call('mutation', api.runs.start, { id, rid, at: Date.now() }),
      renew: rid => c.call('mutation', api.runs.renew, { rid }),
      ended: (rid, { gone, why }) => c.call('mutation', api.runs.ended, { rid, gone, why }),
      giveBack: rid => c.call('mutation', api.runs.giveBack, { rid }),
    },
    keepsLogins: () => c.keepsLogins(),
    sayLogin: how => c.sayLogin(how),
    speakUpLook: since => look(c, since),
    people: () => c.people(),
    // This laptop's own check of a message, against its pins as they are now (after a look at the team).
    verify: m => c.verify(m),
    verifyPast: m => c.verify(m, { incoming: m.from !== c.identity?.pid }),
    did: c.identity?.did ?? null,
    talk: id => c.talk(id),
    stopTalk: id => c.stopTalk(id),
    codeRed: { read: () => readCodeRed(c, CHAT_MS), off: () => switchOffCodeRed(c, CHAT_MS), heard: version => heardBy(c, version, undefined, CHAT_MS) },
    settings: () => c.settings(),
    claimAnswer: (id, opts) => c.claimAnswer(id, opts),
    permissions: () => c.permissions(),
    setPermissions: x => c.setPermissions(x),
    setTeamPermissions: x => c.setTeamPermissions(x),
    setEmail: (id, email) => c.setEmail(id, email),
    connected: () => c.connected(),
    recordTrace: (mid, record) => c.recordTrace(mid, record),
    traceDay: (from, to) => c.traceDay(from, to),
    takeTraceDay: day => c.takeTraceDay(day),
    close: () => c.close(),
  };
}
