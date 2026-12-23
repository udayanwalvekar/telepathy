// `telepathy runs`: whether teammates' tasks run by themselves on this laptop while Code Red is on (src/runner.js), what
// runs now, how the last ones ended, and the one reason when it takes none.
//
//   - Turned on per laptop, by its person. On a Mac that takes their Touch ID, so an agent can't do it with this command or
//     by writing "on" into the settings. One that makes a key and a yes of its own there still could (src/touch-id.js).
//     Linux has no such check. What it means is said before anything changes.
//   - A run gets none of the person's connected tools (MCP servers) but the ones named here (--tools), and the yes covers
//     exactly those.
//   - Everything here works with the board away: the settings and the records are this laptop's own files, and the helper
//     is asked over its socket. With no helper, the files say what they can, and the words say so.
//   - "Stopped" is said only when the helper says the run is gone. Until then it's "stopping".
//   - No words of anyone's are shown: names, times and fixed words only. A name goes through cleanName like everywhere.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanName, localTime } from '../plugin/hooks/core.js';
import { cantSignIn, ccdHere, mayUseUsual, taskLogin } from './claude-login.js';
import { TelepathyError } from './client.js';
import { lastHeard } from './code-red.js';
import { readLocks } from './locks.js';
import { installJob, jobState, removeJob, steadyNode } from './login-job.js';
import { holderAlive } from './proc.js';
import { CLI, ask, ensureDaemon } from './relay.js';
import { ownServers } from './run-claude.js';
import { savedLogin } from './locks.js';
import { AN_HOUR, WHY_NOT, hourOf, readConfig, runRecords, writeConfig } from './runner.js';
import { touchRuns } from './touch-id.js';

const RID = /^r_[0-9a-f]{24}$/;
const LIVE = ['starting', 'running', 'stopping'];
const UNSURE = ['stopping', 'unknown']; // told to stop, and not known to be gone
const STOP_MS = 15_000; // a stop answers once the runs are gone, 12 s at most
const SHOWN = 5; // the last runs a person sees; --json has twenty
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

export const RUNS_USAGE = `Usage: telepathy runs                          is this laptop turned on, what's running, the last runs
       telepathy runs on [--tools <name,…>]    turn this laptop on; with --tools, runs may use those connected tools too
       telepathy runs off                      turn it off, and stop what's running
       telepathy runs pause | resume           take no new tasks for a while; what's running goes on
       telepathy runs stop [<run>]             stop what's running now`;

/** What turning a laptop on means, said before anything happens. `tools`: the connected tools it names, `have`: all of them. */
export const onMeans = (tools = [], have = []) => [
  'You’re turning on this laptop, and only this one. While Code Red is on, tasks your teammates give you run here by themselves, with no chat open.',
  'They run as you, with your access: your files, your commands, your logins. They aren’t walled off from your files.',
  tools.length
    ? `They can also use ${tools.length === 1 ? 'this connected tool' : 'these connected tools'} of yours (MCP servers), signed in as you: ${list(tools.map(cleanName))}. No others.`
    : `They get none of your connected tools (MCP servers), like a signed-in browser or your email.${have.length ? ` You have ${list(have.map(cleanName))}. To let tasks use one, name it: telepathy runs on --tools ${toolWords([have[0]])}` : ''}`,
  'To stop: “telepathy runs off” ends what’s running and takes no more. “telepathy runs pause” only stops new ones. Code Red off stops them on every laptop.',
];
const ON_MEANS_MAC =
  'macOS may show a “Background Items Added” note now. That’s Telepathy’s helper, and the note may call it “node”. Later it may ask once about a folder, like Documents, when a task first needs it.';
const ON_MEANS_LINUX =
  'After this computer restarts, open a chat once: tasks can’t run here until you do. Nothing starts Telepathy’s helper again by itself here, so if it’s killed together with what watches a task, that task goes on until you open a chat. And there’s no Touch ID to ask for, so an agent on this computer could turn this on too.';
const TOUCH = 'Touch ID: a window on this Mac asks for your finger now. It says what you’re agreeing to, so read it first.';

