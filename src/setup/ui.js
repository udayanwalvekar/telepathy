// How setup and join talk to a person. Three ways, for every question:
//   1. a picker in a terminal someone is watching (arrows or j/k, Enter, the row's number, Esc)
//   2. flags or --json for an agent (the answer is given up front, or the run ends saying exactly what it needs)
//   3. a clear one-line ask when there's neither (plain lines, no colours, no waiting)
// The look is the house look (ccd's picker): teal for selected and done, sky for commands, amber for what to fix.
import fs from 'node:fs';
import os from 'node:os';
import tty from 'node:tty';

const STOPS = [
  [45, 212, 191],
  [56, 189, 248],
  [167, 139, 250],
  [244, 114, 182],
  [251, 113, 133],
];
const AMBER = [251, 191, 36];
const ESC = '\x1b[';
/** A path with the home folder written as ~. */
export const tilde = p =>
  os.homedir() && String(p).startsWith(os.homedir()) ? '~' + String(p).slice(os.homedir().length) : String(p);
const strip = s => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

/** An answer this run doesn't have and can't ask for: the run ends and says how to give it. */
export class Need extends Error {
  constructor(q) {
    super(q.question);
    this.need = q;
  }
}
/** The person stopped the run (Ctrl-C or Esc at a question). */
export class Stopped extends Error {}

function colourCode(c, truecolor) {
  if (truecolor) return `38;2;${c[0]};${c[1]};${c[2]}`;
  return `38;5;${16 + 36 * Math.round(c[0] / 51) + 6 * Math.round(c[1] / 51) + Math.round(c[2] / 51)}`;
}

function openTty() {
  try {
    const fd = fs.openSync('/dev/tty', 'r');
    return fd;
  } catch {
    return null;
  }
}

export class UI {
  /**
   * json:  an agent wants one JSON result on stdout; everything for people goes to stderr.
   * plain: never draw or ask (TELEPATHY_PLAIN=1 does the same).
   */
  constructor({ json = false, plain = false, out = process.stdout, err = process.stderr, idleMs = 60_000 } = {}) {
    this.json = json;
    this.out = out;
    this.err = err;
    this.idleMs = idleMs;
    // A screen only when someone is watching: stdout is a terminal and the terminal itself opens.
    const watched = !json && !plain && !process.env.TELEPATHY_PLAIN && !!out.isTTY && openTtyCheck();
    this.interactive = watched;
    this.colour = watched && !process.env.NO_COLOR;
    this.truecolor = ['truecolor', '24bit'].includes(process.env.COLORTERM ?? '');
    this.human = json ? err : out;
    this.spin = null;
  }

  get cols() {
    const c = this.out.columns || 0;
    return c > 0 ? c : 80;
  }
  paint(text, rgb, extra = '') {
    if (!this.colour) return text;
    const codes = [rgb ? colourCode(rgb, this.truecolor) : '', extra].filter(Boolean).join(';');
    return codes ? `${ESC}${codes}m${text}${ESC}0m` : text;
  }
  teal = t => this.paint(t, STOPS[0]);
  sky = t => this.paint(t, STOPS[1]);
  violet = t => this.paint(t, STOPS[2]);
  amber = t => this.paint(t, AMBER);
  bold = t => this.paint(t, null, '1');
  dim = t => this.paint(t, null, '2');

