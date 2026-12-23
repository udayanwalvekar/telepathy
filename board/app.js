// Telepathy's board in a browser: sign in with a one-time link from your laptop, then read your conversations
// live. Read only: nothing here sends a message, and looking marks nothing as seen (a note counts as seen once it's
// dealt with in Claude).
import { ConvexClient } from 'convex/browser';
import { BoardError, BoardSession, browserLabel, newBrowserKey, tokenFrom } from './session.js';
import { lasted, layout, namer, titleOf } from './trace.js';
import { TASK_ENDED, taskWords } from '../plugin/hooks/tasks.js';
import { notHeard, startsDay, traceOf } from './words.js';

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
/** Forgets this browser's saved key only if it's still the one `did` was signed in with, in one storage step: an old
 * tab whose session ended (signed out by a newer link) never deletes the key the newer link saved. */
const dropKey = did =>
  new Promise(resolve => {
    const open = indexedDB.open('telepathy', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => resolve(false);
    open.onsuccess = () => {
      const tx = open.result.transaction('keys', 'readwrite');
      const store = tx.objectStore('keys');
      let dropped = false;
      const req = store.get(cloud);
      req.onsuccess = () => {
        if (req.result && did && req.result.did === did) {
          store.delete(cloud);
          dropped = true;
        }
      };
      tx.oncomplete = () => resolve(dropped);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    };
  });

// ---------- Sign-in screens ----------

// "UW" is the maker's credit in short. LICENSE asks every copy to keep it, linked, wherever it shows.
const CREDIT = 'Telepathy, made by Udayan Walvekar';
const credit = () =>
  h('a.uw', { id: 'uw', href: 'https://github.com/udayanwalvekar/telepathy', target: '_blank', rel: 'noopener noreferrer', title: CREDIT, 'aria-label': `UW: ${CREDIT}` }, 'UW');
const brand = () => h('div.brand', {}, h('span.mark', { 'aria-hidden': 'true' }), h('span.name', {}, 'Telepathy', credit()));
function gate(...content) {
  document.title = 'Telepathy';
  fill(root, h('div.gate', {}, h('header.top', {}, brand()), h('main', {}, h('div.box', {}, ...content))));
}

const ENDED = {
  none: [
    'Open your board from your laptop',
    'Ask your Claude to “open my Telepathy board”, or run telepathy board --open on your laptop. It opens your board here with a link that works once, for five minutes.',
  ],
  link: ['This link no longer works', 'Each link opens your board once, within five minutes. Ask your Claude to open your board again for a new one.'],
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

/** A one-time link from the person's laptop: this browser makes its own key, uses the link, and opens the board. An
 * earlier key this browser had is signed out once the new one is in (it may have been someone else's board). */
async function welcome(token, oldKey = null) {
  gate(h('div.waiting', { role: 'status' }, h('span.dot'), h('span', { text: 'Opening your board…' })));
  try {
    const key = await newBrowserKey();
    const s = new BoardSession(convex, key, { onEnd });
    const out = await s.redeem(token, browserLabel(navigator.userAgent));
    sessionStorage.removeItem('tp-token');
    await saveKey({ ...key, did: out.did });
    await s.signIn();
    if (oldKey && oldKey.did !== out.did) {
      const old = new BoardSession(convex, oldKey, { onEnd: () => {} });
      Promise.race([old.signIn().then(() => old.signOut()), new Promise(r => setTimeout(r, 5000))])
        .catch(() => {})
        .finally(() => old.close());
    }
    return startBoard(s);
  } catch (e) {
    if (e.code === 'bad-link') {
      sessionStorage.removeItem('tp-token');
      return ended('link');
    }
    if (e.code === 'stale') {
      sessionStorage.removeItem('tp-token');
      return gate(
        h('h1', { text: 'This computer’s clock is off' }),
        h('p', { text: 'It’s off by more than a minute. Set the time right, then ask your Claude to open your board again.' }),
      );
    }
    ended('network');
  }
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
  red: null, // Code Red, the team's switch: null until the board has said
  redInfo: null, // what's known around it, read while its card is open
  redWatch: null,
  redLive: null, // the watch on its state, for as long as the page is open
  redLost: 0, // since when nobody here knows its state: the board went away, and hasn't said it again yet
  allowed: null, // the owner: who lets them read their conversations, watched while the whole team's list is in use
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
  const did = S.s?.key?.did;
  S.s?.close();
  dropKey(did);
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
        watchRed();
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
        // Back online, but what we have of Code Red is from before: unknown until the board says it again.
        watchRed();
        if (F.red) watchRedInfo();
        render();
      }
      return;
    }
    const since = Date.now();
    offlineTimer = setTimeout(() => {
      S.offline = since;
      S.redLost ||= since;
      render();
    }, 2500);
  });
}

