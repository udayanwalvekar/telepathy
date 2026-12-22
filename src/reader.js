// The answerer's only way to read anything: a tiny MCP server with three tools, list, read and search. Every path is
// checked by this code, never by the AI:
//   - a path that uses ".." is refused outright;
//   - a path is matched against the never-read list before anything on disk is touched, so a password file is never
//     opened, not even looked at;
//   - then it is resolved to its real location (symlinks followed), and refused unless that real place is inside one
//     of the allowed folders and also clear of the never-read list;
//   - only plain files are opened, without following a link at the last step, and checked to be the file resolved.
// What it returns is scrubbed of keys, tokens and card numbers before Claude sees it. Every call, allowed or refused,
// is written to the person's log. Started by the answerer for one run: node src/reader.js <run config.json>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { neverRead } from './locks.js';
import { scrub } from './scrub.js';

export const SERVER = 'telepathy-reader';
export const TOOL_NAMES = ['list', 'read', 'search'];
export const READER_TOOLS = TOOL_NAMES.map(t => `mcp__${SERVER}__${t}`);

const MAX_FILE = 2 * 1024 * 1024; // larger files are refused
const MAX_LINES = 400; // lines per read, unless asked for fewer
const MAX_SEARCH_FILES = 5000;
const MAX_SEARCH_FILE = 1024 * 1024;
const MAX_HITS = 50;

const WHY = {
  'bad-path': 'That isn’t a path.',
  'dot-dot': 'Paths may not use "..". Use the full path of a file inside the allowed folders.',
  'never-read': 'Locked: this file is on the never-read list (passwords, keys, .env, SSH, cloud logins, browser profiles, keychains). It was not opened.',
  outside: 'Locked: that is outside the folders you may read.',
  'not-found': 'Nothing at that path.',
  'not-a-file': 'That isn’t a plain file.',
  'not-a-folder': 'That isn’t a folder.',
  'too-big': 'That file is too big to read here.',
  'not-text': 'That isn’t a text file.',
  limit: 'Locked: this answer has used all the reads it’s allowed.',
};

/** Checks paths against the allowed folders and the never-read list. `fsx` is node:fs unless a test watches it. */
export class Guard {
  constructor({ folders, never_read = [], fsx = fs, home = os.homedir() }) {
    this.folders = folders.map(f => path.resolve(f));
    this.extra = never_read;
    this.fsx = fsx;
    this.home = home;
  }

  inside(p) {
    return this.folders.find(f => p === f || p.startsWith(f.endsWith('/') ? f : f + '/')) ?? null;
  }

  /** { ok: true, real, folder } or { ok: false, why, pattern? }. */
  resolve(requested) {
    if (typeof requested !== 'string' || !requested.trim() || requested.length > 4096 || requested.includes('\0'))
      return { ok: false, why: 'bad-path' };
    if (requested.split(/[\\/]+/).includes('..')) return { ok: false, why: 'dot-dot' };
    let p = requested.trim().replace(/^~(?=$|\/)/, this.home);
    if (!path.isAbsolute(p)) {
      if (!this.folders.length) return { ok: false, why: 'outside' };
      p = path.join(this.folders[0], p);
    }
    const lexical = path.resolve(p);
    // Before the disk is touched at all.
    let pattern = neverRead(lexical, this.extra);
    if (pattern) return { ok: false, why: 'never-read', pattern };
    if (!this.inside(lexical)) return { ok: false, why: 'outside' };
    let real;
    try {
      real = this.fsx.realpathSync.native(lexical);
    } catch {
      return { ok: false, why: 'not-found' };
    }
    // A shortcut (symlink) can lead somewhere else: what counts is where it really is.
    pattern = neverRead(real, this.extra);
    if (pattern) return { ok: false, why: 'never-read', pattern, real };
    const folder = this.inside(real);
    if (!folder) return { ok: false, why: 'outside', real };
    return { ok: true, real, folder };
  }

  /** A path as the answer shows it: the allowed folder's name, then the path inside it. */
  shown(real) {
    const folder = this.inside(real);
    return folder ? path.join(path.basename(folder), path.relative(folder, real)) : path.basename(real);
  }