  /** One line for a person, cut at the window's edge in a terminal (lines never wrap). */
  line(text = '') {
    this._clearSpin();
    const s = String(text);
    for (const l of s.split('\n')) {
      if (!this.interactive) {
        this.human.write(strip(l) + '\n');
        continue;
      }
      const visible = strip(l);
      this.human.write((visible.length > this.cols - 1 ? cutAnsi(l, this.cols - 1) : l) + '\n');
    }
  }
  /** Prose: wrapped at word boundaries to the window, later lines indented under the first's text. `lead` is printed
   * before the first line (a bullet, say) and `indent` before the rest; `style` colours the words. */
  para(text, { lead = '', indent = '', style = t => t } = {}) {
    const width = Math.max(20, (this.interactive ? this.cols : 100) - 1 - strip(lead).length);
    wrap(text, width).forEach((r, i) => this.line(`${i === 0 ? lead : indent}${style(r)}`));
  }
  /** Lines that must be seen whole (links, codes, invite lines): never cut. */
  whole(text) {
    this._clearSpin();
    this.human.write(String(this.interactive ? text : strip(text)) + '\n');
  }
  ok(text) {
    this.line(`${this.teal('✓')} ${text}`);
  }
  skip(text) {
    this.line(`${this.dim('·')} ${this.dim(text)}`);
  }
  warn(text) {
    this.para(text, { lead: `${this.amber('!')} `, indent: '  ' });
  }

  header(version) {
    if (this.json) return;
    if (!this.interactive) return this.line(`Telepathy ${version}`);
    const rule = this.dim('┄'.repeat(Math.min(56, this.cols - 2)));
    this.line('');
    this.line(` ${this.mark()}  ${this.bold('Telepathy')} ${this.dim(`v${version}`)}`);
    this.line(` ${rule}`);
  }
  /** Two overlapping discs: the board's mark, drawn on the grid. */
  mark() {
    return this.colour ? `${this.paint('●', STOPS[0])}${this.paint('●', STOPS[1], '2')}` : '●●';
  }

  /** A step that takes a while. In a terminal it spins; elsewhere it prints once when it starts. */
  step(text) {
    this._clearSpin();
    const t0 = Date.now();
    if (!this.interactive) {
      this.line(`… ${text}`);
      return {
        done: (final = text) => this.line(`✓ ${final}`),
        fail: final => this.line(`✗ ${final}`),
        update: () => {},
        ms: () => Date.now() - t0,
      };
    }
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    let i = 0;
    let label = text;
    const draw = () => {
      const secs = Math.floor((Date.now() - t0) / 1000);
      const s = `${this.sky(frames[i++ % frames.length])} ${label}${secs >= 3 ? this.dim(`  ${secs}s`) : ''}`;
      this.out.write(`\r${ESC}2K${cutAnsi(s, this.cols - 1)}`);
    };
    draw();
    const timer = setInterval(draw, 90);
    timer.unref?.();
    this.spin = { timer };
    const end = () => {
      clearInterval(timer);
      if (this.spin?.timer === timer) this.spin = null;
      this.out.write(`\r${ESC}2K`);
    };
    return {
      done: (final = label) => {
        end();
        this.ok(final);
      },
      fail: final => {
        end();
        this.line(`${this.amber('✗')} ${final}`);
      },
      update: t => {
        label = t;
      },
      ms: () => Date.now() - t0,
    };
  }
  _clearSpin() {
    if (this.spin) this.out.write(`\r${ESC}2K`);
  }

