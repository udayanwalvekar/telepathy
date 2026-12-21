// Telepathy's board in a browser: sign in with a one-time link and a pairing code, then read your conversations
// live. Read only: nothing here sends a message. Its only write marks what you've seen.
import { ConvexClient } from 'convex/browser';
import { BoardError, BoardSession, browserLabel, newBrowserKey, tokenFrom } from './session.js';

const cloud = document.querySelector('meta[name="tp-cloud"]')?.content || '';
const root = document.getElementById('app');
let convex = null;

// ---------- Small helpers ----------

/** h('div.a.b', { text, on: { click }, vars: { '--h': 3 }, ...attributes }, ...children) */
function h(tag, props, ...kids) {
  const [t, ...cls] = tag.split('.');
  const el = document.createElement(t || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'text') el.textContent = v;
    else if (k === 'vars') for (const [n, x] of Object.entries(v)) el.style.setProperty(n, String(x));
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

/** Replaces an element's children, skipping the null and false a condition leaves behind. */
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter(k => k != null && k !== false));

const clock = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const startOfDay = t => new Date(new Date(t).toDateString()).getTime();
const daysAgo = t => Math.round((startOfDay(Date.now()) - startOfDay(t)) / 86_400_000);
function dayLabel(t) {
  const d = daysAgo(t);
  if (d === 0) return 'Today';
  if (d === 1) return 'Yesterday';
  if (d < 7) return new Date(t).toLocaleDateString('en-GB', { weekday: 'long' });
  const sameYear = new Date(t).getFullYear() === new Date().getFullYear();
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...(sameYear ? {} : { year: 'numeric' }) });
}
function shortWhen(t) {
  const d = daysAgo(t);
  if (d === 0) return clock(t);
  if (d === 1) return 'Yesterday';
  if (d < 7) return new Date(t).toLocaleDateString('en-GB', { weekday: 'short' });
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
const firstLine = s => (String(s).split('\n').find(l => l.trim()) || '').trim();
const initials = name => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map(w => [...w][0]).join('').toUpperCase() || '?';
const hue = s => {
  let x = 7;
  for (const c of String(s)) x = (x * 31 + c.codePointAt(0)) % 360;
  return x;
};

// ---------- This browser's key, kept in IndexedDB ----------

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('telepathy', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('keys', mode);
      const req = fn(tx.objectStore('keys'));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    };
  });
}
const loadKey = () => idb('readonly', s => s.get(cloud));
const saveKey = k => idb('readwrite', s => s.put(k, cloud));
const dropKey = () => idb('readwrite', s => s.delete(cloud)).catch(() => {});

// ---------- Sign-in screens ----------

const brand = () => h('div.brand', {}, h('span.mark', { 'aria-hidden': 'true' }), 'Telepathy');
function gate(...content) {
  document.title = 'Telepathy';
  fill(root, h('div.gate', {}, h('header.top', {}, brand()), h('main', {}, h('div.box', {}, ...content))));
}

const ENDED = {
  none: [
    'Open your board from your laptop',
    'Ask your Claude to “open my board”. It gives you a link that works once, for five minutes. This browser then shows a code, and you approve it from your laptop.',
  ],
  link: ['This link no longer works', 'Each link opens your board once, within five minutes. Ask your Claude to open your board again for a new one.'],
  timeout: ['This code ran out before it was approved', 'Ask your Claude to open your board again. You’ll get a new link and a new code.'],
  'cut-off': ['This browser has been cut off', 'It can no longer read your board. To read it here again, ask your Claude to open your board.'],
  'signed-out': ['Signed out', 'This browser can no longer read your board. To open it here again, ask your Claude to open your board.'],
  network: ['Can’t reach your board', 'Check your connection, then try again.'],
};
function ended(kind) {
  const [title, text] = ENDED[kind] || ENDED.none;
  gate(
    h('h1', { text: title }),
    h('p', { text }),
    kind === 'network' ? h('button.btn', { type: 'button', on: { click: () => location.reload() } }, 'Try again') : null,
  );
}

