// Code Red on this laptop: following the team's one switch live, changing it, and `telepathy code-red`. The switch
// itself, and who may change it, is the team's board's (convex/codeRed.ts). What runs while it's
// on is in src/runner.js.
//
//   - Only what the board says counts. A read that fails says nothing at all, and is never taken for "off".
//   - This laptop keeps the last word it heard (~/.telepathy/code-red.json), dated by the board's clock: an older one
//     arriving late, or after a restart, changes nothing.
//   - Switching off always looks first and names the activation it means to end, so an off that arrives late, after a
//     newer on, ends nothing.
//   - Switching on takes the owner's Touch ID every time (touch-id.js), and the board checks it. So it goes only through
//     the command, never through the helper's socket.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { anyApi } from 'convex/server';
import { cleanName, localTime } from '../plugin/hooks/core.js';
import { CANT_TELL, WHILE_ON, codeRedWords, heardWords } from '../plugin/hooks/code-red.js';
import { TelepathyError, hiddenError } from './client.js';
import { sha256 } from './crypto.js';
import { hasTouchKey, registerTouch, touchKey, touchOn } from './touch-id.js';

const api = anyApi.codeRed;
const ANSWER_MS = 8000; // how long the board gets to answer before this laptop says it can't tell
const HEARD_MS = 2000; // how long a change waits for the laptops to say they heard it

