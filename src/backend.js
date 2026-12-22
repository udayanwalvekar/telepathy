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
//                                laptop off, why 'clock' or 'bad-key' when it stopped for that. Returns stop().
//   send(to, text, { kind, replyTo })   send a message to a person, by id
//   people()                     { people: [{ id, name, group, agent_of }], devices: [{ id, person_id }] }
//   settings()                   the team's { rules, guidelines, goals }, for the answerer's instructions
//   claimAnswer(id)              true for exactly one of this person's laptops: that one answers the question
//
// Nothing in the add-on or its helper knows URLs, routes, the live line's protocol or how messages are stored.
import { Client, homeDir } from './client.js';

export function openBackend(home = homeDir(), c = new Client(home)) {
  return {
    joined: c.joined,
    me: c.identity?.name ?? null,
    connect: (onMessage, { onReady, onClose } = {}) =>
      c.connect(onMessage, {
        onReady,
        onClose: code => onClose?.({ cutOff: code === 4003, ...(typeof code === 'string' ? { why: code } : {}) }),
      }),
    send: (to, text, opts) => c.send(to, text, opts),
    people: () => c.people(),
    // This laptop's own check of a message, against its pins as they are now (after a look at the team).
    verify: m => c.verify(m),
    settings: () => c.settings(),
    claimAnswer: id => c.claimAnswer(id),
    close: () => c.close(),
  };
}