function welcome(token) {
  const err = h('p.err', { role: 'alert' });
  const btn = h('button.btn', { type: 'button', on: { click: go } }, 'Continue');
  gate(
    h('h1', { text: 'Open your board in this browser' }),
    h('p', { text: 'Press Continue and this browser shows a six-digit code. Approve that code from your laptop, and your board opens here.' }),
    btn,
    err,
    h('p.small', { text: 'Only continue if you asked your Claude to open your board.' }),
  );
  async function go() {
    btn.disabled = true;
    btn.textContent = 'Making this browser’s key…';
    err.textContent = '';
    try {
      const key = await newBrowserKey();
      const s = new BoardSession(convex, key, { onEnd });
      const out = await s.redeem(token, browserLabel(navigator.userAgent));
      sessionStorage.removeItem('tp-token');
      await saveKey({ ...key, did: out.did });
      pairing(s, out);
    } catch (e) {
      if (e.code === 'bad-link') {
        sessionStorage.removeItem('tp-token');
        return ended('link');
      }
      btn.disabled = false;
      btn.textContent = 'Continue';
      err.textContent =
        e.code === 'stale'
          ? 'This computer’s clock is off by more than a minute. Set the time right, then press Continue.'
          : 'Couldn’t reach your board. Check your connection, then press Continue again.';
    }
  }
}

async function pairing(s, info) {
  const code = info.pairCode;
  const d = code.replace('-', '').split('');
  gate(
    h('h1', { text: 'Approve this browser from your laptop' }),
    h('p', {}, 'Ask your Claude to approve this code, or run ', h('span.cmd.mono', { text: `telepathy approve ${code}` }), ' on your laptop.'),
    h(
      'div.code',
      { role: 'img', 'aria-label': `Pairing code ${d.join(' ')}` },
      d.slice(0, 3).map(x => h('span.mono', { text: x })),
      h('span.gap'),
      d.slice(3).map(x => h('span.mono', { text: x })),
    ),
    h('p', { text: 'Approve only a code you can see here, on your own screen.' }),
    h('div.waiting', { role: 'status' }, h('span.dot'), h('span', { text: `Waiting for your approval. The code works until ${clock(info.until)}.` })),
  );
  let done = false;
  let stop = null;
  const timer = setInterval(() => Date.now() > info.until && finish('timeout'), 5000);
  async function finish(how) {
    if (done) return;
    done = true;
    clearInterval(timer);
    stop?.();
    if (how === 'active') {
      try {
        await s.signIn();
        return startBoard(s);
      } catch (e) {
        if (!['cut-off', 'pending', 'no-device'].includes(e.code)) return ended('network');
        how = 'cut-off';
      }
    }
    await dropKey();
    ended(how === 'timeout' || how === 'not-approved' ? 'timeout' : how === 'cut-off' ? 'cut-off' : 'none');
  }
  stop = await s.watchApproval(res => (res.status === 'pending' ? null : finish(res.status)));
}

/** The first answer to "am I approved?" for a key this browser already has. */
function firstApproval(s) {
  return new Promise(resolve => {
    let stop = null;
    const t = setTimeout(() => {
      stop?.();
      resolve({ status: 'network' });
    }, 12_000);
    s.watchApproval(r => {
      clearTimeout(t);
      stop?.();
      resolve(r);
    }).then(u => (stop = u));
  });
}

// ---------- The board ----------

const S = {
  s: null,
  me: null,
  people: new Map(),
  team: null,
  tab: 'all', // all | unseen | team
  lists: { mine: newList(), team: newList() },
  waiting: { items: [], more: false, loaded: false },
  open: null,
  view: 'list',
  offline: 0, // since when the board can't be reached
  signingOut: false,
  defaultOpened: false,
  phone: matchMedia('(max-width: 760px)'),
};
function newList() {
  return { rows: new Map(), more: false, loading: true, failed: false, started: false, watch: null, loadingMore: false };
}
const F = {}; // the page's fixed parts

const person = id => S.people.get(id) || { id, name: 'Someone', left: true };
const nameOf = id => (id === S.me?.id ? 'You' : person(id).name);
const firstName = id => (id === S.me?.id ? 'You' : person(id).name.split(/\s+/)[0]);
const possessive = id => (id === S.me?.id ? 'your' : `${firstName(id)}’s`);
const ROLE = { owner: 'Owner', admin: 'Admin', member: 'Member', guest: 'Guest' };
function about(p) {
  if (p.left) return 'No longer on the team';
  if (p.agent_of) return p.agent_of === S.me?.id ? 'Your agent' : `${person(p.agent_of).name}’s agent`;
  return [ROLE[p.role], p.group].filter(Boolean).join(' · ');
}
function face(id, small, one) {
  const p = person(id);
  const text = one ? initials(p.short ?? p.name).slice(0, 1) : initials(p.short ?? p.name);
  return h(`span.av${p.agent_of ? '.agent' : ''}${small ? '.sm' : ''}`, { vars: { '--h': hue(id) }, 'aria-hidden': 'true', text });
}
const inThread = key => key.split('|').includes(S.me.id);
/** The two people in a conversation, in name order, for the owner's view of everyone's. */
const pairOf = key => key.split('|').sort((x, y) => person(x).name.localeCompare(person(y).name));
const pairTitle = key => pairOf(key).map(id => person(id).name).join(' and ');
const pairFaces = key => h('span.pair', { 'aria-hidden': 'true' }, pairOf(key).map(id => face(id, false, true)));
const otherIn = key => {
  const [a, b] = key.split('|');
  return a === S.me.id ? b : a;
};
const rowFor = key => S.lists.mine.rows.get(key) || S.lists.team.rows.get(key);