  /** Opens a resolved plain file without following a link, and checks it is the file that was resolved. */
  readFile(r) {
    const { fsx } = this;
    const before = fsx.statSync(r.real);
    if (!before.isFile()) return { ok: false, why: 'not-a-file' };
    if (before.size > MAX_FILE) return { ok: false, why: 'too-big' };
    const fd = fsx.openSync(r.real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fsx.fstatSync(fd);
      if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev) return { ok: false, why: 'not-a-file' };
      const buf = Buffer.alloc(Math.min(st.size, MAX_FILE));
      let n = 0;
      while (n < buf.length) {
        const got = fsx.readSync(fd, buf, n, buf.length - n, n);
        if (!got) break;
        n += got;
      }
      const data = buf.subarray(0, n);
      if (data.subarray(0, 8192).includes(0)) return { ok: false, why: 'not-text' };
      return { ok: true, text: data.toString('utf8') };
    } finally {
      fsx.closeSync(fd);
    }
  }
}

/** The three tools, each returning { text, error?, log }. `log` is what goes in the person's log. */
export function makeTools(guard) {
  const refuse = (r, requested) => ({
    error: true,
    text: WHY[r.why] ?? 'Refused.',
    log: { path: requested, ok: false, why: r.why, ...(r.pattern ? { pattern: r.pattern } : {}), ...(r.real ? { real: r.real } : {}) },
  });

  const list = ({ path: requested } = {}) => {
    if (requested === undefined || requested === '' || requested === '/') {
      return { text: `Folders you may read:\n${guard.folders.join('\n')}`, log: { path: '', ok: true } };
    }
    const r = guard.resolve(requested);
    if (!r.ok) return refuse(r, requested);
    let entries;
    try {
      if (!guard.fsx.statSync(r.real).isDirectory()) return refuse({ why: 'not-a-folder' }, requested);
      entries = guard.fsx.readdirSync(r.real, { withFileTypes: true });
    } catch {
      return refuse({ why: 'not-found' }, requested);
    }
    const out = [];
    let hidden = 0;
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(r.real, e.name);
      if (neverRead(full, guard.extra)) {
        hidden++;
        continue;
      }
      if (e.isSymbolicLink()) {
        const t = guard.resolve(full);
        if (!t.ok) {
          hidden++;
          continue;
        }
      }
      out.push(e.isDirectory() ? `${e.name}/` : e.name);
    }
    return {
      text: `${r.real}\n${out.join('\n') || '(empty)'}${hidden ? '\n(some entries are locked and not shown)' : ''}`,
      log: { path: requested, real: r.real, ok: true, hidden },
    };
  };

  const read = ({ path: requested, offset, limit } = {}) => {
    const r = guard.resolve(requested);
    if (!r.ok) return refuse(r, requested);
    let f;
    try {
      f = guard.readFile(r);
    } catch {
      return refuse({ why: 'not-found' }, requested);
    }
    if (!f.ok) return refuse({ why: f.why, real: r.real }, requested);
    // The whole file is scrubbed first, then the lines are cut: a read starting inside a private key still finds it.
    const clean = scrub(f.text, { keepLines: true }).text;
    const lines = clean.split('\n');
    const from = Math.max(1, Number.isInteger(offset) ? offset : 1);
    const count = Math.min(MAX_LINES, Math.max(1, Number.isInteger(limit) ? limit : MAX_LINES));
    const part = lines.slice(from - 1, from - 1 + count).join('\n');
    const removed = (part.match(/\[removed: /g) ?? []).length;
    const to = Math.min(lines.length, from - 1 + count);
    return {
      text: `${r.real} (lines ${from}-${to} of ${lines.length})${removed ? ` · ${removed} secret${removed === 1 ? '' : 's'} removed before you saw it` : ''}\n${part}`,
      log: { path: requested, real: r.real, ok: true, used: guard.shown(r.real), bytes: Buffer.byteLength(part), removed },
    };
  };

  const search = ({ query, path: requested } = {}) => {
    const q = String(query ?? '').toLowerCase();
    if (q.length < 2 || q.length > 200) return { error: true, text: 'Search for 2 to 200 characters.', log: { query, ok: false, why: 'bad-query' } };
    let roots = guard.folders;
    if (requested) {
      const r = guard.resolve(requested);
      if (!r.ok) return refuse(r, requested);
      roots = [r.real];
    }
    const hits = [];
    const used = new Set();
    let files = 0;
    const walk = (dir, depth) => {
      if (depth > 12 || hits.length >= MAX_HITS || files >= MAX_SEARCH_FILES) return;
      let entries;
      try {
        entries = guard.fsx.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (hits.length >= MAX_HITS || files >= MAX_SEARCH_FILES) return;
        const full = path.join(dir, e.name);
        if (e.isSymbolicLink() || neverRead(full, guard.extra)) continue; // links are never followed here
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.isFile()) {
          files++;
          const r = guard.resolve(full);
          if (!r.ok) continue;
          let f;
          try {
            if (guard.fsx.statSync(r.real).size > MAX_SEARCH_FILE) continue;
            f = guard.readFile(r);
          } catch {
            continue;
          }
          if (!f.ok) continue;
          // Matched against the scrubbed file only: a search can't tell which letters a removed secret starts with.
          scrub(f.text, { keepLines: true })
            .text.split('\n')
            .forEach((line, i) => {
              if (hits.length < MAX_HITS && line.toLowerCase().includes(q)) {
                hits.push(`${r.real}:${i + 1}: ${line.trim().slice(0, 200)}`);
                used.add(guard.shown(r.real));
              }
            });
        }
      }
    };
    for (const root of roots) walk(root, 0);
    return {
      text: hits.length ? hits.join('\n') : `Nothing found for "${query}".`,
      log: { query, path: requested ?? '', ...(requested ? { real: roots[0] } : {}), ok: true, hits: hits.length, used: [...used] },
    };
  };

  return { list, read, search };
}

