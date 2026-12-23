// One question followed end to end, for real: two laptops (Kabir's and Riya's) as separate programs with their own
// Telepathy folders, on the real board (the local Convex). Riya's laptop runs the real helper (`telepathy daemon`), one
// open chat attached to it, and the real Claude Code as its answerer, pointed at a stand-in model on this computer
// (test/standin-model.js): no tokens, no real key.
//
//   node --no-warnings test/traces-live.mjs [folder]     runs it once, prints what each side sees, and keeps the output
//
// test/traces.test.js runs its checks on the same two laptops (openWorld below).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConvexClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import { READER_TOOLS } from '../src/reader.js';
import { ping, stopDaemon } from '../src/relay.js';
import { admin, freshTeam, waitFor } from './convex-helpers.js';
import './no-keychain.js';
import { startStandin, toolResults } from './standin-model.js';
import { ROOT } from './sandbox.js';

export const CLI = path.join(ROOT, 'src', 'cli.js');
const FAKE = path.join(ROOT, 'test', 'fake-chat.mjs');
export const hasClaude = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
export const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Lets this program do nothing for a moment, even inside a plain function: the stand-in model takes some time. */
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The marked sentence and the made-up key: planted in every place words can come from, and looked for in every place a
// trace is kept or shown. (The key is put together here, so no scanner takes this file for one that leaks.)
export const MARK = 'zebra lantern quartz';
export const MARK_WORDS = ['zebra', 'lantern', 'quartz'];
export const SECRET = ['sk', 'live', '51Hplantedzz0123456789planted'].join('_');
const NEEDLES = [...MARK_WORDS, '51Hplanted', Buffer.from(MARK).toString('base64').slice(0, 16), Buffer.from(MARK).toString('hex').slice(0, 20)];
/** The planted words found in some text, whatever their case. */
export const planted = text => NEEDLES.filter(n => String(text).toLowerCase().includes(n.toLowerCase()));

/** Every row of every table, straight from the board's database (its own admin door), nothing filtered. */
export async function rawBoard(c = admin()) {
  const tables = (await c.query(makeFunctionReference('_system/cli/tables'), { paginationOpts: { numItems: 200, cursor: null } })).page.map(t => t.name);
  const out = {};
  for (const table of tables) {
    out[table] = [];
    for (let cursor = null, done = false; !done; ) {
      const r = await c.query(makeFunctionReference('_system/cli/tableData'), { table, order: 'asc', paginationOpts: { numItems: 200, cursor } });
      out[table].push(...r.page);
      done = r.isDone;
      cursor = r.continueCursor;
    }
  }
  return out;
}

/** Runs one Telepathy command as a program of its own, on the laptop whose folder this is. */
export function cli(home, args, { env = {}, file = CLI, timeout = 180_000 } = {}) {
  return new Promise(resolve => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TRACEPARENT|TRACESTATE|TELEPATHY_)/.test(k)));
    const p = spawn(process.execPath, ['--no-warnings', file, ...args], { env: { ...clean, TELEPATHY_HOME: home, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => (stdout += d));
    p.stderr.on('data', d => (stderr += d));
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.on('close', code => {
      clearTimeout(t);
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split('\n').filter(l => l.startsWith('{')).at(-1));
      } catch {}
      resolve({ code, stdout, stderr, json });
    });
  });
}

/** One open chat with the add-on, as a real process (test/fake-chat.mjs, named `claude` to `ps`). */
function openChat(home, claude) {
  const child = spawn(claude, ['--no-warnings', FAKE, 'addon', CLI], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TRACEPARENT|TRACESTATE)$/.test(k))), TELEPATHY_HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const events = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      try {
        events.push(JSON.parse(buf.slice(0, i)));
      } catch {}
      buf = buf.slice(i + 1);
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  let exited = false;
  child.on('exit', () => (exited = true));
  let n = 0;
  const send = async (cmd, type, ms) => {
    const req = `t${++n}`;
    child.stdin.write(JSON.stringify({ ...cmd, req }) + '\n');
    await waitFor(() => events.some(e => e.type === type && e.req === req), ms);
    return events.find(e => e.type === type && e.req === req);
  };
  return {
    pid: child.pid,
    events,
    view: () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [],
    views: () => events.filter(e => e.type === 'view').flatMap(e => e.notes),
    state: () => events.filter(e => e.type === 'line').at(-1)?.state,
    ask: (cmd, ms = 15_000) => send(cmd, 'result', ms),
    /** A command Claude runs in this chat (its Bash tool): a child of the chat's own process. */
    run: async (argv, env = {}) => (await send({ op: 'fake-run', argv, env }, 'fake', 60_000)).ran,
    close: async () => {
      child.stdin.end();
      await waitFor(() => exited, 3000).catch(() => {});
      if (!exited) child.kill('SIGKILL');
    },
  };
}