  /**
   * One choice from a list. options: [{ value, label, note }]. `given` is the answer from a flag, if any.
   * Returns the chosen value.
   */
  async pick({ id, question, short, hint, options, initial = 0, given, flag }) {
    if (given !== undefined && given !== null) {
      const hit = options.find(o => o.value === given || o.label.toLowerCase() === String(given).toLowerCase());
      if (!hit)
        throw new Need({
          id,
          question,
          flag,
          options: options.map(o => o.value),
          error: `"${given}" isn’t one of the choices`,
        });
      this.answered(short ?? question, hit.label);
      return hit.value;
    }
    if (!this.interactive)
      throw new Need({
        id,
        question,
        hint,
        flag,
        options: options.map(o => ({ value: o.value, label: o.label, note: o.note })),
      });
    let at = Math.min(Math.max(0, initial), options.length - 1);
    const render = () => {
      const rows = ['', this.bold(question)];
      if (hint) rows.push(...this._hint(hint));
      rows.push('');
      options.forEach((o, i) => {
        const on = i === at;
        const lead = on ? this.teal('❯ ') : '  ';
        const num = on ? this.teal(`${i + 1}.`) : this.dim(`${i + 1}.`);
        const label = on ? this.teal(o.label) : o.label;
        rows.push(` ${lead}${num} ${label}${o.note ? this.dim(` · ${o.note}`) : ''}`);
      });
      rows.push('');
      rows.push(this.dim('Enter to choose · ↑↓ to move · Esc to stop'));
      return rows;
    };
    const value = await this._ask(
      render,
      key => {
        if (key === 'up' || key === 'k') at = (at - 1 + options.length) % options.length;
        else if (key === 'down' || key === 'j') at = (at + 1) % options.length;
        else if (key === 'enter') return { done: options[at].value };
        else if (/^[1-9]$/.test(key) && Number(key) <= options.length) {
          at = Number(key) - 1;
          return { done: options[at].value };
        }
        return null;
      },
      { id, question, flag, options: options.map(o => o.value) },
    );
    this.answered(short ?? question, options.find(o => o.value === value).label);
    return value;
  }

  /** The line under a question, whole: wrapped to the window. */
  _hint(text) {
    return wrap(text, Math.max(20, this.cols - 2)).map(this.dim);
  }

  /** Several choices from a list (Space to tick). `typeOwn` adds a row where the person types their own. An option's
   * `detail` is what it means, wrapped under it: under every row when the window is tall enough, else only under the
   * row the person is on. `said(values)` words the answered line; `none` is Done's when nothing is ticked. */
  async pickMany({ id, question, short, hint, options, given, flag, initial = [], typeOwn, validateOwn, said, none = 'none for now' }) {
    if (given !== undefined && given !== null) {
      this.answered(short ?? question, given.length ? given.map(tilde).join(', ') : 'none');
      return given;
    }
    if (!this.interactive)
      throw new Need({
        id,
        question,
        hint,
        flag,
        options: options.map(o => ({ value: o.value, label: o.label, note: o.note })),
        many: true,
      });
    const rows = options.map(o => ({ ...o, on: initial.includes(o.value) }));
    let at = 0;
    let typing = null;
    let error = '';
    const total = () => rows.length + (typeOwn ? 1 : 0) + 1; // the last row is Done
    const render = () => {
      const out = ['', this.bold(question)];
      if (hint) out.push(...this._hint(hint));
      out.push('');
      const details = rows.map(o => (o.detail ? wrap(o.detail, Math.max(20, this.cols - 9)) : []));
      // What's drawn besides the rows: the question, the hint, Done, the keys and the blank lines between.
      const all = out.length + rows.length + details.flat().length + 5;
      const tall = all < (this.out.rows || 24);
      const airy = tall && details.some(d => d.length) && all + rows.length < (this.out.rows || 24);
      rows.forEach((o, i) => {
        const cur = i === at;
        const box = o.on ? this.teal('[✓]') : this.dim('[ ]');
        out.push(
          ` ${cur ? this.teal('❯') : ' '} ${box} ${cur ? this.teal(o.label) : o.label}${o.note ? this.dim(` · ${o.note}`) : ''}`,
        );
        if (tall || cur) out.push(...details[i].map(l => `       ${this.dim(l)}`));
        if (airy) out.push('');
      });
      if (typeOwn) {
        const cur = at === rows.length;
        const body = typing !== null ? `${typing}${this.teal('▌')}` : cur ? this.teal(typeOwn) : this.dim(typeOwn);
        out.push(` ${cur ? this.teal('❯') : ' '} ${this.dim('+')}   ${body}`);
      }
      const doneRow = at === total() - 1;
      const n = rows.filter(r => r.on).length;
      const done = n ? `Done (${n})` : `Done, ${none}`;
      out.push(` ${doneRow ? this.teal('❯') : ' '}     ${doneRow ? this.teal(this.bold(done)) : this.bold(done)}`);
      if (error) out.push(this.amber(error));
      out.push('');
      out.push(
        this.dim(
          typing !== null
            ? 'Type a folder, Enter to add · Esc to cancel'
            : 'Space to tick · Enter on Done · ↑↓ to move · Esc to stop',
        ),
      );
      return out;
    };
    const value = await this._ask(
      render,
      key => {
        error = '';
        if (typing !== null) {
          if (key === 'enter') {
            const v = typing.trim();
            typing = null;
            if (!v) return null;
            const why = validateOwn ? validateOwn(v) : null;
            if (why) {
              error = why;
              return null;
            }
            rows.push({ value: v, label: tilde(v), on: true });
            at = rows.length;
            return null;
          }
          if (key === 'esc') {
            typing = null;
            return null;
          }
          if (key === 'backspace') typing = typing.slice(0, -1);
          else if (key.length === 1 || key.startsWith('text:'))
            typing += key.startsWith('text:') ? key.slice(5) : key === 'space' ? ' ' : key;
          else if (key === 'space') typing += ' ';
          return null;
        }
        if (key === 'up' || key === 'k') at = (at - 1 + total()) % total();
        else if (key === 'down' || key === 'j') at = (at + 1) % total();
        else if (key === 'space' && at < rows.length) rows[at].on = !rows[at].on;
        else if (key === 'enter') {
          if (at < rows.length) rows[at].on = !rows[at].on;
          else if (typeOwn && at === rows.length) typing = '';
          else return { done: rows.filter(r => r.on).map(r => r.value) };
        }
        return null;
      },
      { id, question, flag, many: true },
      { allowEsc: () => typing !== null },
    );
    this.answered(short ?? question, said ? said(value) : value.length ? value.map(tilde).join(', ') : none);
    return value;
  }