const TOOL_LIST = [
  {
    name: 'list',
    description: 'List what is in one of the folders you may read. With no path, lists the folders themselves.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Full path of a folder' } } },
  },
  {
    name: 'read',
    description:
      'Read a text file inside the folders you may read. Use full paths as list shows them. Locked files (passwords, keys, .env, SSH, cloud logins) are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Full path of the file' },
        offset: { type: 'integer', description: 'First line to read, from 1' },
        limit: { type: 'integer', description: 'How many lines, up to 400' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search',
    description: 'Find lines containing some text (not case sensitive) in the folders you may read, or in one folder of them.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, path: { type: 'string', description: 'Full path of a folder to search in' } },
      required: ['query'],
    },
  },
];

/** Runs the MCP server on stdio for one answer. */
export function serve(config, { input = process.stdin, output = process.stdout } = {}) {
  const guard = new Guard({ folders: config.folders, never_read: config.never_read ?? [] });
  const tools = makeTools(guard);
  const maxCalls = config.max_calls ?? 60;
  let calls = 0;
  const log = entry => {
    if (!config.log) return;
    fs.appendFileSync(config.log, JSON.stringify({ at: Date.now(), run: config.run, ...entry }) + '\n', { mode: 0o600 });
  };
  const reply = (id, result, error) =>
    output.write(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n');
  const rl = readline.createInterface({ input });
  rl.on('line', raw => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.id === undefined || m.id === null) return; // notifications
    if (m.method === 'initialize')
      return reply(m.id, {
        protocolVersion: m.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: SERVER, version: '0.1.0' },
      });
    if (m.method === 'ping') return reply(m.id, {});
    if (m.method === 'tools/list') return reply(m.id, { tools: TOOL_LIST });
    if (m.method === 'tools/call') {
      const name = m.params?.name;
      const args = m.params?.arguments ?? {};
      let out;
      if (!tools[name]) out = { error: true, text: `No tool called ${name}`, log: { ok: false, why: 'no-tool' } };
      else if (++calls > maxCalls) out = { error: true, text: WHY.limit, log: { ok: false, why: 'limit' } };
      else {
        try {
          out = tools[name](args);
        } catch (e) {
          out = { error: true, text: 'That read failed.', log: { ok: false, why: 'error', error: String(e?.message ?? e).slice(0, 200) } };
        }
      }
      log({ tool: name, ...out.log });
      return reply(m.id, { content: [{ type: 'text', text: out.text }], isError: !!out.error });
    }
    reply(m.id, null, { code: -32601, message: `Unknown method ${m.method}` });
  });
  return rl;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  serve(config);
}