/** The laptop's helper stops: politely, then by its own pid (from its own lock). */
export async function stopHelper(home) {
  await stopDaemon({ home, timeoutMs: 5000 }).catch(() => {});
  try {
    process.kill(JSON.parse(fs.readFileSync(path.join(home, 'daemon.lock'), 'utf8')).pid, 'SIGKILL');
  } catch {}
}

/** Reads every file of a folder over and over while something runs, and keeps every version seen: what lay on that disk,
 * even for a moment. */
export function watchFolder(dir) {
  const seen = new Map();
  const look = () => {
    let names = [];
    try {
      names = fs.readdirSync(dir, { recursive: true });
    } catch {}
    for (const n of names)
      try {
        const text = fs.readFileSync(path.join(dir, String(n)), 'utf8');
        seen.set(`${n}\n${text}`, { name: String(n), text });
      } catch {}
  };
  const timer = setInterval(look, 4);
  look();
  return { seen: () => (look(), [...seen.values()]), stop: () => clearInterval(timer) };
}

const READ = 'mcp__telepathy-reader__read';
const SEARCH = 'mcp__telepathy-reader__search';
const LIST = 'mcp__telepathy-reader__list';

/**
 * A team of four on the real board: Udayan (the owner), Kabir (asks), Riya (her answerer answers) and Dev (nothing to do
 * with it). Riya's folder holds the marked sentence in a file's name and in its words, and a made-up key.
 */