  /** A line of text, starting from `initial`. `validate(v)` returns why it's wrong, or null; `tidy(v)` is what's kept
   * of it. A long one goes on under itself, so what's being typed always shows. */
  async text({ id, question, short, hint, initial = '', given, flag, validate = () => null, tidy = v => v, placeholder = '' }) {
    if (given !== undefined && given !== null) {
      const why = validate(String(given));
      if (why) throw new Need({ id, question, flag, error: why });
      this.answered(short ?? question, String(given) || 'none');
      return String(given);
    }
    if (!this.interactive) throw new Need({ id, question, hint, flag });
    let v = initial;
    let error = '';
    const render = () => {
      const rows = ['', this.bold(question)];
      if (hint) rows.push(...this._hint(hint));
      rows.push('');
      const width = Math.max(20, this.cols - 5);
      const parts = v.match(new RegExp(`.{1,${width}}`, 'gu')) ?? [this.dim(placeholder)];
      parts.forEach((p, i) => rows.push(` ${i ? ' ' : this.teal('❯')} ${p}${i === parts.length - 1 ? this.teal('▌') : ''}`));
      if (error) rows.push(this.amber(error));
      rows.push('');
      rows.push(this.dim(`Enter to confirm · ${initial ? 'Ctrl-U to clear · ' : ''}Esc to stop`));
      return rows;
    };
    const value = await this._ask(
      render,
      key => {
        error = '';
        if (key === 'enter') {
          const why = validate(v.trim());
          if (why) {
            error = why;
            return null;
          }
          return { done: tidy(v.trim()) };
        }
        if (key === 'backspace') v = v.slice(0, -1);
        else if (key === 'ctrl-u') v = '';
        else if (key === 'space') v += ' ';
        else if (key.startsWith('text:')) v += key.slice(5);
        else if (key.length === 1) v += key;
        return null;
      },
      { id, question, flag },
    );
    this.answered(short ?? question, value || 'none');
    return value;
  }

