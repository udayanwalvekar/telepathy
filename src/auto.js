// Smart rules: "from now on, do this by itself", for one teammate and one kind of thing. They only matter when answers
// and tasks wait for the person (locks mode "approve"): after the second yes in a row to the same teammate, they're asked
// once whether the next ones may go by themselves.
//
//   kind 'answer'   a yes is Send on a draft as it was written; an edit or Don't send starts the count again
//   kind 'task'     a yes is Ask Claude on a task's card
//
// A rule lives with the person's other locks, only on this laptop: locks.json's
//   auto: [{ kind, from, folders?, at }]
// one per kind and sender. An answer rule holds only for answers whose files are all in its `folders` (real paths); an
// answer that used no files is covered by any rule. Counts, and what was already asked, are in ~/.telepathy/auto.json
// (mode 600): no words of anyone's, only ids and folders.
//
// A rule never beats what the person lets the team do on the board, nor Code Red being off: whoever asks byItself looks
// at those too (src/answerer.js, and the board itself for a task).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cleanName } from '../plugin/hooks/core.js';
import { isRule, readLocks, writeLocks } from './locks.js';

const YESES = 2; // in a row, before it's asked

export const ruleId = (kind, from) => `${kind}:${from}`;

const within = (dir, folders) => folders.some(f => dir === f || dir.startsWith(f.endsWith('/') ? f : `${f}/`));
const union = (...lists) => [...new Set(lists.flatMap(l => l ?? []))];
/** Whether a rule holds for something that used files in these folders. Folders that couldn't be told (null) never are. */
const covers = (rule, folders) => rule.kind === 'task' || (Array.isArray(folders) && folders.every(f => within(f, rule.folders ?? [])));

// ---------- Counts, and what was asked ----------

const stateFile = home => path.join(home, 'auto.json');
const object = x => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});