function onEnd(why) {
  S.s?.close();
  dropKey();
  ended(S.signingOut ? 'signed-out' : why === 'network' ? 'network' : 'cut-off');
}

function startBoard(s) {
  S.s = s;
  sessionStorage.removeItem('tp-token');
  buildFrame();
  s.watch(
    'board:start',
    {},
    res => {
      if (res.status !== 'ok') return;
      S.me = res.me;
      // An agent is always named with its person ("Alfred (Udayan’s agent)"), so it can't pass for someone.
      const named = new Map(res.people.map(p => [p.id, p.name]));
      S.people = new Map(
        res.people.map(p => [p.id, p.agent_of ? { ...p, short: p.name, name: `${p.name} (${named.get(p.agent_of) ?? 'someone'}’s agent)` } : p]),
      );
      S.team = res.team;
      if (!S.lists.mine.started) {
        loadList('mine');
        s.watch('board:waiting', {}, w => {
          if (w.status !== 'ok') return;
          S.waiting = { items: w.items, more: w.more, loaded: true };
          openDefault();
          render();
        });
      }
      render();
    },
    () => {},
  );
  let offlineTimer = null;
  convex.subscribeToConnectionState(cs => {
    const down = cs.hasEverConnected && !cs.isWebSocketConnected;
    clearTimeout(offlineTimer);
    if (!down) {
      if (S.offline) {
        S.offline = 0;
        render();
      }
      return;
    }
    const since = Date.now();
    offlineTimer = setTimeout(() => {
      S.offline = since;
      render();
    }, 2500);
  });
}

// Lists: a page read once, then a live view of what changed since.
async function loadList(scope, more = false) {
  const L = S.lists[scope];
  L.started = true;
  if (more) L.loadingMore = true;
  else {
    L.loading = true;
    L.failed = false;
  }
  render();
  try {
    const rows = [...L.rows.values()];
    const before = more && rows.length ? Math.min(...rows.map(r => r.last_at)) : undefined;
    const out = await S.s.read('board:threads', { scope, ...(before !== undefined ? { before } : {}) });
    if (out.status !== 'ok') throw new BoardError(out.status);
    for (const t of out.threads) put(L, t);
    L.more = out.more;
    if (!more) {
      const newest = Math.max(0, ...out.threads.map(t => t.last_at));
      // A few seconds' overlap: two notes sent at once can be stamped slightly out of order.
      const since = Math.max(0, newest - 5000);
      L.watch?.close();
      L.watch = S.s.watch('board:changes', { scope, since }, res => onChanges(scope, res), () => {});
    }
  } catch {
    if (!more) L.failed = true;
  } finally {
    L.loading = false;
    L.loadingMore = false;
    if (scope === 'mine') openDefault();
    render();
  }
}
function put(L, t) {
  const old = L.rows.get(t.key);
  if (!old || t.last_seq >= old.last_seq) L.rows.set(t.key, t);
}
function onChanges(scope, res) {
  if (res.status !== 'ok') return;
  const L = S.lists[scope];
  const other = S.lists[scope === 'mine' ? 'team' : 'mine'];
  for (const t of res.threads) {
    put(L, t);
    // The owner's own conversations sit in both lists.
    if (other.rows.has(t.key)) put(other, t);
  }
  // Keep the live view small: once it holds many, start it again from the newest.
  if (res.full) {
    const newest = Math.max(...res.threads.map(t => t.last_at));
    L.watch.set({ scope, since: newest - 5000 });
  }
  if (S.open) seenSoon();
  render();
}