// Lists: a page read once, then a live view of what changed since.
async function loadList(scope, more = false) {
  const L = S.lists[scope];
  L.started = true;
  if (scope === 'team') watchAllowed();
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
/** The owner's whole-team list has only conversations both people let them read. When someone changes that, it's read
 * again from the start: what they said no to goes at once, and what they allow again is back. */
function watchAllowed() {
  let was;
  S.allowed ??= S.s.watch(
    'consent:everyone',
    {},
    r => {
      if (r.status !== 'ok') return;
      const now = r.people.filter(p => p.no.includes('owner-reads') || p.not_yet.includes('owner-reads') || r.off.includes('owner-reads')).map(p => p.id).sort().join();
      const changed = was !== undefined && was !== now;
      was = now;
      if (!changed) return;
      S.lists.team.rows.clear();
      loadList('team');
    },
    () => {},
  );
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
    if (S.open.trace) return leaveTrace(opts.scrollTo ? () => jumpTo(opts.scrollTo) : null);
    if (opts.scrollTo) jumpTo(opts.scrollTo);
    return;
  }
  S.open?.tail?.close();
  dropTrace(S.open);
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
/** Where the live tail starts: just after the last message here, or at the oldest of the last few that hasn't reached
 * its laptop yet or been dealt with in Claude, so its state changes live too. */
function tailFrom(o) {
  const seqs = [...o.msgs.keys()].sort((a, b) => a - b);
  const last = seqs.at(-1) ?? 0;
  const waiting = seqs.slice(-20).filter(q => {
    const m = o.msgs.get(q);
    return !m.delivered_at || (!m.seen_at && !m.system && m.to !== m.from) || (m.task && !TASK_ENDED.includes(m.task.state));
  });
  return Math.min(last + 1, ...waiting);
}
function onTail(o, res) {
  if (S.open !== o) return;
  // One of the two doesn't let the owner read it any more: it goes from the page. It's read again if they allow it later.
  if (res.status === 'forbidden') {
    Object.assign(o, { forbidden: true, more: false });
    o.msgs.clear();
    return render();
  }
  if (res.status !== 'ok') return;
  if (o.forbidden) {
    Object.assign(o, { forbidden: false, loading: true });
    o.tail.close();
    render();
    return void loadOpen(o, {});
  }
  const wasAtBottom = o.atBottom;
  const appended = add(o, res.messages);
  if (appended && !wasAtBottom) o.newBelow += 1;
  const from = tailFrom(o);
  if (res.cut || from - o.tail.args.from > 20) o.tail.set({ thread: o.key, from });
  render();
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

// Seen: a note counts as seen once its person deals with it in Claude (Read, Reply or Ask Claude on its card). Looking
// at it here marks nothing, so nobody is told a teammate saw what they only scrolled past.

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
    dropTrace(S.open);
    S.open = null;
  }
  render();
}
addEventListener('popstate', () => (S.open?.trace ? closeTrace() : S.view === 'thread' && showList()));