/** { yes: { id: { n, folders } }, asks: [{ id, kind, from, folders, at }], asked: { id: { folders, at } } } */
function readState(home) {
  let s = null;
  try {
    s = JSON.parse(fs.readFileSync(stateFile(home), 'utf8'));
  } catch {}
  const asks = (Array.isArray(s?.asks) ? s.asks : []).filter(a => isRule(a) && a.id === ruleId(a.kind, a.from));
  return { version: 1, yes: { ...object(s?.yes) }, asks, asked: { ...object(s?.asked) } };
}
function writeState(home, s) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const f = stateFile(home);
  const tmp = `${f}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, f);
}

// ---------- The rules ----------

/** This laptop's rules, each with its `id`. None from a locks file that isn't trusted. */
export function rules(home) {
  return (readLocks(home).locks.auto ?? []).map(r => ({ ...r, id: ruleId(r.kind, r.from) }));
}

/** Locks to change: never written over a file with a problem, which would lose what the person had in it. */
function locksToChange(home) {
  const { locks, problem } = readLocks(home);
  if (problem) throw new Error(`Nothing changed: ${problem}`);
  return locks;
}

/** Adds a rule, or adds `folders` to the one there. An answer rule with no `folders` given gets every folder the answerer
 * may read now. */
export function addRule(home, { kind, from, folders }) {
  const locks = locksToChange(home);
  const id = ruleId(kind, from);
  const old = (locks.auto ?? []).find(r => ruleId(r.kind, r.from) === id);
  const rule = { kind, from, ...(kind === 'answer' ? { folders: union(old?.folders, folders ?? locks.folders) } : {}), at: Date.now() };
  writeLocks(home, { ...locks, auto: [...(locks.auto ?? []).filter(r => r !== old), rule] });
  const s = readState(home);
  delete s.yes[id];
  s.asked[id] = { folders: union(s.asked[id]?.folders, rule.folders), at: Date.now() };
  s.asks = s.asks.filter(a => a.id !== id || !covers(rule, a.folders));
  writeState(home, s);
  return { ...rule, id };
}

/** Takes a rule away: those wait for the person again, and it isn't offered again for the same. False when there's none. */
export function removeRule(home, id) {
  const locks = locksToChange(home);
  const old = (locks.auto ?? []).find(r => ruleId(r.kind, r.from) === id);
  if (!old) return false;
  writeLocks(home, { ...locks, auto: locks.auto.filter(r => r !== old) });
  const s = readState(home);
  delete s.yes[id];
  s.asked[id] = { folders: union(s.asked[id]?.folders, old.folders), at: Date.now() };
  s.asks = s.asks.filter(a => a.id !== id);
  writeState(home, s);
  return true;
}

// ---------- Counting, and asking once ----------

/**
 * The person said yes to one. Returns null, or, the second time in a row, the ask to put to them:
 * { id, kind, from, folders }. Asked once: after a no or a yes to it, never again, unless later answers used folders it
 * wasn't about.
 */
export function yes(home, { kind, from, folders }) {
  if (kind === 'answer' && !Array.isArray(folders)) return null; // nobody can say what a rule would cover
  const used = kind === 'answer' ? union(folders) : [];
  if (!isRule({ kind, from, folders: used })) return null;
  const id = ruleId(kind, from);
  const s = readState(home);
  if (s.asks.some(a => a.id === id)) return null; // asked already, not answered yet
  const rule = rules(home).find(r => r.id === id);
  const known = union(s.asked[id]?.folders, rule?.folders);
  if ((s.asked[id] || rule) && used.every(f => within(f, known))) return null;
  const n = (Number(s.yes[id]?.n) || 0) + 1;
  const all = union(s.yes[id]?.folders, used);
  if (n < YESES) {
    s.yes[id] = { n, folders: all };
    writeState(home, s);
    return null;
  }
  delete s.yes[id];
  s.asks.push({ id, kind, from, folders: all, at: Date.now() });
  s.asked[id] = { folders: union(known, all), at: Date.now() };
  writeState(home, s);
  return { id, kind, from, folders: all };
}

/** The person changed one, or didn't let it go: the count starts again. */
export function no(home, { kind, from }) {
  const s = readState(home);
  const id = ruleId(kind, from);
  if (!s.yes[id]) return;
  delete s.yes[id];
  writeState(home, s);
}

/** What waits for the person's answer. */
export function asks(home) {
  return readState(home).asks.map(({ id, kind, from, folders }) => ({ id, kind, from, folders: folders ?? [] }));
}

/** Their answer: yes stores the rule, no is never asked again. False when nothing like it was being asked. */
export function answerAsk(home, id, isYes) {
  const ask = asks(home).find(a => a.id === id);
  if (!ask) return false;
  if (isYes === true) addRule(home, ask);
  const s = readState(home);
  s.asks = s.asks.filter(a => a.id !== id);
  writeState(home, s);
  return true;
}

/**
 * Whether this may go by itself, as this laptop's locks say now: mode "send" always, "approve" only with a rule for its
 * sender that covers `folders` (the ones whose files an answer used). { auto: true, rule? } (the rule's id) or
 * { auto: false, why: 'ask-first' }.
 */
export function byItself(home, { kind, from, folders }) {
  const { locks, problem } = readLocks(home);
  if (problem) return { auto: false, why: 'ask-first' }; // the locks can't be trusted, so neither can their mode
  if (locks.mode === 'send') return { auto: true };
  const rule = (locks.auto ?? []).find(r => r.kind === kind && r.from === from);
  return rule && covers(rule, folders) ? { auto: true, rule: ruleId(kind, from) } : { auto: false, why: 'ask-first' };
}

/** The question, as the person reads it. `name` is the teammate's, as the team's list has it. */
export function askWords(ask, name) {
  const who = cleanName(name);
  return ask.kind === 'task'
    ? `For future tasks from ${who}, run them automatically while Code Red is on?`
    : `For future questions from ${who}, answer automatically?`;
}