function openDefault() {
  if (S.defaultOpened || S.open || S.phone.matches) return;
  if (!S.waiting.loaded || S.lists.mine.loading) return;
  S.defaultOpened = true;
  const w = S.waiting.items[0];
  if (w?.thread) return openThread(w.thread, { scrollTo: w.id });
  const newest = [...S.lists.mine.rows.values()].sort((x, y) => y.last_at - x.last_at)[0];
  if (newest) openThread(newest.key);
}

// A conversation: one page read once, then a live tail from the last message on screen.
function openThread(key, opts = {}) {
  if (S.open?.key === key) {
    setView('thread');
    if (opts.scrollTo) jumpTo(opts.scrollTo);
    return;
  }
  S.open?.tail?.close();
  S.open = { key, msgs: new Map(), more: false, loading: true, failed: false, tail: null, expanded: new Set(), parents: new Map(), atBottom: true, stick: true, newBelow: 0 };
  setView('thread');
  render();
  loadOpen(S.open, opts);
}
async function loadOpen(o, opts) {
  try {
    const out = await S.s.read('board:history', { thread: o.key });
    if (S.open !== o) return;
    if (out.status === 'forbidden') o.forbidden = true;
    else if (out.status !== 'ok') throw new BoardError(out.status);
    else {
      add(o, out.messages);
      o.more = out.more;
      o.tail = S.s.watch('board:tail', { thread: o.key, from: tailFrom(o) }, res => onTail(o, res), () => {});
    }
  } catch {
    o.failed = true;
  } finally {
    o.loading = false;
    if (S.open === o) {
      render();
      if (opts.scrollTo) jumpTo(opts.scrollTo);
      seenSoon();
    }
  }
}
function add(o, list) {
  let appended = false;
  const last = Math.max(0, ...o.msgs.keys());
  for (const m of list) {
    if (m.seq > last) appended = true;
    o.msgs.set(m.seq, m);
    // A reply closes the question or task it answers, even when that one is older than the live view.
    if (m.reply_to) {
      const p = [...o.msgs.values()].find(x => x.id === m.reply_to);
      if (p && p.open && p.to === m.from) Object.assign(p, { open: false, answered_at: m.sent_at, answered_by: m.id });
    }
  }
  return appended;
}
/** Where the live tail starts: just after the last message here, or at the oldest of the last few that hasn't
 * reached its laptop yet, so its state changes live too. */
function tailFrom(o) {
  const seqs = [...o.msgs.keys()].sort((a, b) => a - b);
  const last = seqs.at(-1) ?? 0;
  const waiting = seqs.slice(-20).filter(q => !o.msgs.get(q).delivered_at);
  return Math.min(last + 1, ...waiting);
}
function onTail(o, res) {
  if (S.open !== o || res.status !== 'ok') return;
  const wasAtBottom = o.atBottom;
  const appended = add(o, res.messages);
  if (appended && !wasAtBottom) o.newBelow += 1;
  const from = tailFrom(o);
  if (res.cut || from - o.tail.args.from > 20) o.tail.set({ thread: o.key, from });
  render();
  seenSoon();
}
async function loadOlder() {
  const o = S.open;
  if (!o || !o.more || o.loadingOlder) return;
  o.loadingOlder = true;
  o.olderFailed = false;
  renderConvo();
  try {
    const before = Math.min(...o.msgs.keys());
    const out = await S.s.read('board:history', { thread: o.key, before });
    if (S.open !== o) return;
    if (out.status !== 'ok') throw new BoardError(out.status);
    add(o, out.messages);
    o.more = out.more;
    o.prepend = true;
  } catch {
    o.olderFailed = true;
  } finally {
    o.loadingOlder = false;
    if (S.open === o) renderConvo();
  }
}
async function jumpTo(id) {
  const o = S.open;
  for (let i = 0; i < 30 && o && ![...o.msgs.values()].some(m => m.id === id) && o.more; i++) await loadOlder();
  const el = F.msgs?.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!el) return;
  o.stick = false;
  el.scrollIntoView({ block: 'center' });
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

// Seen: when your conversation is on screen, the notes to you in it count as seen. The only write the board makes.
let seenTimer = null;
function seenSoon() {
  clearTimeout(seenTimer);
  seenTimer = setTimeout(markSeen, 600);
}
async function markSeen() {
  const o = S.open;
  if (!o || document.visibilityState !== 'visible' || !inThread(o.key)) return;
  if (S.phone.matches && S.view !== 'thread') return;
  const t = rowFor(o.key);
  const upTo = Math.max(0, ...[...o.msgs.values()].filter(m => m.to === S.me.id).map(m => m.nth));
  if (!t || t.unseen <= 0 || upTo <= t.received - t.unseen) return;
  try {
    const r = await S.s.write('board:markSeen', { thread: o.key, upTo });
    for (const L of Object.values(S.lists)) {
      const row = L.rows.get(o.key);
      if (row) row.unseen = Math.max(0, row.received - r.seen);
    }
    render();
  } catch {
    // Seen marks are a nicety: a failed one is tried again the next time the conversation changes.
  }
}
document.addEventListener('visibilitychange', () => S.open && seenSoon());