  /** A question that's been answered collapses to one line. */
  answered(question, answer) {
    this.line(`${this.teal('✓')} ${question.replace(/\?$/, '')} ${this.dim('·')} ${answer}`);
  }

  /** Draws a question, reads keys from the terminal itself (never stdin: under `curl | bash` that's the script), and
   * gives the terminal back however it ends. Silence for a minute counts as nobody there. */
  async _ask(render, onKey, need, { allowEsc = () => false } = {}) {
    this._clearSpin();
    const fd = openTty();
    if (fd === null) throw new Need(need);
    const input = new tty.ReadStream(fd);
    let drawn = 0;
    const draw = () => {
      const rows = render().map(r => cutAnsi(r, this.cols - 1));
      let s = '';
      if (drawn) s += `${ESC}${drawn}F${ESC}J`;
      s += rows.join('\n') + '\n';
      this.out.write(s);
      drawn = rows.length;
    };
    const shown = Date.now();
    try {
      input.setRawMode(true);
      this.out.write(`${ESC}?25l`);
      draw();
      return await new Promise((resolve, reject) => {
        let touched = false;
        const idle = setTimeout(() => {
          if (!touched) reject(new Need({ ...need, idle: true }));
        }, this.idleMs);
        input.on('data', buf => {
          // Keys typed before the question showed are dropped.
          if (Date.now() - shown < 40) return;
          touched = true;
          for (const key of keys(buf.toString('utf8'))) {
            if (key === 'ctrl-c' || (key === 'esc' && !allowEsc())) {
              clearTimeout(idle);
              return reject(new Stopped('Stopped'));
            }
            const r = onKey(key);
            if (r && 'done' in r) {
              clearTimeout(idle);
              return resolve(r.done);
            }
          }
          draw();
        });
      }).finally(() => {
        // The answered question collapses: clear what was drawn.
        if (drawn) this.out.write(`${ESC}${drawn}F${ESC}J`);
      });
    } finally {
      this.out.write(`${ESC}?25h`);
      try {
        input.setRawMode(false);
      } catch {}
      input.destroy();
    }
  }
}

function openTtyCheck() {
  const fd = openTty();
  if (fd === null) return false;
  fs.closeSync(fd);
  return true;
}

/** Text in rows of at most `width` characters, broken between words. */
export function wrap(text, width) {
  const rows = [];
  let cur = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    if (cur && (cur + ' ' + w).length > width) {
      rows.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) rows.push(cur);
  return rows;
}

/** Raw terminal input as key names. */
export function keys(s) {
  const out = [];
  let text = '';
  const flush = () => {
    if (text) out.push(text.length === 1 ? text : `text:${text}`);
    text = '';
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\x1b') {
      flush();
      const rest = s.slice(i);
      const m = /^\x1b(\[|O)([0-9;]*)([A-Za-z~])/.exec(rest);
      if (m) {
        const k = { A: 'up', B: 'down', C: 'right', D: 'left' }[m[3]];
        if (k) out.push(k);
        i += m[0].length - 1;
      } else out.push('esc');
    } else if (c === '\r' || c === '\n') {
      flush();
      out.push('enter');
    } else if (c === '\x7f' || c === '\b') {
      flush();
      out.push('backspace');
    } else if (c === '\x15') {
      flush();
      out.push('ctrl-u');
    } else if (c === '\x03') {
      flush();
      out.push('ctrl-c');
    } else if (c === ' ') {
      flush();
      out.push('space');
    } else if (c < ' ') {
      flush();
    } else text += c;
  }
  flush();
  // A single typed letter stays a key (j, k, digits); a pasted run of text stays text.
  return out;
}

/** Cuts a line with colour codes at `width` visible characters. */
export function cutAnsi(s, width) {
  let out = '';
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\x1b') {
      const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(s.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (n >= width) {
      out += '\x1b[0m';
      break;
    }
    out += s[i];
    n++;
  }
  return out;
}
