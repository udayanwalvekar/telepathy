// The team server: passes messages along, enforces the team's rules and keeps the log.
// It never holds a private key. It can read messages (his pick, 22 Dec 2026: the team's own server, like a
// company's own Slack), and every laptop checks each message's own proof, so it can't forge one.
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { joinText, messageText, newId, requestText, sha256, verifyText } from '../crypto.js';
import { getSetting, log, openDb, setSetting } from './db.js';
import { DEFAULT_RULES, ROLES, checkRules, refusal } from './rules.js';

const SKEW_MS = 60_000; // a request older or newer than this is refused
const INVITE_MS = 7 * 24 * 3600_000;
const MAX_BODY = 64 * 1024;
const MAX_TEXT = 20_000;

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createServer({ dbFile = ':memory:', now = () => Date.now() } = {}) {
  const db = openDb(dbFile);
  const rules = () => getSetting(db, 'rules', DEFAULT_RULES);
  const live = new Map(); // device id -> Set of open sockets

  const person = id => db.prepare('select * from people where id = ?').get(id);
  const deviceById = id => db.prepare('select * from devices where id = ?').get(id);

  /** The laptop a request came from: its proof checks out, it's fresh, it's never been seen, and the laptop is active. */
  function authenticate({ method, path, body, headers }) {
    const deviceId = headers['x-tp-device'];
    const time = Number(headers['x-tp-time']);
    const nonce = headers['x-tp-nonce'];
    const sig = headers['x-tp-sig'];
    if (!deviceId || !time || !nonce || !sig) throw new Refused(401, 'This request carries no proof of who sent it');
    const device = deviceById(deviceId);
    if (!device) throw new Refused(401, 'This laptop isn’t on the team');
    if (!verifyText(device.public_key, requestText({ method, path, body, time, nonce }), sig))
      throw new Refused(401, 'The proof on this request doesn’t match the laptop');
    if (Math.abs(now() - time) > SKEW_MS) throw new Refused(401, 'This request is too old, or the laptop’s clock is off');
    if (device.status === 'removed') throw new Refused(403, 'This laptop has been cut off');
    if (device.status !== 'active') throw new Refused(403, 'This laptop is waiting for the owner’s approval');
    db.prepare('delete from nonces where at < ?').run(now() - 2 * SKEW_MS);
    try {
      db.prepare('insert into nonces (nonce, at) values (?, ?)').run(nonce, now());
    } catch {
      throw new Refused(401, 'This request was already sent once');
    }
    return { device, me: person(device.person_id) };
  }

  const isAdmin = me => me.role === 'owner' || me.role === 'admin';
  const publicPerson = p => ({ id: p.id, name: p.name, role: p.role, group: p.grp ?? null });
  const msgView = m => ({
    id: m.id,
    from: m.from_person,
    from_device: m.from_device,
    to: m.to_person,
    kind: m.kind,
    text: m.text,
    reply_to: m.reply_to,
    sent_at: m.sent_at,
    sig: m.sig,
  });

  function push(personId, event) {
    const frame = JSON.stringify(event);
    for (const d of db.prepare("select id from devices where person_id = ? and status = 'active'").all(personId))
      for (const ws of live.get(d.id) ?? []) if (ws.readyState === 1) ws.send(frame);
  }
  function cutOff(deviceId) {
    for (const ws of live.get(deviceId) ?? []) ws.close(4003, 'This laptop has been cut off');
    live.delete(deviceId);
  }

  /** Makes a one-use invite: a new person, or another laptop for someone already on the team. */
  function makeInvite(by, { kind, name, role = 'member', group = null, personId = null }) {
    const code = 'tp_' + newId();
    db.prepare(
      'insert into invites (code_hash, kind, name, role, grp, person_id, created_by, created_at, expires_at) values (?,?,?,?,?,?,?,?,?)',
    ).run(sha256(code), kind, name ?? null, role, group, personId, by, now(), now() + INVITE_MS);
    log(db, by, 'invite.created', { kind, name, role, group, person_id: personId });
    return code;
  }

  /** The first start of an empty server makes the owner's invite and prints it. */
  function ownerInvite() {
    if (db.prepare('select count(*) as n from people').get().n > 0) return null;
    const open = db.prepare("select 1 from invites where kind = 'person' and role = 'owner' and used_at is null").get();
    if (open) return null;
    return makeInvite(null, { kind: 'person', name: null, role: 'owner' });
  }

  const routes = {
    'POST /join': ({ body }) => {
      const { invite, publicKey, name, label, time, proof } = body;
      if (!invite || !publicKey || !proof) throw new Refused(400, 'A join needs an invite, a public key and a proof');
      if (Math.abs(now() - Number(time)) > SKEW_MS) throw new Refused(401, 'This join is too old, or the laptop’s clock is off');
      if (!verifyText(publicKey, joinText({ invite, publicKey, time }), proof))
        throw new Refused(401, 'The proof doesn’t match the key');
      const inv = db.prepare('select * from invites where code_hash = ?').get(sha256(invite));
      if (!inv || inv.used_at || inv.expires_at < now()) throw new Refused(403, 'This invite is used, expired or wrong');
      if (db.prepare('select 1 from devices where public_key = ?').get(publicKey))
        throw new Refused(409, 'This laptop is already on the team');
      let p;
      let status;
      if (inv.kind === 'person') {
        const who = (inv.name ?? name ?? '').trim();
        if (!who) throw new Refused(400, 'Say your name when you join');
        p = { id: newId('p_'), name: who, role: inv.role, grp: inv.grp };
        db.prepare('insert into people (id, name, role, grp, created_at) values (?,?,?,?,?)').run(p.id, p.name, p.role, p.grp, now());
        status = 'active'; // whoever made the invite already approved this person
      } else {
        p = person(inv.person_id);
        if (!p) throw new Refused(403, 'This invite is for someone no longer on the team');
        status = 'pending'; // another laptop for the same person waits for the owner or an admin
      }
      const id = newId('d_');
      db.prepare('insert into devices (id, person_id, public_key, label, status, created_at) values (?,?,?,?,?,?)').run(
        id,
        p.id,
        publicKey,
        String(label ?? '').slice(0, 80),
        status,
        now(),
      );
      db.prepare('update invites set used_at = ? where code_hash = ?').run(now(), sha256(invite));
      log(db, p.id, 'device.joined', { device: id, status, label });
      return { device: { id, status }, person: publicPerson(p) };
    },

    'GET /me': ({ me, device }) => ({ person: publicPerson(me), device: { id: device.id, label: device.label } }),

    // Everyone on the team and each laptop's public key, so every laptop can check every message itself.
    'GET /people': () => ({
      people: db.prepare('select * from people order by name').all().map(publicPerson),
      devices: db
        .prepare("select id, person_id, public_key, status from devices where status != 'pending'")
        .all(),
    }),

    'POST /invites': ({ me, body }) => {
      if (body.kind === 'laptop') return { invite: makeInvite(me.id, { kind: 'laptop', personId: me.id }) };
      if (!isAdmin(me)) throw new Refused(403, 'Only the owner or an admin can invite people');
      const role = body.role ?? 'member';
      if (!ROLES.includes(role) || role === 'owner') throw new Refused(400, `Role must be one of admin, member, guest`);
      if (role === 'admin' && me.role !== 'owner') throw new Refused(403, 'Only the owner can make admins');
      if (!body.name) throw new Refused(400, 'Say who the invite is for');
      return { invite: makeInvite(me.id, { kind: 'person', name: body.name, role, group: body.group ?? null }) };
    },

    'GET /devices': ({ me }) => ({
      devices: db
        .prepare(
          `select d.id, d.label, d.status, d.created_at, p.name as person from devices d join people p on p.id = d.person_id
           where ? or d.person_id = ? order by d.created_at`,
        )
        .all(isAdmin(me) ? 1 : 0, me.id),
    }),

    'POST /devices/approve': ({ me, body }) => {
      if (!isAdmin(me)) throw new Refused(403, 'Only the owner or an admin can approve a laptop');
      const d = deviceById(body.id);
      if (!d || d.status !== 'pending') throw new Refused(404, 'No laptop waiting with that id');
      db.prepare("update devices set status = 'active', approved_by = ? where id = ?").run(me.id, d.id);
      log(db, me.id, 'device.approved', { device: d.id });
      return { ok: true };
    },

    // A lost laptop is cut off at once: its proofs stop working and its live line closes.
    'POST /devices/remove': ({ me, body }) => {
      const d = deviceById(body.id);
      if (!d || d.status === 'removed') throw new Refused(404, 'No such laptop');
      if (d.person_id !== me.id && !isAdmin(me)) throw new Refused(403, 'You can only cut off your own laptops');
      db.prepare("update devices set status = 'removed', removed_at = ? where id = ?").run(now(), d.id);
      cutOff(d.id);
      log(db, me.id, 'device.removed', { device: d.id });
      return { ok: true };
    },

    'GET /rules': () => ({ rules: rules() }),
    'PUT /rules': ({ me, body }) => {
      if (!isAdmin(me)) throw new Refused(403, 'Only the owner or an admin can change the team’s rules');
      const why = checkRules(body.rules);
      if (why) throw new Refused(400, why);
      setSetting(db, 'rules', body.rules);
      log(db, me.id, 'rules.changed', {});
      return { rules: body.rules };
    },

    'POST /messages': ({ me, device, body }) => {
      const m = body;
      const to = person(m.to);
      if (!to) throw new Refused(404, 'Nobody on the team with that id');
      if (m.from_device !== device.id) throw new Refused(400, 'A message must be signed by the laptop sending it');
      if (typeof m.text !== 'string' || !m.text.trim() || m.text.length > MAX_TEXT)
        throw new Refused(400, `A message needs text, up to ${MAX_TEXT} characters`);
      if (!/^m_[0-9a-f]{24}$/.test(m.id ?? '')) throw new Refused(400, 'A message needs an id made by its sender');
      if (Math.abs(now() - Number(m.sent_at)) > SKEW_MS) throw new Refused(400, 'A message must be sent when it’s signed');
      if (!verifyText(device.public_key, messageText(m), m.sig))
        throw new Refused(401, 'The message’s own proof doesn’t match the laptop');
      const why = refusal(rules(), me, to, m.kind);
      if (why) {
        log(db, me.id, 'message.refused', { to: to.id, kind: m.kind, why });
        throw new Refused(403, why);
      }
      const limit = rules().limits?.notes_per_hour;
      if (limit) {
        const n = db.prepare('select count(*) as n from messages where from_person = ? and sent_at > ?').get(me.id, now() - 3600_000).n;
        if (n >= limit) throw new Refused(429, `The team's limit is ${limit} messages an hour from one person`);
      }
      if (m.reply_to && !db.prepare('select 1 from messages where id = ? and (from_person in (?, ?) and to_person in (?, ?))').get(m.reply_to, me.id, to.id, me.id, to.id))
        throw new Refused(400, 'A reply must answer a message between the same two people');
      try {
        db.prepare(
          'insert into messages (id, from_person, from_device, to_person, kind, text, reply_to, sent_at, sig) values (?,?,?,?,?,?,?,?,?)',
        ).run(m.id, me.id, device.id, to.id, m.kind, m.text, m.reply_to ?? null, Number(m.sent_at), m.sig);
      } catch {
        throw new Refused(409, 'A message with this id was already sent');
      }
      log(db, me.id, 'message.sent', { id: m.id, to: to.id, kind: m.kind });
      const stored = db.prepare('select * from messages where id = ?').get(m.id);
      push(to.id, { type: 'message', message: msgView(stored) });
      return { message: msgView(stored) };
    },

    // Messages between me and one other person, newest last.
    'GET /messages': ({ me, query }) => {
      const other = query.get('with');
      const rows = db
        .prepare(
          `select * from messages where (from_person = ? and to_person = ?) or (from_person = ? and to_person = ?)
           order by sent_at desc limit 200`,
        )
        .all(me.id, other, other, me.id);
      return { messages: rows.reverse().map(msgView) };
    },
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const key = `${req.method} ${url.pathname}`;
    let raw = '';
    try {
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) throw new Refused(413, 'Too big');
      }
      const route = routes[key];
      if (!route) throw new Refused(404, 'Nothing here');
      const body = raw ? JSON.parse(raw) : {};
      const ctx = { body, query: url.searchParams };
      if (key !== 'POST /join')
        Object.assign(ctx, authenticate({ method: req.method, path: url.pathname + url.search, body: raw, headers: req.headers }));
      const out = await route(ctx);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    } catch (e) {
      const status = e instanceof Refused ? e.status : e instanceof SyntaxError ? 400 : 500;
      if (status === 500) console.error(e);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: status === 500 ? 'Something went wrong on the server' : e.message }));
    }
  }

  const server = http.createServer(handle);
  const wss = new WebSocketServer({ noServer: true });

  // The live line: one per open chat. Proof travels in the address, since a browser can't set headers on it.
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/live') return socket.destroy();
    let who;
    try {
      const q = url.searchParams;
      who = authenticate({
        method: 'GET',
        path: '/live',
        body: '',
        headers: { 'x-tp-device': q.get('device'), 'x-tp-time': q.get('time'), 'x-tp-nonce': q.get('nonce'), 'x-tp-sig': q.get('sig') },
      });
    } catch (e) {
      socket.end(`HTTP/1.1 ${e.status ?? 401} Refused\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const { device, me } = who;
      if (!live.has(device.id)) live.set(device.id, new Set());
      live.get(device.id).add(ws);
      ws.on('close', () => live.get(device.id)?.delete(ws));
      ws.on('message', data => {
        let ev;
        try {
          ev = JSON.parse(String(data));
        } catch {
          return;
        }
        // A laptop says it has a message: it stops being sent again.
        if (ev.type === 'ack' && ev.id)
          db.prepare('update messages set delivered_at = coalesce(delivered_at, ?) where id = ? and to_person = ?').run(now(), ev.id, me.id);
      });
      // Everything that waited while this person's laptops were off.
      for (const m of db.prepare('select * from messages where to_person = ? and delivered_at is null order by sent_at').all(me.id))
        ws.send(JSON.stringify({ type: 'message', message: msgView(m) }));
      ws.send(JSON.stringify({ type: 'ready' }));
    });
  });

  return {
    server,
    db,
    ownerInvite,
    listen: (port, host = '127.0.0.1') => new Promise(r => server.listen(port, host, () => r(server.address().port))),
    close: () =>
      new Promise(r => {
        for (const set of live.values()) for (const ws of set) ws.terminate();
        wss.close();
        server.close(() => r());
        server.closeAllConnections?.();
      }),
  };
}