// Phone: the list and the conversation take turns, and the browser's Back goes back to the list.
function setView(view) {
  if (S.view === view) return;
  if (view === 'thread' && S.phone.matches) history.pushState({ tp: 'thread' }, '');
  S.view = view;
  if (F.app) F.app.dataset.view = view;
}
function back() {
  if (history.state?.tp === 'thread') history.back();
  else showList();
}
function showList() {
  S.view = 'list';
  if (F.app) F.app.dataset.view = 'list';
  // On a phone the conversation is off screen now: stop listening to it.
  if (S.phone.matches && S.open) {
    S.open.tail?.close();
    S.open = null;
  }
  render();
}
addEventListener('popstate', () => S.view === 'thread' && showList());

// "Signed out" only once the board confirmed it: until then this browser can still read (and so could another tab of
// it), so a failed sign-out says so and keeps everything as it was.
async function signOut() {
  S.signingOut = true;
  S.signOutFailed = false;
  if (!(await S.s.signOut())) {
    S.signingOut = false;
    S.signOutFailed = true;
    renderStrip();
    return;
  }
  onEnd('signed-out');
}

// ---------- Drawing ----------

function buildFrame() {
  F.top = h('header.top');
  F.strip = h('div.strip', { hidden: true, role: 'status' });
  F.tabs = h('div.tabs', { role: 'tablist', 'aria-label': 'Conversations' });
  F.rows = h('div.rows');
  F.chead = h('div.chead');
  F.msgs = h('div.msgs', { tabindex: '-1' });
  F.jump = h('button.btn.jump', { type: 'button', hidden: true, on: { click: () => (F.msgs.scrollTop = F.msgs.scrollHeight) } });
  F.foot = h('div.foot', { text: 'Read only. Answer from Claude on your laptop.' });
  F.app = h(
    'div.app',
    { 'data-view': S.view },
    F.top,
    F.strip,
    h('div.panes', {}, h('section.list', { 'aria-label': 'Conversations' }, F.tabs, F.rows), h('section.convo', { 'aria-label': 'Conversation' }, F.chead, F.msgs, F.jump, F.foot)),
  );
  F.msgs.addEventListener('scroll', () => {
    const o = S.open;
    if (!o) return;
    o.atBottom = F.msgs.scrollHeight - F.msgs.scrollTop - F.msgs.clientHeight < 40;
    if (o.atBottom) o.newBelow = 0;
    F.jump.hidden = !o.newBelow;
    if (F.msgs.scrollTop < 120 && o.more && !o.loadingOlder && !o.loading) loadOlder();
  });
  fill(root, F.app);
  render();
}

let queued = false;
function render() {
  if (queued || !F.app) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    renderTop();
    renderStrip();
    renderList();
    renderConvo();
  });
}

function renderTop() {
  const me = S.me;
  fill(F.top, 
    brand(),
    S.team ? h('span.team', { text: S.team }) : null,
    h('span.spacer'),
    me ? h('span.who-me', {}, face(me.id, true), h('span.myname', { text: me.name })) : null,
    h('button.textbtn', { type: 'button', on: { click: signOut } }, 'Sign out'),
  );
}

function renderStrip() {
  const st = F.strip;
  st.classList.toggle('warn', !!S.offline || !!S.signOutFailed);
  if (S.signOutFailed) {
    st.hidden = false;
    return fill(st,
      h('span.lead', { text: 'Not signed out' }),
      h('span.first', { text: 'The board didn’t confirm it, so this browser can still read it. Try again, or cut it off from your laptop.' }),
    );
  }
  if (S.offline) {
    st.hidden = false;
    return fill(st,
      h('span.lead', { text: `Can’t reach your board since ${clock(S.offline)}` }),
      h('span.first', { text: 'It reconnects by itself. Notes sent since then show once it’s back.' }),
    );
  }
  const items = S.waiting.items;
  if (!items.length) {
    st.hidden = true;
    return fill(st);
  }
  st.hidden = false;
  const shown = items.slice(0, 4);
  const extra = items.length - shown.length + (S.waiting.more ? 1 : 0);
  fill(st,
    h('span.lead', { text: 'Waiting for you' }),
    h(
      'span.chips',
      {},
      shown.map(w =>
        h(
          'button.chip',
          { type: 'button', 'aria-current': S.open?.key === w.thread ? 'true' : null, on: { click: () => w.thread && openThread(w.thread, { scrollTo: w.id }) } },
          face(w.from, true),
          `${firstName(w.from)}’s ${w.kind === 'task' ? 'task' : 'question'}`,
        ),
      ),
      extra > 0 ? h('span.more-n', { text: `and ${extra}${S.waiting.more ? '+' : ''} more` }) : null,
    ),
  );
}