// ---------- In words ----------

const at = localTime;
const clock = ms => new Date(ms).toLocaleTimeString('en-GB', { timeStyle: 'short' });
function lasted(ms) {
  const m = Math.floor(ms / 60_000);
  if (!(m >= 1)) return 'less than a minute';
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = names => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Why no task can sign in here, and what to do. */
const LOGIN = {
  'no-login': 'This laptop has no Claude login a task can use. In a terminal, sign Claude Code in (claude auth login), or save a login just for this (telepathy locks login).',
  'own-command': 'You chose your own command for Claude (telepathy locks claude), and tasks don’t use it. Save a login for them (telepathy locks login), or go back to plain Claude (telepathy locks claude default).',
  'old-claude': 'Claude Code here is too old for a task to use its login. In a terminal, run: claude update',
  'claude-silent': 'Claude Code here didn’t say how it signs in. See what this says in a terminal: claude auth status',
};
/** Why this laptop takes no task now, as the status says it. (WHY_NOT in src/runner.js is the same said on a task's card.) */
const NOTHING = {
  'not-on': () => 'This laptop isn’t turned on, so nothing runs here by itself. Tasks wait as cards. Turn it on: telepathy runs on',
  paused: () => 'You paused it, so no new task starts here. To go on: telepathy runs resume',
  ...Object.fromEntries(Object.entries(LOGIN).map(([code, words]) => [code, () => `Nothing starts by itself. ${words}`])),
  'no-switch': () => 'Your team’s board hasn’t said whether Code Red is on, so nothing starts. It may be out of reach, and Telepathy keeps trying.',
  'code-red-off': () => 'Code Red is off, so nothing starts by itself. Tasks wait as cards.',
  busy: () => 'Two tasks are running, the most at once. The next one starts when one of them ends.',
  limit: s => `${AN_HOUR} tasks started here in the last hour, the most it takes.${s.next_at ? ` The next can start at ${clock(s.next_at)}.` : ''}`,
  'no-helper': s => `Telepathy’s helper isn’t running, so nothing starts. ${s.login_job === 'on' ? 'It starts again by itself within about ten seconds.' : 'It starts when you open a Claude Code chat, or with: telepathy runs on'}`,
  'not-agreed': () => 'You don’t let tasks run by themselves, so nothing starts. To change that: telepathy permissions yes code-red',
  'team-off': () => 'Your team doesn’t let tasks run by themselves, so nothing starts.',
  'not-asked': () => 'You haven’t said yet what you let your team do, so nothing starts. To say it: telepathy permissions',
  'helper-silent': () => 'Telepathy’s helper is running but didn’t answer, so I can’t tell whether a task can start. Try again in a moment.',
};
const nothingWords = (code, s, given) => NOTHING[code]?.(s) ?? given ?? WHY_NOT[code] ?? 'It takes no task right now.';

const STOPPED_BY = {
  'code-red-off': 'Code Red went off',
  cancelled: 'its sender called it off',
  person: 'you stopped it',
  lease: 'it lost touch with your team’s board',
  time: 'it reached two hours, the longest a task may run',
  'helper-stopped': 'Telepathy’s helper stopped',
  'not-agreed': 'you said tasks may not run by themselves',
  'team-off': 'your team doesn’t let tasks run by themselves',
  'not-sent': 'what it found couldn’t be sent',
};
/** How a run ended, or where it is, in a few words. */
export function runWords(r) {
  const why = STOPPED_BY[r.why];
  switch (r.state) {
    case 'done':
      return 'done';
    case 'blocked':
      return 'got stuck, and its sender has the reason';
    case 'failed':
      return 'didn’t finish, and its sender knows';
    case 'stopped':
      return `stopped before it finished${why ? `: ${why}` : ''}`;
    case 'unknown':
      return `not sure how it ended${why ? `: ${why}` : ''}`;
    case 'not-started':
      return `didn’t start${{ 'cannot-start': ': Claude couldn’t be started here', 'login-ended': ': this laptop’s own Claude login has stopped working', 'no-login': ': this laptop had no Claude login it could use', 'claude-silent': ': Claude Code didn’t get going', 'used-up': ': your Claude account had no usage left', 'no-room': ': ccd couldn’t give it a Claude account with room' }[r.why] ?? ''}`;
    case 'stopping':
      return 'stopping';
    default:
      return 'running';
  }
}
const first = s => s.replace(/^./u, x => x.toUpperCase());
const whose = r => (r.mine ? 'your own task' : `${cleanName(r.from_name)}’s task`);

// ---------- Where it stands ----------

/** The helper's answer, or null: none runs, it didn't answer in time, or it's from before runs. */
async function helperRuns(home, what, { rid, ms = 3000 } = {}) {
  const r = await ask(home, { op: 'runs', do: what, ...(rid ? { rid } : {}) }, ms);
  return r?.type === 'runs' && r.ok === true ? r : null;
}

/** Whether a helper's process is there at all, answering or not. */
const helperAlive = home => holderAlive(readJson(path.join(home, 'daemon.lock')));

/** Why a task here would have no Claude login, a LOGIN code, or null when it would: the one saved for it, else the person's
 * ccd accounts (src/ccd.js), else this laptop's Claude Code login. */
function loginProblem(home, { userHome = os.homedir(), path: PATH } = {}) {
  if (savedLogin(home)) return null;
  const { locks } = readLocks(home);
  const env = { ...process.env, HOME: userHome, PATH: PATH ?? process.env.PATH };
  if (ccdHere(locks, env)) return null;
  return mayUseUsual(locks, env) ? cantSignIn(taskLogin(['claude'], env)) : 'own-command';
}

/** What this laptop's own files say when the helper doesn't. */
function fromDisk(home, now, userHome) {
  const c = readConfig(home);
  const hour = hourOf(runRecords(home), now);
  const heard = lastHeard({ dir: home, identity: readJson(path.join(home, 'identity.json')) });
  const code = !c.on ? 'not-on' : c.paused ? 'paused' : (loginProblem(home, { userHome, path: c.path }) ?? (helperAlive(home) ? 'helper-silent' : 'no-helper'));
  return { on: c.on, paused: c.paused, code_red: 'unknown', heard, running: [], waiting: 0, starts_left: hour.left, next_at: hour.next_at, why_not: { code } };
}

/** Whether this laptop's locks say the person approves things first. Locks that can't be trusted say so too. */
const asksFirst = home => {
  const { locks, problem } = readLocks(home);
  return !!problem || locks.mode !== 'send';
};

/** Everything `telepathy runs` knows: the helper's word when it answers, this laptop's files when it doesn't. */
export async function runsState(home, { userHome = os.homedir(), now = Date.now(), helper } = {}) {
  const said = helper ?? (await helperRuns(home, 'status'));
  const s = said ?? fromDisk(home, now, userHome);
  const me = readJson(path.join(home, 'identity.json'))?.pid ?? null;
  const records = runRecords(home);
  const from = new Map(records.map(r => [r.rid, r.from]));
  const shape = r => ({
    rid: r.rid,
    mid: r.mid,
    from_name: cleanName(r.from_name),
    ...(me && (r.from ?? from.get(r.rid)) === me ? { mine: true } : {}),
    state: r.state,
    started_at: r.started_at ?? null,
  });
  // A run the files call live and the helper doesn't name: one from before it started, which it's ending now. With no
  // helper, how it ended isn't known yet.
  const named = new Set(s.running.map(r => r.rid));
  const others = records.filter(r => LIVE.includes(r.state) && !named.has(r.rid)).map(r => (said ? r : { ...r, state: 'unknown' }));
  const running = [...s.running, ...others].map(shape);
  const live = new Set(running.map(r => r.rid));
  const last = records
    .filter(r => !live.has(r.rid) && !LIVE.includes(r.state) && !(r.state === 'not-started' && !['cannot-start', 'login-ended', 'no-login', 'claude-silent', 'used-up', 'no-room'].includes(r.why)))
    .slice(0, 20)
    .map(r => ({ ...shape(r), why: r.why ?? null, ended_at: r.ended_at ?? null, words: runWords(r) }));
  const job = s.on ? jobState({ home, userHome }) : null;
  const { tools } = readConfig(home);
  const out = {
    on: s.on,
    paused: s.paused,
    tools: s.on ? tools : [],
    code_red: s.code_red,
    ...(said || !s.heard ? {} : { code_red_last_heard: s.heard.on ? 'on' : 'off' }),
    helper: !!said,
    asks_first: asksFirst(home), // a teammate's task waits for this person's yes, unless they made a rule for them (src/auto.js)
    running,
    waiting: Math.max(0, s.waiting ?? 0),
    starts_left: s.starts_left,
    next_at: s.next_at ?? null,
    last,
    login_job: !job?.supported ? null : !job.installed || job.loaded === false ? 'missing' : job.missing ? 'broken' : 'on',
  };
  const code = s.why_not?.code ?? null;
  out.why_not = code ? { code, words: nothingWords(code, out, s.why_not.words) } : null;
  return out;
}

const ASKS_FIRST = 'You chose to approve things first, so a teammate’s task waits for your yes. To let one teammate’s start by themselves: telepathy permissions auto on <name> --kind task';

/** The status in a line or two: on or off, and the one reason when it takes nothing. */
export function standWords(s) {
  if (!s.on) return s.why_not?.words ?? nothingWords('not-on', s);
  const red = s.code_red === 'on' ? 'Code Red is on.' : null; // off, or not known, is the reason itself
  return ['This laptop is turned on.', red, s.why_not ? s.why_not.words : s.asks_first ? ASKS_FIRST : 'The next task a teammate gives you starts here by itself.'].filter(Boolean).join(' ');
}

/** The whole status, as a person reads it. */
export function runsText(s, now = Date.now()) {
  const lines = [standWords(s)];
  if (!s.helper) {
    if (!['no-helper', 'helper-silent'].includes(s.why_not?.code)) lines.push('Telepathy’s helper isn’t running right now, so this is from this laptop’s own records.');
    if (s.code_red_last_heard) lines.push(`Code Red was ${s.code_red_last_heard} when this laptop last heard.`);
  }
  if (s.login_job === 'missing' || s.login_job === 'broken') lines.push('After a restart, tasks can’t run here until you open a chat: the login job isn’t in place. Put it back: ' + onAgain(s.tools));
  if (s.tools?.length) lines.push(`Tasks here can use ${s.tools.length === 1 ? 'this connected tool' : 'these connected tools'} of yours: ${list(s.tools.map(cleanName))}.`);
  if (s.running.length) {
    lines.push('', s.helper ? 'Running now:' : 'Was running when the helper stopped:');
    for (const r of s.running) lines.push(`  ${r.rid}  ${whose(r)}, ${s.helper ? `${r.state === 'stopping' ? 'stopping, ' : ''}${lasted(now - r.started_at)} so far` : `started ${at(r.started_at)}`}`);
  }
  if (s.waiting) lines.push(`${count(s.waiting, 'more task')} ${s.waiting === 1 ? 'waits its turn' : 'wait their turn'}.`);
  if (s.last.length) {
    lines.push('', 'Last runs:');
    for (const r of s.last.slice(0, SHOWN)) lines.push(`  ${at(r.started_at)}  ${whose(r)}: ${r.words}${r.state === 'done' && r.ended_at ? `, in ${lasted(r.ended_at - r.started_at)}` : ''}`);
  } else if (s.on && !s.running.length) lines.push('Nothing has run here in the last week.');
  return lines.join('\n');
}

// ---------- Turning it on and off ----------

/** The person's PATH without folders only one chat has: what Claude Code, Codex or npx put there for themselves, and
 * anything that isn't a full path. A run needs the folders a terminal of theirs has. */
export function keptPath(PATH, { userHome = os.homedir(), claudeDir = process.env.CLAUDE_CONFIG_DIR } = {}) {
  const claude = [path.join(userHome, '.claude'), ...(claudeDir ? [path.resolve(claudeDir)] : [])];
  const inside = (d, dir) => d === dir || d.startsWith(dir + path.sep);
  const chatOnly = d =>
    claude.some(c => inside(d, c) && !inside(d, path.join(c, 'local'))) || // Claude Code itself may live in ~/.claude/local
    inside(d, path.join(userHome, '.codex', 'tmp')) ||
    /\/(node_modules|_npx)(\/|$)|node-gyp-bin|\/tmp\/claude-/.test(d);
  const kept = String(PATH ?? '')
    .split(path.delimiter)
    .filter(d => path.isAbsolute(d) && !chatOnly(d));
  return [...new Set([...kept, '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(path.delimiter);
}

/** Tool names as they're typed after --tools, and the command that puts back what's there. */
const toolWords = tools => (tools.some(t => /[^\w,.@/-]/.test(t)) ? `"${tools.join(',')}"` : tools.join(','));
const onAgain = tools => `telepathy runs on${tools?.length ? ` --tools ${toolWords(tools)}` : ''}`;

/**
 * Turns this laptop on, with these connected tools of the person's (`tools`, by name; none unless named). `before(named,
 * have)` is called once it's sure to go ahead and before anything changes: the caller says there what it means. On a Mac their
 * Touch ID follows (`onAsk()` right before its window), unless it's on already with these same tools: then this only puts
 * its job and its PATH right. { ok: true, changed, state, job, helper } or { ok: false, code, words } with nothing changed.
 */
export async function turnOn(home, { tools = [], path: PATH = process.env.PATH, userHome = os.homedir(), cli = CLI, node, platform = process.platform, before, onAsk, settleMs = 5000 } = {}) {
  const did = readJson(path.join(home, 'identity.json'))?.did;
  if (!did)
    return { ok: false, code: 'not-joined', words: 'This laptop hasn’t joined a team yet. Paste your invite line into your Claude first, then turn it on. Nothing changed.' };
  const problem = loginProblem(home, { userHome, path: PATH });
  if (problem) return { ok: false, code: 'no-login', words: `${LOGIN[problem]}\nThen: telepathy runs on\nNothing changed.` };
  const have = Object.keys(ownServers(userHome));
  const named = [...new Set(tools)].sort();
  const unknown = named.filter(t => !have.includes(t));
  if (unknown.length)
    return { ok: false, code: 'no-tool', words: `You have no connected tool called ${list(unknown.map(t => `“${cleanName(t)}”`))} in your Claude. ${have.length ? `You have ${list(have.map(cleanName))}.` : 'You have none.'} Nothing changed.` };
  before?.(named, have);
  const was = readConfig(home, { platform });
  const same = was.on && JSON.stringify(was.tools) === JSON.stringify(named);
  let yes = same ? was.yes : null;
  if (!same && platform === 'darwin')
    try {
      yes = await touchRuns(home, { did, tools: named }, onAsk);
    } catch (e) {
      if (!(e instanceof TelepathyError)) throw e;
      return { ok: false, code: e.code, words: e.message };
    }
  const kept = keptPath(PATH, { userHome });
  writeConfig(home, { on: true, paused: false, tools: named, yes, path: kept, at: Date.now() });
  const job = await installJob({ home, userHome, cli, node: node ?? steadyNode(process.execPath, kept), path: kept, platform });
  const up = await ensureDaemon({ home, cli, env: { ...process.env, PATH: kept } });
  let helper = up.ok ? await helperRuns(home, up.started ? 'status' : 'reload') : null;
  // One that just started hasn't heard the switch yet: a moment for the board's first word.
  const until = Date.now() + settleMs;
  while (helper?.why_not?.code === 'no-switch' && Date.now() < until) {
    await sleep(150);
    helper = await helperRuns(home, 'status');
  }
  return { ok: true, changed: !same || was.paused, job, helper: up.ok ? { ok: true } : { ok: false, why: up.error }, state: await runsState(home, { userHome, helper }) };
}

/**
 * Ends runs and follows them until the helper says each is gone, or `waitMs` is over. Resolves the runs it was about:
 * { rid, from_name, mine?, state }, state 'stopped', 'stopping', 'unknown', or how one that had just ended did.
 * `began(runs)` hears which ones, first. With no helper and a run on disk with no end, one is started: it ends what's left.
 */
export async function endRuns(home, { rid, waitMs = STOP_MS, began, cli = CLI } = {}) {
  const until = Date.now() + waitMs;
  const now = await runsState(home);
  const mine = now.running.filter(r => !rid || r.rid === rid);
  if (!mine.length) return [];
  began?.(mine);
  if (!now.helper && !helperAlive(home)) await ensureDaemon({ home, cli });
  let said = await helperRuns(home, 'stop', { rid, ms: Math.max(1000, until - Date.now()) });
  const gone = new Set(said?.stopped);
  const where = r => {
    if (gone.has(r.rid)) return 'stopped';
    const rec = runRecords(home).find(x => x.rid === r.rid);
    if (rec && !LIVE.includes(rec.state)) return rec.state; // written by the helper once it's over
    return rec || !said || said.running.some(x => x.rid === r.rid) ? 'stopping' : 'unknown';
  };
  while (mine.some(r => where(r) === 'stopping') && Date.now() < until) {
    await sleep(200);
    said = await helperRuns(home, 'status');
  }
  return mine.map(r => ({ ...r, state: where(r) }));
}

/** Takes no more, ends what runs, removes the login job. { ok, changed, runs, job }: ok once every run is known gone. */
export async function turnOff(home, { userHome = os.homedir(), platform = process.platform, waitMs, began, cli } = {}) {
  const was = readConfig(home);
  if (was.on) writeConfig(home, { on: false, paused: false, tools: [], yes: null, at: Date.now() });
  // The file is what counts: a helper that can't be told now reads it within a second.
  const runs = await endRuns(home, { waitMs, began, cli });
  await helperRuns(home, 'reload');
  const job = await removeJob({ home, userHome, platform });
  return { ok: !runs.some(r => UNSURE.includes(r.state)), changed: was.on, runs, job };
}

/** What became of the runs a stop was about, in plain words. */
function endedWords(runs) {
  const of = state => runs.filter(r => r.state === state);
  const names = rs => list(rs.map(whose));
  const out = [];
  if (of('stopped').length) out.push(`Stopped ${names(of('stopped'))}, and what ${of('stopped').length === 1 ? 'it' : 'they'} started here.`);
  if (of('stopping').length) out.push(`Still stopping ${names(of('stopping'))}. Look again in a moment: telepathy runs`);
  if (of('unknown').length) out.push(`Not sure about ${names(of('unknown'))}. Something ${of('unknown').length === 1 ? 'it' : 'they'} started may still be running.`);
  for (const r of runs) if (!UNSURE.includes(r.state) && r.state !== 'stopped') out.push(`${first(whose(r))} had just ended: ${runWords(r)}.`);
  return out.join('\n');
}

const jobTrouble = job => (job.ok || !job.why ? null : job.why);

// ---------- telepathy runs ----------

/** `telepathy runs ...`. `tools`: what came after --tools (undefined: it wasn't there). `out(obj, words)` answers,
 * `fail(message, code)` refuses and ends. */
export async function runsCommand(pos, { home, out, fail, json, tools, userHome = os.homedir(), platform = process.platform, cli = CLI, waitMs }) {
  const [what, id] = pos;
  const say = words => !json && console.log(words);
  const verbs = ['on', 'off', 'pause', 'resume', 'stop'];
  if (what !== undefined && (!verbs.includes(what) || pos.length > (what === 'stop' ? 2 : 1))) return fail(`${RUNS_USAGE}\nNothing changed.`, 'usage');
  const named = tools?.split(',').map(t => t.trim()).filter(Boolean);
  if (named && (what !== 'on' || !named.length)) return fail(`${RUNS_USAGE}\nNothing changed.`, 'usage');

  if (what === undefined) {
    const s = await runsState(home, { userHome });
    return out({ ...s, words: standWords(s) }, () => runsText(s));
  }

  if (what === 'on') {
    let means;
    const before = (these, have) => {
      means = [...onMeans(these, have), ...(asksFirst(home) ? [ASKS_FIRST] : []), platform === 'darwin' ? ON_MEANS_MAC : ON_MEANS_LINUX];
      say(`${means.join('\n')}\n`);
    };
    const r = await turnOn(home, { tools: named, userHome, platform, cli, before, onAsk: () => say(`${TOUCH}\n`) });
    if (!r.ok) return fail(r.words, r.code);
    const trouble = [
      r.helper.ok ? null : `Telepathy’s helper didn’t start, so nothing can run yet. ${r.helper.why}`,
      jobTrouble(r.job) ? `Its login job isn’t in place: ${jobTrouble(r.job)}. After a restart, tasks can’t run here until you open a chat.` : null,
    ].filter(Boolean);
    const words = [`${r.changed ? 'Done' : 'It was on already'}. ${standWords(r.state)}`, ...trouble].join('\n');
    if (!r.helper.ok) process.exitCode = 1;
    return out({ ok: r.helper.ok, ...r.state, changed: r.changed, means, words }, words);
  }

  const began = runs => say(`Stopping ${list(runs.map(whose))}…`);
  if (what === 'off') {
    const r = await turnOff(home, { userHome, platform, cli, began, waitMs });
    const words = [
      r.changed ? 'This laptop is off. It takes no more tasks: they wait as cards.' : 'This laptop wasn’t turned on.',
      endedWords(r.runs),
      jobTrouble(r.job) ? `Its login job is still there: ${jobTrouble(r.job)}. It only starts Telepathy’s helper, which runs no task now.` : null,
    ]
      .filter(Boolean)
      .join('\n');
    if (!r.ok) process.exitCode = 1;
    return out({ ok: r.ok, on: false, changed: r.changed, runs: r.runs, login_job: r.job.supported ? (r.job.ok ? null : 'on') : null, words }, words);
  }

  if (what === 'pause' || what === 'resume') {
    const c = readConfig(home);
    if (!c.on) return fail('This laptop isn’t turned on, so it takes no tasks. Nothing changed. Turn it on: telepathy runs on', 'not-on');
    const paused = what === 'pause';
    if (c.paused !== paused) writeConfig(home, { paused });
    const helper = await helperRuns(home, 'reload');
    const s = await runsState(home, { userHome, helper });
    const going = s.running.length && s.helper ? ` ${first(list(s.running.map(whose)))} ${s.running.length === 1 ? 'goes' : 'go'} on. To stop ${s.running.length === 1 ? 'it' : 'them'} too: telepathy runs stop` : '';
    const words = paused ? `${c.paused ? 'It was paused already' : 'Paused'}: no new task starts here until you say “telepathy runs resume”.${going}` : `${c.paused ? 'Going again' : 'It wasn’t paused'}. ${standWords(s)}`;
    return out({ ok: true, ...s, changed: c.paused !== paused, words }, words);
  }

  // stop [<run>]
  if (id !== undefined && !RID.test(id)) return fail('Give the run’s id (r_…) as “telepathy runs” shows it, or no id to stop them all. Nothing changed.', 'bad-request');
  const runs = await endRuns(home, { rid: id, cli, began, waitMs });
  if (!runs.length) {
    const rec = id && runRecords(home).find(r => r.rid === id);
    if (id && !rec) return fail('No run with that id on this laptop. Nothing changed.', 'not-found');
    const words = rec ? `That one isn’t running: ${runWords(rec)}.` : 'Nothing is running here.';
    return out({ ok: true, runs: [], words }, words);
  }
  const c = readConfig(home);
  const ok = !runs.some(r => UNSURE.includes(r.state));
  const words = [endedWords(runs), c.on && !c.paused ? 'This laptop still takes new tasks. To take none: telepathy runs pause, or telepathy runs off' : null].filter(Boolean).join('\n');
  if (!ok) process.exitCode = 1;
  return out({ ok, runs, words }, words);
}