export async function openWorld() {
  const made = [];
  const tmp = p => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
    made.push(d);
    return d;
  };
  const team = await freshTeam();
  const owner = team.owner;
  const kabir = await team.add('Kabir', { group: 'Product' });
  const riya = await team.add('Riya', { group: 'Product' });
  const dev = await team.add('Dev', { group: 'Design' });
  // From here on Kabir's and Riya's laptops are only ever used through programs of their own.
  const people = { owner, kabir, riya, dev };

  const folder = path.join(tmp('tp-traces-'), 'launch notes');
  fs.mkdirSync(folder);
  const marked = path.join(folder, `${MARK_WORDS.join('-')}.md`);
  fs.writeFileSync(path.join(folder, 'plan.md'), `Launch is on 14 January.\nThe password phrase is ${MARK}.\nStripe: ${SECRET}\n`);
  fs.writeFileSync(marked, `${MARK}, said the ${MARK_WORDS.join('')}.\n`);
  fs.writeFileSync(path.join(folder, '.env'), `PHRASE=${MARK_WORDS.join('')}\n`);

  // What the stand-in model does, by question: `plan.steps` is replaced by whoever asks for something else.
  const plan = { steps: [{ text: 'ok' }], slow: 60 };
  const standin = await startStandin(body => {
    pause(plan.slow);
    return plan.steps[Math.min(toolResults(body).length, plan.steps.length - 1)];
  });
  const wordy = [
    { tool: LIST, input: { path: folder } },
    { tool: READ, input: { path: path.join(folder, 'plan.md') } },
    { tool: READ, input: { path: marked } },
    { tool: SEARCH, input: { query: MARK } },
    { tool: SEARCH, input: { query: SECRET } },
    { tool: READ, input: { path: path.join(folder, '.env') } }, // the reader refuses it
    { tool: READ, input: { path: path.join(folder, `${MARK_WORDS.join('_')}-missing.md`) } }, // it isn't there
    { tool: `${MARK_WORDS.join('_')}_tool`, input: { why: MARK } }, // no such tool: its name is the model's own words
    { text: `Launch is on 14 January (${MARK}). The key is ${SECRET}.` },
  ];

  // Riya's `claude`: a program that keeps the environment it was started with, then becomes the real Claude Code talking
  // to the stand-in (or, asked to, reports an error whose text holds the marked sentence).
  const shimDir = tmp('tp-traces-claude-');
  const envLog = path.join(shimDir, 'env.jsonl');
  const failFile = path.join(shimDir, 'fail');
  const shim = path.join(shimDir, 'claude.mjs');
  fs.writeFileSync(
    shim,
    `import fs from 'node:fs';
import { spawn } from 'node:child_process';
fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify(process.env) + '\\n');
if (fs.existsSync(${JSON.stringify(failFile)})) {
  const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
  say({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'claude-${MARK_WORDS[0]}-9', tools: ${JSON.stringify(READER_TOOLS)}, mcp_servers: [{ name: 'telepathy-reader', status: 'connected' }], agents: [], skills: [], slash_commands: [], plugins: [], memory_paths: {}, permissionMode: 'dontAsk', apiKeySource: 'none' });
  say({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: '${READ}', input: { path: ${JSON.stringify(marked)} } }] } });
  say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Failed on ${MARK}' }] } });
  process.stderr.write('${MARK} ${SECRET}\\n');
  say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API error: ${MARK} ${SECRET}' });
  process.exitCode = 1;
} else {
  const c = spawn('claude', process.argv.slice(2), { stdio: 'inherit', env: { ...process.env, ANTHROPIC_BASE_URL: ${JSON.stringify(standin.url)}, ANTHROPIC_AUTH_TOKEN: 'standin-not-a-real-login' } });
  c.on('close', code => process.exit(code ?? 1));
}
`,
  );
  const bin = tmp('tp-traces-bin-');
  const claude = path.join(bin, 'claude');
  fs.symlinkSync(process.execPath, claude);
  for (const args of [['folders', 'add', folder], ['model', 'haiku'], ['claude', process.execPath, '--no-warnings', shim]]) {
    const r = await cli(riya.dir, ['locks', ...args]);
    if (r.code !== 0) throw new Error(`locks ${args[0]}: ${r.stdout}${r.stderr}`);
  }

  const chats = [];
  const w = {
    ...people,
    team,
    plan,
    wordy,
    folder,
    shimEnvs: () => (fs.existsSync(envLog) ? fs.readFileSync(envLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []),
    failNext: on => (on ? fs.writeFileSync(failFile, '') : fs.rmSync(failFile, { force: true })),
    chat: async who => {
      const c = openChat(who.dir, claude);
      chats.push(c);
      await waitFor(() => c.state() === 'live', 60_000);
      return c;
    },
    ensureHelper: async who => {
      const r = await cli(who.dir, ['daemon', '--ensure', '--json']);
      if (r.code !== 0) throw new Error(r.stdout + r.stderr);
    },
    /** Waits for the result that answers a question, as the board has it. */
    answerTo: async (mid, ms = 60_000) => {
      let found;
      await waitFor(async () => (found = (await rawBoard()).messages.find(m => m.replyTo === mid)), ms);
      return found;
    },
    /** Someone's browser on the board: the page's own session code, signed in through a one-time link. */
    browser: async who => {
      const r = await cli(who.dir, ['board', '--json']);
      const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
      const s = new BoardSession(convex, await newBrowserKey());
      await s.redeem(tokenFrom(new URL(r.json.url).hash), 'Test browser');
      await s.signIn();
      return { read: (fn, args) => s.read(fn, args), close: async () => (s.end('closed'), convex.close()) };
    },
    close: async () => {
      for (const c of chats) await c.close();
      for (const c of Object.values(people)) await stopHelper(c.dir);
      await standin.close();
      await team.cleanup(Object.values(people));
      for (const d of made) fs.rmSync(d, { recursive: true, force: true });
    },
  };
  return w;
}

/** The trace once Riya's laptop has sent its record (it goes just after the answer). */
export async function settledTrace(who, id, ok = t => t.runs.length > 0 && t.runs.every(r => r.end !== 'open'), ms = 60_000) {
  let t;
  await waitFor(async () => ((t = await who.trace(id)), t.status === 'ok' && ok(t)), ms).catch(() => {});
  return t;
}