function renderList() {
  const isOwner = S.me?.role === 'owner';
  if (S.tab === 'team' && !isOwner) S.tab = 'all';
  const mine = S.lists.mine;
  const unseen = [...mine.rows.values()].filter(t => t.unseen > 0).length;
  const tab = (id, label, n) =>
    h(
      'button.tab',
      {
        type: 'button',
        role: 'tab',
        'aria-selected': String(S.tab === id),
        on: {
          click: () => {
            S.tab = id;
            if (id === 'team' && !S.lists.team.started) loadList('team');
            render();
          },
        },
      },
      label,
      n ? h('span.n', { text: n }) : null,
    );
  fill(F.tabs, S.me ? [tab('all', 'All'), tab('unseen', 'Not seen', unseen), isOwner ? tab('team', 'Whole team') : null] : null);

  const L = S.tab === 'team' ? S.lists.team : mine;
  F.rows.classList.toggle('everyone', S.tab === 'team');
  if (!S.me || L.loading) return fill(F.rows, ...Array.from({ length: 7 }, skRow));
  if (L.failed)
    return fill(F.rows, 
      empty('Couldn’t load your conversations', 'Your connection may have dropped.', h('button.btn', { type: 'button', on: { click: () => loadList(S.tab === 'team' ? 'team' : 'mine') } }, 'Try again')),
    );
  let rows = [...L.rows.values()].sort((x, y) => y.last_at - x.last_at);
  if (S.tab === 'unseen') rows = rows.filter(t => t.unseen > 0);
  if (!rows.length) {
    const [t, d] =
      S.tab === 'unseen'
        ? ['Nothing new', 'You’ve seen every note sent to you. Older conversations are under All.']
        : S.tab === 'team'
          ? ['Nobody has sent a note yet', 'Every conversation on your team shows here once it starts.']
          : ['No conversations yet', 'Ask your Claude to send a teammate a note. It shows here the moment it’s sent, and so do theirs to you.'];
    return fill(F.rows, empty(t, d));
  }
  fill(F.rows, 
    ...rows.map(row),
    ...(L.more && S.tab !== 'unseen' ? [h('button.btn.secondary.older', { type: 'button', disabled: L.loadingMore || null, on: { click: () => loadList(S.tab === 'team' ? 'team' : 'mine', true) } }, L.loadingMore ? 'Loading…' : 'Show older conversations')] : []),
  );
}
function row(t) {
  const mineRow = inThread(t.key);
  const other = otherIn(t.key);
  const title = mineRow ? (other === S.me.id ? 'Notes to yourself' : person(other).name) : pairTitle(t.key);
  const pic = mineRow ? face(other) : pairFaces(t.key);
  // New comes first (it's what Not seen counts); once seen, a question still waiting on you says so.
  const mark = t.unseen > 0 ? h('span.pill', { text: `${t.unseen} new` }) : t.waiting > 0 ? h('span.pill.soft', { text: 'Waiting for you' }) : null;
  const pv = mineRow ? (t.last_from === S.me.id ? `You: ${t.preview}` : t.preview) : `${firstName(t.last_from)}: ${t.preview}`;
  return h(
    'button.row' + (t.unseen > 0 ? '.unseen' : ''),
    { type: 'button', 'aria-current': S.open?.key === t.key ? 'true' : null, on: { click: () => openThread(t.key) } },
    pic,
    h(
      'span',
      { class: 'body' },
      h('span.l1', {}, h('span.name', { text: title }), h('span.time', { text: shortWhen(t.last_at) })),
      h('span.l2', {}, h('span.pv', { text: pv }), mark),
    ),
  );
}
const skRow = () => h('div.sk-row', { 'aria-hidden': 'true' }, h('span.sk.av'), h('span', {}, h('span.sk.sk-line', { vars: { width: '45%' } }), h('span.sk.sk-line', { vars: { width: '80%' } })));
const skBubbles = () =>
  [0, 1, 2, 3].map(i => h('div.sk.sk-bubble', { 'aria-hidden': 'true', vars: { width: ['46%', '62%', '38%', '55%'][i], 'align-self': i % 2 ? 'flex-end' : 'flex-start' } }));