// A message's trace: what happened to it, on every laptop, in the conversation's place. Live, and read only. Back (the
// button, the browser's, or Esc) returns to the conversation exactly where it was.
function openTrace(id) {
  const o = S.open;
  if (!o || o.trace) return;
  const t = { id, view: null, state: 'loading', unfolded: new Set(), top: F.msgs.scrollTop, atBottom: o.atBottom, watch: null, timer: null, then: null };
  o.trace = t;
  if (history.state?.tp !== 'trace') history.pushState({ tp: 'trace' }, '');
  t.watch = S.s.watch(
    'traces:one',
    { id },
    res => {
      if (o.trace !== t) return;
      t.view = res.status === 'ok' ? res : null;
      t.state = res.status === 'ok' ? 'ok' : 'none';
      render();
    },
    () => {
      if (o.trace !== t || t.view) return;
      t.state = 'failed';
      render();
    },
  );
  renderConvo();
  F.msgs.scrollTop = 0;
  F.chead.querySelector('.back')?.focus({ preventScroll: true });
}
function dropTrace(o) {
  if (!o?.trace) return;
  o.trace.watch?.close();
  clearTimeout(o.trace.timer);
  o.trace = null;
}
/** Back to the conversation, then on to `then` (a message to show), by the browser's own Back so its history stays true. */
function leaveTrace(then = null) {
  if (!S.open?.trace) return then?.();
  S.open.trace.then = then;
  if (history.state?.tp === 'trace') history.back();
  else closeTrace();
}
function closeTrace() {
  const o = S.open;
  const t = o.trace;
  dropTrace(o);
  o.stick = t.atBottom;
  renderConvo();
  if (!t.atBottom) F.msgs.scrollTop = t.top;
  if (t.then) return t.then();
  F.msgs.querySelector(`[data-trace="${CSS.escape(t.id)}"]`)?.focus({ preventScroll: true });
}
addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || !S.open?.trace || F.red) return; // an open card takes Esc itself
  e.preventDefault();
  leaveTrace();
});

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
  F.foot = h('div.foot', { text: FOOT_MINE });
  F.app = h(
    'div.app',
    { 'data-view': S.view },
    F.top,
    F.strip,
    h('div.panes', {}, h('section.list', { 'aria-label': 'Conversations' }, F.tabs, F.rows), h('section.convo', { 'aria-label': 'Conversation' }, F.chead, F.msgs, F.jump, F.foot)),
  );
  F.msgs.addEventListener('scroll', () => {
    const o = S.open;
    if (!o || o.trace) return;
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
    // Code Red's button and its card's Close keep the keyboard while a live change redraws them.
    const at = document.activeElement?.id;
    renderTop();
    renderStrip();
    renderList();
    renderConvo();
    renderRed();
    if (at && document.activeElement?.id !== at) document.getElementById(at)?.focus({ preventScroll: true });
  });
}

function renderTop() {
  const me = S.me;
  fill(F.top, 
    brand(),
    S.team ? h('span.team', { text: S.team }) : null,
    h('span.spacer'),
    redButton(),
    me ? h('span.who-me', {}, face(me.id, true), h('span.myname', { text: me.name })) : null,
    h('button.textbtn', { type: 'button', on: { click: signOut } }, 'Sign out'),
  );
}