const stateFile = dir => path.join(dir, 'code-red.json');
/** The last word on Code Red this laptop heard, for this laptop's own key (it may have joined another team before). */
export function lastHeard(c) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(c.dir), 'utf8'));
    return s.did === c.identity?.did && Number.isFinite(s.changed_at) ? s : null;
  } catch {
    return null;
  }
}
function keep(c, s) {
  try {
    const f = stateFile(c.dir);
    const tmp = `${f}.${process.pid}.${randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify({ did: c.identity.did, ...s }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  } catch {} // a full disk never stops the switch from being heard
}

/**
 * Follows the switch on this laptop's open line: onState(state) with the switch as it is and on every change. Opened
 * with the line's pass and closed with it (Client.connect's `also`). Returns its close.
 */
export function followCodeRed(c, onState) {
  let open = true;
  const stop = c.convex.onUpdate(
    api.live,
    { pass: c.pass },
    r => {
      if (!open || r?.status !== 'ok' || !r.state) return;
      const s = r.state;
      const last = lastHeard(c);
      if (last && s.changed_at < last.changed_at) return;
      if (!last || s.changed_at > last.changed_at)
        keep(c, { changed_at: s.changed_at, version: s.version, on: s.on, activation: s.activation });
      onState(s);
      void sayHeard(c, s, () => open);
    },
    () => {}, // a board from before Code Red: there's no switch to follow
  );
  return () => {
    if (!open) return;
    open = false;
    stop();
  };
}

/** Tells the board this laptop heard a change, once per change. */
async function sayHeard(c, s, stillOpen) {
  if (!s.version) return;
  for (const wait of [0, 1000, 5000, 20_000]) {
    if (wait) await new Promise(r => setTimeout(r, wait).unref?.());
    const last = lastHeard(c);
    if (!stillOpen() || last?.told === s.changed_at || (last && last.changed_at > s.changed_at)) return;
    try {
      await c.call('mutation', api.heard, { version: s.version });
      const now = lastHeard(c);
      if (now?.changed_at === s.changed_at) keep(c, { ...now, told: s.changed_at });
      return;
    } catch {}
  }
}

/** One call to the board, with an end to the waiting. */
const ask = (c, kind, fn, args = {}, ms = ANSWER_MS) => within(c.call(kind, fn, args), ms, c);

async function within(answer, ms = ANSWER_MS, c = null) {
  let timer;
  const late = new Promise((_, no) => {
    timer = setTimeout(() => no(new TelepathyError('no-answer', CANT_TELL)), ms);
  });
  try {
    return await Promise.race([answer, late]);
  } catch (e) {
    // A board from before Code Red. A production board says only "Server Error": the board's version decides, asked
    // afresh (the owner may have updated the board since this laptop last asked).
    if (/Could not find/i.test(String(e?.message ?? '')) || (hiddenError(e) && c?.boardHas && (await c.boardHas('codeRed', { fresh: true }).catch(() => null)) === false))
      throw new TelepathyError('old-board', 'Your team’s board doesn’t have Code Red yet. It comes when the owner updates the board.');
    // Anything that isn't the board's own refusal: it never said, so this laptop doesn't know.
    if (!e?.code || e.code === 'error') throw new TelepathyError('no-answer', CANT_TELL);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** The switch, asked of the board itself every time (`fresh`), and what this person may know around it. */
export const readCodeRed = (c, ms) => ask(c, 'query', api.status, { fresh: Math.random() }, ms);

/**
 * Switches it on: the owner agrees with their Touch ID in a window on this Mac, to the switch as it was just read.
 * `onAsk(team)` is called right before the window shows. Resolves { changed, state }.
 */
export async function switchOnCodeRed(c, onAsk = () => {}) {
  const { state, may, on_with: takes } = await readCodeRed(c);
  if (!may.on) throw new TelepathyError('forbidden', 'Only the team’s owner can switch Code Red on.');
  if (state.on) return { changed: false, state };
  if (!takes) throw new TelepathyError('old-board', 'Nothing changed. Your team’s board can’t check Touch ID yet. On the computer that made this team, run telepathy setup to update it.');
  const here = async () => {
    const target = (await import('./setup/convex.js')).savedTarget(c.dir);
    return target?.url === c.identity.url ? target : null; // this is the Mac that made the team
  };
  if (!takes.key) {
    const target = await here();
    if (!target)
      throw new TelepathyError('touch-id', 'Nothing changed. Run telepathy setup on the computer that made this team: it sets up Touch ID there. If that computer has no Touch ID, Code Red can’t go on for now.');
    await registerTouch(c.dir, target, (await import('./setup/common.js')).laptopName());
  } else if (!hasTouchKey(c.dir) || (await touchKey(c.dir)) !== takes.key.public_key) {
    // Said without making a key here: a second one would be of no use.
    const label = cleanName(takes.key.label);
    throw new TelepathyError(
      'other-mac',
      (await here())
        ? `Nothing changed. Code Red goes on only with the Touch ID key made on ${label}, and that key isn’t here any more. SETUP.md says how to make a new one: "If the Touch ID key is gone".`
        : `Nothing changed. Code Red goes on only from ${label}, with Touch ID there.`,
    );
  }
  const team = takes.team ? cleanName(takes.team) : 'your team';
  onAsk(team);
  const yes = await touchOn(c.dir, { board: takes.board, team, version: state.version, activation: state.activation });
  return ask(c, 'mutation', api.on, { seen: state.version, ...yes });
}

/**
 * Switches it off, from a fresh look. Resolves { changed, state }; one that found it off already changed nothing, and so
 * did one that lost to a newer on (state.on is then true).
 */
export async function switchOffCodeRed(c, ms) {
  const now = await readCodeRed(c, ms);
  if (!now.state.on) return { changed: false, state: now.state };
  if (!now.may.off) {
    // The board refuses it too; said here because someone who can't stop it needs to know who can.
    const can = now.can_switch_off.map(p => cleanName(p.name));
    const e = new TelepathyError('forbidden', `Only the owner and the people on the off list can switch Code Red off: ${list(can)}.`);
    e.can_switch_off = can;
    throw e;
  }
  return ask(c, 'mutation', api.off, { activation: now.state.activation }, ms);
}

/** Waits until every laptop said it heard this change, for `ms` at most; resolves with what's known then. */
export async function heardBy(c, version, ms = HEARD_MS, askMs) {
  const first = await readCodeRed(c, askMs);
  const done = r => r.state.version !== version || r.laptops_total === undefined || r.laptops_heard >= r.laptops_total;
  if (done(first)) return first;
  return new Promise(resolve => {
    let last = first;
    const end = () => {
      clearTimeout(timer);
      stop();
      resolve(last);
    };
    const timer = setTimeout(end, ms);
    const stop = c.convex.onUpdate(
      api.status,
      { pass: c.pass },
      r => {
        if (r?.status !== 'ok') return;
        last = r;
        if (done(r)) setTimeout(end, 0); // not inside Convex's own callback
      },
      () => {},
    );
  });
}

/** The switch as chats and the command say it. `name(id)` names a teammate; `me` is this person's id. */
export function asCodeRed(r, { me = null, name = () => null } = {}) {
  const s = r.state;
  const called = p => (p ? cleanName(name(p.id) ?? p.name) : null);
  // Whose laptops haven't answered, each named once, and how many of theirs when the rest did: the one that's running
  // something may be the one that heard.
  const theirs = new Map();
  for (const l of r.laptops ?? []) {
    const n = theirs.get(l.person_id) ?? { all: 0, missing: 0 };
    theirs.set(l.person_id, { all: n.all + 1, missing: n.missing + (l.heard ? 0 : 1) });
  }
  const missing = [...theirs].filter(([, n]) => n.missing);
  const howMany = n => (n.missing < n.all ? ` (${n.missing} of ${n.all} laptops)` : n.all > 1 ? ` (${n.all} laptops)` : '');
  return {
    on: s.on,
    version: s.version,
    activation: s.activation,
    changed_at: s.changed_at,
    by: called(s.changed_by),
    by_me: !!me && s.changed_by?.id === me,
    key: s.changed_by_key ? cleanName(s.changed_by_key) : null,
    ...(r.changed !== undefined ? { changed: r.changed } : {}),
    ...(r.can_switch_off ? { can_switch_off: r.can_switch_off.map(called) } : {}),
    ...(r.laptops_total !== undefined ? { laptops_heard: r.laptops_heard, laptops_total: r.laptops_total } : {}),
    ...(r.laptops
      ? { not_yet: missing.map(([id, n]) => (id === me ? (n.all > 1 ? `${n.missing < n.all ? `${n.missing} of ` : ''}your ${n.all} laptops` : 'your laptop') : `${cleanName(name(id) ?? 'someone')}${howMany(n)}`)) }
      : {}),
  };
}

// ---------- telepathy code-red ----------

export const CODE_RED_USAGE = `Usage: telepathy code-red                         is it on, who changed it and when
       telepathy code-red off | on
       telepathy code-red off-list [add <who> | remove <who>]
       telepathy code-red keys [add <tool> | remove <tool>]`;

const at = localTime;
const list = names => names.join(', ') || 'nobody';

/** `telepathy code-red ...`. `out(obj, words)` answers; `names()` resolves to a function naming a person by id. */
export async function codeRedCommand(c, pos, { out, json, names }) {
  const [what, verb, ...rest] = pos;
  const me = c.identity.pid;
  // What to say when the board doesn't answer and it isn't the switch that was asked about.
  let onSilence = null;
  const stop = (code, message, more = {}) => {
    if (json) console.log(JSON.stringify({ status: 'error', code, ...more, message }));
    else console.error(message);
    process.exitCode = 1;
  };
  const usage = () => stop('usage', `${CODE_RED_USAGE}\nNothing changed.`);
  try {
    if (what === undefined && pos.length === 0) return await show();
    if ((what === 'on' || what === 'off') && pos.length === 1) return await change(what === 'on');
    if (what === 'off-list' && (verb === undefined || (['add', 'remove'].includes(verb) && rest.length))) return await offList();
    if (what === 'keys' && (verb === undefined || (['add', 'remove'].includes(verb) && rest.length))) return await keys();
    return usage();
  } catch (e) {
    if (e.code === 'no-answer' && onSilence) return stop('no-answer', onSilence);
    return stop(e.code ?? 'error', e.message, {
      ...(e.code === 'no-answer' ? { code_red: 'unknown' } : {}),
      ...(e.can_switch_off ? { code_red: 'on', can_switch_off: e.can_switch_off } : {}),
    });
  }

  function asJson(s, words) {
    const { on, activation, ...others } = s;
    return { code_red: on ? 'on' : 'off', ...others, words };
  }

  async function show() {
    const [r, name] = await Promise.all([readCodeRed(c), names()]);
    const s = asCodeRed(r, { me, name });
    const words = [codeRedWords(s, Date.now()), heardWords(s), s.on ? WHILE_ON : null].filter(Boolean).join(' ');
    const extra = r.off_list
      ? {
          off_list: r.off_list.map(p => cleanName(name(p.id) ?? p.name)),
          keys: r.keys.map(k => ({ id: k.id, name: cleanName(k.name), made_at: k.made_at, used_at: k.used_at })),
          changes: r.changes.map(x => ({ on: x.on, at: x.at, by: x.by && cleanName(x.by), key: x.key && cleanName(x.key) })),
          on_key: r.on_with?.key ? { name: cleanName(r.on_with.key.label), made_at: r.on_with.key.at } : null,
        }
      : {};
    out({ ...asJson(s, words), ...extra }, () => {
      const lines = [words, `Can switch it off: ${list(s.can_switch_off)}.`];
      if (extra.on_key) lines.push(`Goes on only with the Touch ID key made on ${extra.on_key.name}, ${at(extra.on_key.made_at)}.`);
      if (extra.keys?.length) lines.push(`Keys that can only stop it: ${extra.keys.map(k => `${k.name} (${k.used_at ? `last used ${at(k.used_at)}` : 'never used'})`).join(', ')}.`);
      if (extra.changes?.length) lines.push('Last changes:', ...extra.changes.map(x => `  ${at(x.at)}  ${x.on ? 'on ' : 'off'}  ${x.key ? `the key ${x.key}` : (x.by ?? 'someone')}`));
      return lines.join('\n');
    });
  }

  async function change(on) {
    const r = on
      ? await switchOnCodeRed(c, team => json || console.log(`Touch ID: a window asks you to switch Code Red ON for ${team}. Put your finger on the sensor to agree.`))
      : await switchOffCodeRed(c);
    const name = await names().catch(() => () => null);
    if (!on && r.state.on)
      return stop('newer-on', `Code Red is still on. ${codeRedWords(asCodeRed(r, { me, name }), Date.now()).replace(/^Code Red is on\. /, '')} That was after your off, so it changed nothing. Say it again to stop this one.`, { code_red: 'on' });
    // Said at once; how many laptops heard follows.
    const first = asCodeRed(r, { me, name });
    const words = r.changed
      ? `Code Red is ${on ? 'on' : 'off'} for the whole team.`
      : `Code Red was already ${on ? 'on' : 'off'}.${first.version ? ` ${codeRedWords(first, Date.now()).replace(/^Code Red is \w+\. /, '')}` : ''}`;
    const tail = on ? ` ${WHILE_ON}` : '';
    if (!json) console.log(words + tail);
    const after = await (r.changed ? heardBy(c, r.state.version) : readCodeRed(c)).catch(() => null);
    const s = { ...(after ? asCodeRed(after, { me, name }) : first), changed: r.changed };
    if (s.version !== first.version)
      return stop(s.on ? 'newer-on' : 'changed', `Code Red changed again straight after. ${codeRedWords(s, Date.now())}`, { code_red: s.on ? 'on' : 'off' });
    const heard = heardWords(s);
    if (json) return out(asJson(s, [words, heard].filter(Boolean).join(' ') + tail));
    if (heard) console.log(heard);
  }

  async function offList() {
    onSilence = 'The team’s board didn’t answer. Nothing changed.';
    if (verb) {
      const p = await within(c.findPerson(rest.join(' ')));
      onSilence = 'The team’s board didn’t answer, so I can’t tell whether that changed. To see who can switch Code Red off: telepathy code-red off-list';
      const r = await ask(c, 'mutation', api.setOffList, { id: p.id, listed: verb === 'add' });
      const who = cleanName(p.name);
      const words =
        verb === 'add'
          ? r.changed
            ? `${who} can switch Code Red off now, from any chat of theirs. They can’t switch it on.`
            : `${who} could already switch Code Red off.`
          : r.changed
            ? `${who} can’t switch Code Red off any more.`
            : `${who} wasn’t on the off list.`;
      return out({ ok: true, changed: r.changed, person: who, words }, words);
    }
    const [r, name] = await Promise.all([readCodeRed(c), names()]);
    const can = r.can_switch_off.map(p => cleanName(name(p.id) ?? p.name));
    return out({ can_switch_off: can }, `Can switch Code Red off: ${list(can)}. Only the owner can switch it on.`);
  }

  async function keys() {
    if (verb === 'add') {
      const tool = rest.join(' ');
      const key = 'tps_' + randomBytes(16).toString('hex');
      const hash = sha256(key);
      // The key goes in a file only this person can read, never on the screen or in a chat. Kept first: a key the
      // board knows and nobody has would be no use.
      const dir = path.join(c.dir, 'stop-keys');
      const slug = tool.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 30) || 'key';
      const f = path.join(dir, `${slug}-${hash.slice(0, 6)}.key`);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(f, key + '\n', { mode: 0o600, flag: 'wx' });
      onSilence = `The team’s board didn’t answer, so I can’t tell whether the key works yet. It’s in ${f}. If telepathy code-red keys doesn’t list ${cleanName(tool)}, delete that file and make the key again.`;
      let r;
      try {
        r = await ask(c, 'mutation', api.addKey, { hash, name: tool });
      } catch (e) {
        if (e.code !== 'no-answer') fs.rmSync(f, { force: true }); // no answer: the board may have it, so the file stays
        throw e;
      }
      const words = `Made a key for ${cleanName(r.name)} that can switch Code Red off, never on. It’s in ${f} (only you can read it): give it to ${cleanName(r.name)}, then delete the file. The board to ask is ${c.site}/code-red.`;
      return out({ ok: true, name: cleanName(r.name), id: r.id, file: f, board: `${c.site}/code-red`, words }, words);
    }
    onSilence = 'The team’s board didn’t answer. Nothing changed.';
    const r = await readCodeRed(c);
    if (!r.keys) return stop('forbidden', 'Only the team’s owner can see or change these keys.');
    if (verb === 'remove') {
      const want = rest.join(' ').trim().toLowerCase();
      const k = r.keys.find(x => x.id === want || x.name.toLowerCase() === want);
      if (!k) return stop('not-found', `No key called ${cleanName(rest.join(' '))}. Keys: ${list(r.keys.map(x => cleanName(x.name)))}. Nothing changed.`);
      onSilence = `The team’s board didn’t answer, so the key for ${cleanName(k.name)} may still work. Remove it again.`;
      await ask(c, 'mutation', api.removeKey, { id: k.id });
      const words = `Removed. The key for ${cleanName(k.name)} no longer works.`;
      return out({ ok: true, id: k.id, words }, words);
    }
    const all = r.keys.map(k => ({ id: k.id, name: cleanName(k.name), made_at: k.made_at, used_at: k.used_at }));
    return out({ keys: all }, all.length ? all.map(k => `${k.name}  made ${at(k.made_at)}  ${k.used_at ? `last used ${at(k.used_at)}` : 'never used'}`).join('\n') : 'No keys. Make one: telepathy code-red keys add <tool>');
  }
}
