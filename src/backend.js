// The one door between the Claude Code add-on's helper (src/line.js) and the team's message board. Today the board
// is Telepathy's own server (src/client.js). Another board, a Convex project say, only has to give the same things:
//
//   joined                       whether this laptop is set up for a team
//   me                           this person's name, or null
//   connect(onMessage, { onReady, onClose })
//                                keep a live line open; call onMessage({ id, from, kind, text, reply_to, sent_at,
//                                verified }) once per message, `verified` being this laptop's own check of the
//                                sender's proof; onClose({ cutOff }) when the line drops, cutOff once the team has
//                                cut this laptop off. Returns a function that closes the line.
//   send(to, text, { kind, replyTo })   send a message to a person, by id
//   people()                     { people: [{ id, name, group }], devices: [{ id, person_id }] }
//   settings()                   the team's { rules, guidelines, goals }, for the answerer's instructions
//
// Nothing in the add-on or its helper knows URLs, routes, the live line's protocol or how messages are stored.
import { Client, homeDir } from './client.js';

export function openBackend(home = homeDir(), c = new Client(home)) {
  return {
    joined: c.joined,
    me: c.identity?.name ?? null,
    connect: (onMessage, { onReady, onClose } = {}) =>
      c.connect(onMessage, { onReady, onClose: code => onClose?.({ cutOff: code === 4003 }) }),
    send: (to, text, opts) => c.send(to, text, opts),
    people: () => c.people(),
    settings: () => c.settings(),
    close: () => c.close(),
  };
}