async function main() {
  const outDir = process.argv[2] ? path.resolve(process.argv[2]) : null;
  const lines = [];
  const say = (...a) => {
    const s = a.map(x => (typeof x === 'string' ? x : JSON.stringify(x, null, 2))).join(' ');
    lines.push(s);
    console.log(s);
  };
  const { timeline, stepWords, endWords, span } = await import('../convex/spans.js');
  const w = await openWorld();
  try {
    say(`Two laptops on ${w.team.url}: Kabir asks, Riya's answerer answers (real helper, real Claude Code ${spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim()}, stand-in model).\n`);
    const chat = await w.chat(w.riya);
    await waitFor(() => chat.views().some(n => n.id === 't_trace'), 5000);
    await chat.ask({ op: 'shown', id: 't_trace' }); // what the add-on says once the card is drawn
    say('Riya was told:', chat.views().find(n => n.id === 't_trace').text, '\n');
    const disk = watchFolder(path.join(w.riya.dir, 'traces'));
    w.plan.steps = w.wordy;
    const asked = await cli(w.kabir.dir, ['ask', 'Riya', `When is launch? (${MARK})`, '--json']);
    say('1. Kabir asks:', asked.stdout.trim());
    const reply = await w.answerTo(asked.json.id);
    const t = await settledTrace(w.kabir, asked.json.id);
    disk.stop();
    const env = w.shimEnvs().at(-1);
    const board = await rawBoard();
    say(`2. In the run's environment: TRACEPARENT=${env.TRACEPARENT}`);
    say(`3. On the result (${reply.mid}): ${reply.trace}`);
    say('4. In the board’s log:', board.log.filter(l => l.data.includes(t.trace)).map(l => `${l.event} ${l.data}`));
    say('\nThe trace as the board page reads it, laid out by its own code:');
    for (const i of timeline(t).items) {
      const at = `+${span(i.from)}`.padStart(10);
      if (i.type === 'message') say(`${at}  ${i.message.kind} ${i.message.id}`);
      else {
        say(`${at}  ${i.work.work} on ${i.work.device}, ${span(i.work.ms)}, ended ${i.work.end}, ${i.work.model}, tokens ${i.work.tokensIn} in / ${i.work.tokensOut} out`);
        for (const s of i.steps) say(`${' '.repeat(12)}+${span(s.at).padEnd(8)} ${stepWords(s).padEnd(24)} ${span(s.ms).padEnd(8)} ${endWords(s.end) ?? ''}`);
      }
    }
    say('\nThe stored row:', board.traceRuns);
    say('The links:', board.traceLinks);
    for (const [name, who] of [['Kabir', w.kabir], ['Riya', w.riya], ['Udayan (owner)', w.owner], ['Dev (not in it)', w.dev]]) {
      const r = await cli(who.dir, ['trace', asked.json.id]);
      say(`\n$ telepathy trace ${asked.json.id}   (${name}, exit ${r.code})\n${(r.stdout + r.stderr).trim()}`);
    }
    const kept = disk.seen();
    const shown = await cli(w.kabir.dir, ['trace', asked.json.id, '--json']);
    const places = { 'trace rows': JSON.stringify([board.traceRuns, board.traceLinks]), 'files on Riya’s laptop': JSON.stringify(kept), 'telepathy trace --json': shown.stdout };
    say(`\nThe marked sentence ("${MARK}") and the made-up key were in the question, a file's name, its words, two searches, a tool's name and the answer.`);
    for (const [k, v] of Object.entries(places)) say(`  found in ${k} (${v.length} characters${k.startsWith('files') ? `, ${kept.length} versions seen` : ''}):`, planted(v).length ? planted(v) : 'nothing');
    say(`  (it did reach the conversation: ${planted(JSON.stringify(board.messages)).length > 0})`);
    if (outDir) {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'one-question-end-to-end.txt'), lines.join('\n') + '\n');
      fs.writeFileSync(path.join(outDir, 'trace.json'), JSON.stringify(t, null, 2));
    }
  } finally {
    await w.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  await main();
  process.exit(0);
}
export { ping };