const empty = (t, d, action) => h('div.empty', {}, h('div.t', { text: t }), h('div', { text: d }), action || null);

function renderConvo() {
  const o = S.open;
  F.foot.hidden = !o;
  if (o && S.me) F.foot.textContent = inThread(o.key) ? 'Read only. Answer from Claude on your laptop.' : 'Read only. You’re not in this conversation.';
  if (!o || !S.me) {
    fill(F.chead);
    F.chead.hidden = true;
    F.jump.hidden = true;
    document.title = 'Telepathy';
    if (!S.me || S.lists.mine.loading) return fill(F.msgs, skBubbles());
    // With nothing on the left yet, the list already says so: this side stays quiet rather than say it twice.
    const any = S.lists.mine.rows.size || S.lists.team.rows.size;
    return fill(F.msgs, any ? empty('Pick a conversation', 'Your conversations are on the left. Reading them here sends nothing to anyone.') : null);
  }
  F.chead.hidden = false;
  const mineRow = inThread(o.key);
  const other = otherIn(o.key);
  const title = mineRow ? (other === S.me.id ? 'Notes to yourself' : person(other).name) : pairTitle(o.key);
  const sub = mineRow ? (other === S.me.id ? 'Between your own laptops' : about(person(other))) : 'You’re reading as the team’s owner';
  document.title = `${title} · Telepathy`;
  fill(F.chead, 
    h('button.textbtn.back', { type: 'button', 'aria-label': 'Back to conversations', on: { click: back } }, '‹ Back'),
    mineRow ? face(other) : pairFaces(o.key),
    h('div.who', {}, h('span.n', { text: title }), h('span.s', { text: sub })),
  );

  const el = F.msgs;
  const fromBottom = el.scrollHeight - el.scrollTop;
  const top = el.scrollTop;
  if (o.loading) return fill(el, skBubbles());
  if (o.forbidden) return fill(el, empty('You can’t read this conversation', 'Only the two people in it, and the team’s owner, can.'));
  if (o.failed) return fill(el, empty('Couldn’t load this conversation', 'Your connection may have dropped.', h('button.btn', { type: 'button', on: { click: () => { const k = o.key; S.open = null; openThread(k); } } }, 'Try again')));

  const list = [...o.msgs.values()].sort((x, y) => x.seq - y.seq);
  const kids = [];
  if (o.more || o.olderFailed)
    kids.push(
      h('button.btn.secondary.older', { type: 'button', disabled: o.loadingOlder || null, on: { click: loadOlder } }, o.loadingOlder ? 'Loading…' : o.olderFailed ? 'Couldn’t load older messages. Try again' : 'Show older messages'),
    );
  if (!list.length) kids.push(empty('Nothing here yet', 'Messages in this conversation show here as they’re sent.'));
  let prev = null;
  list.forEach((m, i) => {
    if (!prev || startOfDay(prev.sent_at) !== startOfDay(m.sent_at)) {
      kids.push(h('div.day', { text: dayLabel(m.sent_at) }));
      prev = null;
    }
    kids.push(bubble(o, m, prev, mineRow, { before: list[i - 1], after: list[i + 1] }));
    prev = m;
  });
  fill(el, ...kids);
  if (o.stick || (o.atBottom && !o.prepend)) {
    el.scrollTop = el.scrollHeight;
    o.stick = false;
    o.atBottom = true;
  } else if (o.prepend) el.scrollTop = el.scrollHeight - fromBottom;
  else el.scrollTop = top;
  o.prepend = false;
  F.jump.hidden = !o.newBelow;
  F.jump.textContent = o.newBelow === 1 ? 'New message' : `${o.newBelow} new messages`;
}