// Code Red, the team's one switch: its state in the header, and a card with the rest. Read only, like the page: a
// browser can't switch it. While the board can't be reached nobody knows its state, so it never says "off" then, nor
// once it's back until the board has said it again.
const freshArgs = () => (S.redLost ? { fresh: Date.now() } : {});
function watchRed() {
  S.redLive?.close();
  S.redLive = S.s.watch('codeRed:live', freshArgs(), r => {
    if (r.status !== 'ok') return;
    S.red = r.state;
    if (!S.offline) S.redLost = 0;
    render();
  }, () => {});
}
/** What's around it (who can stop it, who knows, the last changes), while its card is open. */
function watchRedInfo() {
  S.redWatch?.close();
  S.redWatch = S.s.watch('codeRed:status', freshArgs(), r => {
    if (r.status !== 'ok') return;
    S.redInfo = r;
    render();
  }, () => {});
}
function redButton() {
  if (!S.red) return null;
  const word = S.redLost ? 'unknown' : S.red.on ? 'on' : 'off';
  return h(
    'button.textbtn.red' + (word === 'on' ? '.on' : ''),
    { type: 'button', id: 'red', 'aria-haspopup': 'dialog', 'aria-label': S.redLost ? 'Code Red: can’t tell' : null, on: { click: openRed } },
    S.redLost ? null : h('span.rdot', { 'aria-hidden': 'true' }),
    `Code Red ${word}`,
  );
}
function openRed() {
  if (F.red) return;
  F.red = h('dialog.sheet', { 'aria-labelledby': 'red-title' });
  // A press beside the card closes it. One on the card's own edges lands on the dialog too, so its box decides.
  F.red.addEventListener('click', e => {
    const b = F.red.getBoundingClientRect();
    if (e.target === F.red && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom)) F.red.close();
  });
  F.red.addEventListener('close', () => {
    S.redWatch?.close();
    S.redWatch = S.redInfo = null;
    F.red.remove();
    F.red = null;
    document.getElementById('red')?.focus();
  });
  watchRedInfo();
  root.append(F.red);
  renderRed();
  F.red.showModal();
}
/** "today at 1:10 PM", "yesterday at ...", "on 19 Dec at ...". */
const whenWords = t => `${{ 0: 'today', 1: 'yesterday' }[daysAgo(t)] ?? `on ${new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`} at ${clock(t)}`;
const cap = s => s[0].toUpperCase() + s.slice(1);
const redBy = (id, key) => (key ? `The key “${key}”` : id ? nameOf(id) : 'Someone');
function renderRed() {
  if (!F.red) return;
  const s = S.red;
  const info = S.redInfo;
  const isOwner = S.me.role === 'owner' && !S.me.agent_of;
  const mayStop = !!info?.can_switch_off.some(p => p.id === S.me.id);
  const said = s.version ? `${redBy(s.changed_by?.id, s.changed_by_key)} switched it ${s.on ? 'on' : 'off'} ${whenWords(s.changed_at)}.` : 'It has never been switched on.';
  const line = (pic, title, sub, end) =>
    h('li', {}, pic, h('span.who', {}, h('span.n', { text: title }), sub ? h('span.s', { text: sub }) : null), end ? h('span.time', { text: end }) : null);
  const owner = [...S.people.values()].find(p => p.role === 'owner' && !p.agent_of);
  const how = !info
    ? null
    : S.redLost
      ? mayStop && 'To make sure it’s off, tell your agent “code red off” in any chat.'
      : s.on
        ? mayStop
          ? 'To switch it off, tell your agent “code red off” in any chat.'
          : `To get it switched off, ask ${info.can_switch_off.map(p => nameOf(p.id)).join(' or ')}.`
        : isOwner
          ? `To switch it on, type “/code-red on” in Claude Code. It asks for your Touch ID, and it works only on ${info.on_with?.key ? info.on_with.key.label : 'the Mac that made this team'}.`
          : owner && `Only ${owner.name} can switch it on.`;
  const missing = notHeard(info?.laptops ?? [], { me: S.me.id, person: id => ({ name: person(id).name, agent: !!person(id).agent_of }) });
  const addable = isOwner && info && [...S.people.values()].find(p => !p.left && !p.agent_of && !info.can_switch_off.some(x => x.id === p.id));
  const top = F.red.scrollTop;
  fill(
    F.red,
    h(
      'div.shead',
      {},
      h('h2', { id: 'red-title', text: S.redLost ? 'Can’t tell if Code Red is on' : `Code Red is ${s.on ? 'on' : 'off'}` }),
      h('button.textbtn', { type: 'button', id: 'red-close', on: { click: () => F.red.close() } }, 'Close'),
    ),
    h('p', { text: S.redLost ? `Can’t reach your board since ${clock(S.redLost)}. Code Red was ${s.on ? 'on' : 'off'} then.` : said }),
    h('p.mut', { text: 'While it’s on, tasks run by themselves on laptops that were turned on for it.' }),
    how ? h('p', { text: how }) : null,
    info
      ? [
          h('h3', { text: 'Can switch it off' }),
          h(
            'ul',
            {},
            info.can_switch_off.map(p => line(face(p.id, true), nameOf(p.id), person(p.id).role === 'owner' ? 'Owner' : isOwner ? 'Added by you' : null)),
            (info.keys ?? []).map(k => line(h('span.av.sm.agent', { vars: { '--h': hue(k.id) }, 'aria-hidden': 'true', text: initials(k.name).slice(0, 1) }), k.name, 'A tool that can only switch it off', k.used_at ? `Last used ${whenWords(k.used_at)}` : 'Never used')),
          ),
          // An example with someone it's true of: a teammate who can't switch it off yet.
          addable ? h('p.mut', { text: `To add someone, tell your agent. For example: “let ${firstName(addable.id)} switch Code Red off”.` }) : null,
          info.laptops_total && s.version && !S.redLost && info.state.version === s.version
            ? [
                h('h3', { text: `Who knows it’s ${s.on ? 'on' : 'off'}` }),
                h('p', { text: `${info.laptops_heard} of ${info.laptops_total} laptops know.${missing.length ? ` Not yet: ${missing.join(', ')}.` : ''}` }),
                info.laptops_heard < info.laptops_total ? h('p.mut', { text: 'One that doesn’t may be asleep, offline, without a chat open, or on an older Telepathy.' }) : null,
              ]
            : null,
          info.changes?.length
            ? [h('h3', { text: 'Last changes' }), h('ul', {}, info.changes.slice(0, 10).map(c => line(h(`span.rdot${c.on ? '.lit' : ''}`, { 'aria-hidden': 'true' }), `${c.on ? 'On' : 'Off'}, by ${c.key ? `the key “${c.key}”` : (c.by === S.me.name ? 'you' : (c.by ?? 'someone'))}`, null, cap(whenWords(c.at)))))]
            : null,
        ]
      : [h('span.sk.sk-line', { vars: { width: '40%' }, 'aria-hidden': 'true' }), h('span.sk.sk-line', { vars: { width: '70%' }, 'aria-hidden': 'true' })],
  );
  F.red.scrollTop = top;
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
        ? ['Nothing new', 'You’ve dealt with every note sent to you in Claude. Older conversations are under All.']
        : S.tab === 'team'
          ? ['No conversations to show', 'A conversation between teammates shows here once it starts, if both of them let you read it.']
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
  // A line the board wrote is nobody's words, though it's filed under someone.
  const pv = t.last_kind !== 'note' && !KIND[t.last_kind] ? t.preview : mineRow ? (t.last_from === S.me.id ? `You: ${t.preview}` : t.preview) : `${firstName(t.last_from)}: ${t.preview}`;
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
  F.foot.hidden = !o || (o.forbidden && !o.trace); // nothing is being read then
  if (o && S.me) F.foot.textContent = inThread(o.key) ? FOOT_MINE : FOOT_OTHERS;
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
  if (o.trace) return renderTrace(o.trace);
  const mineRow = inThread(o.key);
  const other = otherIn(o.key);
  const title = mineRow ? (other === S.me.id ? 'Notes to yourself' : person(other).name) : pairTitle(o.key);
  const sub = mineRow ? (other === S.me.id ? 'Between your own laptops' : about(person(other))) : o.forbidden ? 'Between teammates' : 'You’re reading as the team’s owner';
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
  if (o.forbidden) return fill(el, empty('You can’t read this conversation', S.me.role === 'owner' ? 'One of them doesn’t let you read their conversations. To see who allows what, ask your Claude.' : 'Only the two people in it can. The team’s owner can too, if both of them allow it.'));
  if (o.failed) return fill(el, empty('Couldn’t load this conversation', 'Your connection may have dropped.', h('button.btn', { type: 'button', on: { click: () => { const k = o.key; S.open = null; openThread(k); } } }, 'Try again')));

  const list = [...o.msgs.values()].sort((x, y) => x.seq - y.seq);
  const kids = [];
  if (o.more || o.olderFailed)
    kids.push(
      h('button.btn.secondary.older', { type: 'button', disabled: o.loadingOlder || null, on: { click: loadOlder } }, o.loadingOlder ? 'Loading…' : o.olderFailed ? 'Couldn’t load older messages. Try again' : 'Show older messages'),
    );
  if (!list.length) kids.push(empty('Nothing here yet', 'Messages in this conversation show here as they’re sent.'));
  let prev = null; // the message this one may continue; none after a line of the board's own
  list.forEach((m, i) => {
    if (startsDay(list, i)) {
      kids.push(h('div.day', { text: dayLabel(m.sent_at) }));
      prev = null;
    }
    kids.push(bubble(o, m, prev, mineRow, { before: list[i - 1], after: list[i + 1] }));
    prev = m.system ? null : m;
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

// ---------- A trace ----------

const clockSeconds = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
/** A person as a trace names them: the first name, but an agent always with its person. */
const traceName = id => (person(id).agent_of ? person(id).name : firstName(id));

function renderTrace(t) {
  clearTimeout(t.timer);
  F.jump.hidden = true;
  F.foot.textContent = 'Read only. A trace keeps the steps and their times, not what was read or written.';
  const say = t.view && namer({ me: S.me.id, name: traceName, laptops: t.view.laptops });
  const title = t.view ? `Trace of ${titleOf(t.view, say).replace(/^Your/, 'your')}` : 'Trace';
  const l = t.view && layout(t.view, { unfolded: t.unfolded, say });
  document.title = `${title} · Telepathy`;
  // What the keyboard is on stays under it through a live update.
  const held = F.app.contains(document.activeElement) ? document.activeElement.dataset.k : null;
  fill(F.chead,
    h('button.textbtn.back.always', { type: 'button', 'data-k': 'back', 'aria-label': 'Back to the conversation', on: { click: () => leaveTrace() } }, '‹ Back'),
    h('div.who', {}, h('span.n', { text: title, title }), l ? h('span.s', { text: `${dayLabel(l.start)}, ${clock(l.start)}${l.outcome ? ` · ${l.outcome}` : ''}` }) : null),
  );
  const el = F.msgs;
  const top = el.scrollTop;
  if (t.state === 'loading') fill(el, skTrace());
  else if (t.state === 'failed') fill(el, empty('Couldn’t load this trace', 'Your connection may have dropped.', h('button.btn', { type: 'button', 'data-k': 'again', on: { click: () => { const id = t.id; t.watch?.close(); S.open.trace = null; openTrace(id); } } }, 'Try again')));
  else if (t.state === 'none') fill(el, empty('No trace here', 'It’s gone (a trace is kept as long as its messages), or it isn’t yours to read.'));
  else fill(el, traceRows(t, l));
  el.scrollTop = top;
  if (held) F.app.querySelector(`[data-k="${CSS.escape(held)}"]`)?.focus({ preventScroll: true });
  // Work that's still going counts up while it's on screen.
  if (l?.live) t.timer = setTimeout(() => S.open?.trace === t && renderConvo(), 1000);
}
function traceRows(t, l) {
  const out = [];
  let day = startOfDay(l.start);
  for (const s of l.stretches) {
    if (s.gap !== null) {
      const later = `${lasted(s.gap)} later`;
      out.push(h('div.t-later', { text: startOfDay(s.start) === day ? later : `${dayLabel(s.start)}, ${later}` }));
      day = startOfDay(s.start);
    }
    out.push(
      h('ol.t-rows', {}, s.total ? h('li.t-scale', { 'aria-hidden': 'true' }, h('span', { text: '0' }), h('span', { text: lasted(s.total) })) : null, s.rows.map(r => traceRow(t, s, r))),
    );
  }
  if (l.nothing) out.push(h('div.t-note', { text: l.nothing }));
  if (l.more) out.push(h('div.t-note', { text: 'This trace is long: only its first part is here.' }));
  return out;
}
function traceRow(t, s, r) {
  if (r.type === 'more')
    return h('li.t-row.t-more', {}, h('button.more', { type: 'button', 'data-k': r.key, 'aria-expanded': String(r.open), on: { click: () => (r.open ? t.unfolded.delete(r.run) : t.unfolded.add(r.run), renderConvo()) } }, r.title));
  const place = `${s.total ? `${r.in ? `${lasted(r.in)} in` : 'At the start'}` : clockSeconds(r.end)}${r.took ? `, took ${lasted(r.took)}` : ''}`;
  const about = r.since ? [`${r.detail[0]} ${clock(r.since)}`] : r.detail;
  return h(
    `li.t-row.t-${r.type}${r.bad ? '.bad' : ''}${r.quiet ? '.t-quiet' : ''}${r.unmarked ? '.t-unmarked' : ''}${r.state === 'going' ? '.going' : ''}${r.type === 'work' && r.took == null ? '.t-moment' : ''}`,
    { vars: { '--x': `${r.x}%`, '--w': `${r.w}%`, '--d': r.depth ?? 0 } },
    h('span.t-when', { text: r.type === 'message' || r.type === 'work' ? clockSeconds(r.start) : '' }),
    h('span.t-what', {}, h('span.t-title', { text: r.title, title: r.title }), r.type === 'message' ? seeIt(r) : null, r.warn ? h('span.t-warn', { text: r.warn }) : null, about.length ? h('span.t-about', {}, h('span', {}, about.map(x => h('span', { text: x })))) : null),
    h('span.t-bar', { role: 'img', 'aria-label': place, title: place }, h('span')),
    h('span.t-took', { text: r.took == null ? '' : lasted(r.took) }),
  );
}
/** The message itself, by its first line, when this page already holds it (a trace has no words of its own); a link to it. */
function seeIt(r) {
  const m = [...S.open.msgs.values()].find(x => x.id === r.id);
  const go = () => (r.thread === S.open.key ? leaveTrace(() => jumpTo(r.id)) : leaveTrace(() => openThread(r.thread, { scrollTo: r.id })));
  return h(`button.t-see${m ? '.quote' : '.t-link'}`, { type: 'button', 'data-k': r.key, 'aria-label': m ? `See the message: ${firstLine(m.text)}` : `See the message: ${r.title}`, on: { click: go } }, h('span', { text: m ? firstLine(m.text) : 'See it' }));
}
const skTrace = () =>
  [38, 30, 44, 26, 26, 34].map(w => h('div.t-sk', { 'aria-hidden': 'true' }, h('span.sk.sk-line', { vars: { width: '60px' } }), h('span.sk.sk-line', { vars: { width: `${w * 2}%` } }), h('span.sk.sk-line', { vars: { width: `${100 - w}%` } })));

const KIND = { question: 'Question', task: 'Task', result: 'Result' };
// Said under every conversation: reading here changes nothing for anyone.
const FOOT_MINE = 'Read only, and reading here marks nothing as seen. Answer from Claude on your laptop.';
const FOOT_OTHERS = 'Read only. You’re not in this conversation, and reading it marks nothing as seen.';
/** How its person dealt with a message in Claude: the board's one meaning of seen. */
function seenText(m) {
  const who = firstName(m.to);
  const t = clock(m.seen_at);
  return m.seen_how === 'replied' ? `${who} replied ${t}` : m.seen_how === 'claude' ? `${who} handed it to Claude ${t}` : `${who} read it ${t}`;
}
const FOLD_CHARS = 700;
const FOLD_LINES = 9;
function bubble(o, m, prev, mineRow, near) {
  // A line the board wrote itself ("Riya Sen joined from …"): centred, quiet, no one's message.
  if (m.system) return h('div.sys', { 'data-id': m.id }, h('span', { text: m.text }), h('span.when', { text: ` · ${clock(m.sent_at)}` }));
  // Yours on the right. In someone else's conversation (the owner reading), both people sit on the left, named.
  const right = mineRow && m.from === S.me.id;
  const cont = prev && prev.from === m.from && m.sent_at - prev.sent_at < 5 * 60_000;
  const long = m.text.length > FOLD_CHARS || m.text.split('\n').length > FOLD_LINES;
  const open = o.expanded.has(m.id);
  const parts = [];
  if (m.heads_up) parts.push(h('span.kind', { text: m.from === S.me.id ? 'Heads-up, sent by your agent' : `Heads-up, sent by ${firstName(m.from)}’s agent` }));
  else if (KIND[m.kind]) parts.push(h('span.kind', { text: KIND[m.kind] }));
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
/** The line under a message: when, what happened to it, and its trace when there's one. */
function meta(m, near) {
  const out = [clock(m.sent_at), ...whatHappened(m, near)];
  const what = traceOf(m);
  if (what) out.push(h('button.link', { type: 'button', 'data-trace': m.id, 'aria-label': `Trace of this ${what}`, on: { click: () => openTrace(m.id) } }, 'Trace'));
  return out.flatMap((x, i) => (i ? [' · ', x] : [x]));
}
/** What happened to a message, in words that are true of the board's own records. */
function whatHappened(m, near) {
  const out = [];
  const asks = m.kind === 'question' || m.kind === 'task';
  const toMe = m.to === S.me.id;
  if (!m.delivered_at) out.push(`Not yet delivered to ${possessive(m.to)} laptop`);
  // A task's state, in the board's own words (one word for each state it keeps). Its result is a link when it isn't
  // the very next message.
  if (m.kind === 'task' && m.task) {
    const words = taskWords(m.task, { who: firstName(m.to), clock });
    const mine = toMe && !TASK_ENDED.includes(m.task.state);
    out.push(
      m.task.result && near.after?.id !== m.task.result
        ? h('button.link', { type: 'button', on: { click: () => jumpTo(m.task.result) } }, words)
        : mine
          ? h('span.act', { text: words })
          : words,
    );
    if (!toMe && m.seen_at && m.task.state === 'waiting') out.push(seenText(m));
    return out;
  }
  if (asks && m.open) {
    const what = m.kind === 'task' ? 'result' : 'answer';
    out.push(toMe ? h('span.act', { text: `Waiting for your ${what}` }) : `Waiting for ${possessive(m.to)} ${what}`);
  } else if (asks && m.answered_at) {
    const words = `${m.kind === 'task' ? 'Result' : 'Answered'} ${clock(m.answered_at)}`;
    // A link only when the answer isn't the very next message.
    out.push(near.after?.id === m.answered_by ? words : h('button.link', { type: 'button', on: { click: () => jumpTo(m.answered_by) } }, words));
  } else if (m.seen_how && !toMe) out.push(seenText(m));
  else if (m.delivered_at && !toMe) out.push(`Delivered to ${possessive(m.to)} laptop`);
  // A question or task still waiting for its answer: whether its person has read it yet.
  if (asks && m.open && m.seen_how && !toMe) out.push(seenText(m));
  return out;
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
  // A link from the person's laptop comes first, whatever this browser had: it signs in as the link's owner and is
  // spent, and this browser's earlier place on the board is signed out once the new one is in.
  if (token) return welcome(token, key?.did ? key : null);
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
    }
    // Cut off, or left waiting from before links opened the board by themselves: this browser starts over.
    await dropKey(key.did);
    return ended(st.status === 'cut-off' ? 'cut-off' : 'none');
  }
  ended('none');
}
// A new link pasted into a tab that's already open on the board starts over with it.
addEventListener('hashchange', () => tokenFrom(location.hash) && location.reload());
boot();