const KIND = { question: 'Question', task: 'Task', result: 'Result' };
const FOLD_CHARS = 700;
const FOLD_LINES = 9;
function bubble(o, m, prev, mineRow, near) {
  // Yours on the right. In someone else's conversation (the owner reading), both people sit on the left, named.
  const right = mineRow && m.from === S.me.id;
  const cont = prev && prev.from === m.from && m.sent_at - prev.sent_at < 5 * 60_000;
  const long = m.text.length > FOLD_CHARS || m.text.split('\n').length > FOLD_LINES;
  const open = o.expanded.has(m.id);
  const parts = [];
  if (KIND[m.kind]) parts.push(h('span.kind', { text: KIND[m.kind] }));
  // The message a reply answers is quoted only when it isn't the one just above.
  if (m.reply_to && near.before?.id !== m.reply_to) parts.push(quote(o, m.reply_to));
  parts.push(h('div' + (long && !open ? '.text.folded' : '.text'), { text: m.text }));
  if (long)
    parts.push(
      h('button.more', { type: 'button', on: { click: () => (open ? o.expanded.delete(m.id) : o.expanded.add(m.id), renderConvo()) } }, open ? 'Show less' : 'Show all'),
    );
  return h(
    'div.m' + (right ? '.right' : '') + (cont ? '.cont' : ''),
    { 'data-id': m.id },
    !mineRow && !cont ? h('span.by', { text: person(m.from).name }) : null,
    h('div.bubble', {}, parts),
    h('div.meta', {}, meta(m, near)),
  );
}
/** What happened to a message, in words that are true of the board's own records. */
function meta(m, near) {
  const out = [clock(m.sent_at)];
  const asks = m.kind === 'question' || m.kind === 'task';
  const toMe = m.to === S.me.id;
  if (!m.delivered_at) out.push(`Not yet delivered to ${possessive(m.to)} laptop`);
  if (asks && m.open) {
    const what = m.kind === 'task' ? 'result' : 'answer';
    out.push(toMe ? h('span.act', { text: `Waiting for your ${what}` }) : `Waiting for ${possessive(m.to)} ${what}`);
  } else if (asks && m.answered_at) {
    const words = `${m.kind === 'task' ? 'Result' : 'Answered'} ${clock(m.answered_at)}`;
    // A link only when the answer isn't the very next message.
    out.push(near.after?.id === m.answered_by ? words : h('button.link', { type: 'button', on: { click: () => jumpTo(m.answered_by) } }, words));
  } else if (m.delivered_at && !toMe) out.push(`Delivered to ${possessive(m.to)} laptop`);
  return out.flatMap((x, i) => (i ? [' · ', x] : [x]));
}
function quote(o, id) {
  const p = [...o.msgs.values()].find(x => x.id === id) || o.parents.get(id);
  if (!p && !o.parents.has(id)) {
    o.parents.set(id, null);
    S.s.read('board:one', { id }).then(r => {
      if (r.message) {
        o.parents.set(id, r.message);
        renderConvo();
      }
    }, () => {});
  }
  const what = p ? { question: 'question', task: 'task', result: 'result' }[p.kind] || 'note' : '';
  const label = p ? `Reply to ${possessive(p.from)} ${what}: ${firstLine(p.text)}` : 'Reply to an earlier message';
  return h('button.quote', { type: 'button', on: { click: () => jumpTo(id) } }, label);
}

// ---------- Start ----------

async function boot() {
  if (!cloud || cloud.startsWith('__')) return ended('none');
  let token = tokenFrom(location.hash);
  if (token) {
    // The token leaves the address bar (and the history) at once; it's kept in this tab only until it's used.
    sessionStorage.setItem('tp-token', token);
    history.replaceState(null, '', location.pathname);
  } else token = sessionStorage.getItem('tp-token');
  convex = new ConvexClient(cloud, { unsavedChangesWarning: false });
  gate(h('div.waiting', { role: 'status' }, h('span.dot'), h('span', { text: 'Opening your board…' })));
  let key = null;
  try {
    key = await loadKey();
  } catch {
    key = null;
  }
  if (key?.did) {
    const s = new BoardSession(convex, key, { onEnd });
    const st = await firstApproval(s);
    if (st.status === 'network') return ended('network');
    if (st.status === 'active') {
      try {
        await s.signIn();
        return startBoard(s);
      } catch (e) {
        if (!['cut-off', 'pending', 'no-device'].includes(e.code)) return ended('network');
      }
    } else if (st.status === 'pending' && !token) return pairing(s, st);
    // Cut off, ran out, or a fresh link while an old code waited: this browser starts over.
    await dropKey();
    if (!token) return ended(st.status === 'cut-off' ? 'cut-off' : st.status === 'not-approved' ? 'timeout' : 'none');
  }
  if (token) return welcome(token);
  ended('none');
}
// A new link pasted into a tab that's already open on the board starts over with it.
addEventListener('hashchange', () => tokenFrom(location.hash) && location.reload());
boot();
