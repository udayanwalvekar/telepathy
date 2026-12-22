// `telepathy permissions ...`: what this person lets the team do with them, and what this laptop does by itself for a
// teammate (src/auto.js); for the team's owner, what everyone allows, what the team asks for, its email endings and
// someone's email. Every answer in JSON with --json. In a terminal, `telepathy permissions` alone asks what still has to
// be asked (the screens of src/setup/permissions.js) and offers the list to change.
import { cleanName } from '../plugin/hooks/core.js';
import { IDS, cleanDomain, cleanEmail, domainOf, isPublicMail, noWords, worded } from '../convex/permissions.js';
import { addRule, answerAsk, askWords, asks, removeRule, ruleId, rules } from './auto.js';
import { readLocks } from './locks.js';
import { readConfig } from './runner.js';
import { NOT_ASKED, allowedWords, askPermissions, askedOf, heard } from './setup/permissions.js';
import { Need, Stopped, UI, tilde } from './setup/ui.js';

export const PERMISSIONS_HELP = `What you let the team do with you (its owner sees this, and you can change it any time):
  telepathy permissions                                  what you allow, and what your laptop does by itself for someone
  telepathy permissions yes <which>... | no <which>...   allow one of them, or stop allowing it
  telepathy permissions agree --terms <n>                OK to what the team asks for (people with the team's own email)
  telepathy permissions answer --terms <n> --yes "<a,b>" --no "<c>" [--email-ok | --not-my-email]   go through the list
                                                         (<n>: which list you were shown; --json says it)
  telepathy permissions auto [on <who> | off <who>]      answer someone's questions by itself, or stop doing that
                                                         (--kind task: their tasks, while Code Red is on)
  telepathy permissions auto yes <id> | no <id>          the answer to “answer automatically?”, once it's asked
  The owner:
  telepathy permissions everyone                         what each person doesn't allow, and who hasn't been asked yet
  telepathy permissions team on <which>... | off <which>...   what the team asks everyone for
  telepathy permissions domain <acme.com,...> | none     the team's email endings: people with one say OK once, anyone
                                                         else goes through the list
  telepathy permissions email <who> <email>              someone's email`;

const CLI_WAY = { flags: { ok: '--agree', yes: '--yes', no: '--no' }, apart: true };
const FROM_LISTS = 'Which one? Use the short names: ';

/** A rule as a line: whose questions or tasks, and from where. */
const ruleWords = (r, who) =>
  r.kind === 'task'
    ? `Runs ${who}’s tasks automatically, while Code Red is on`
    : `Answers ${who}’s questions automatically${r.folders?.length ? `, from ${r.folders.map(tilde).join(', ')}` : ''}`;
const first = name => String(name).split(' ')[0];
/** How to stop a rule: by its person's name, or by its own id once they've left the team. */
const stopRule = (r, who) => `telepathy permissions auto off ${who === 'someone' ? r.id : /^[A-Za-z][A-Za-z-]*$/.test(first(who)) ? first(who) : `"${who}"`}`;

/** The question a second "yes" in a row brings up, for `telepathy answers send`: its words, and how to answer it. Both
 * answers name this very question, so one that was answered elsewhere, or is about fewer folders, never becomes more. */
export function askAfterSend(ask, name) {
  const from = ask.kind === 'answer' && ask.folders?.length ? ` Only from ${ask.folders.map(tilde).join(', ')}.` : '';
  const words = askWords(ask, name) + from;
  const [yes, no] = ['yes', 'no'].map(a => `telepathy permissions auto ${a} ${ask.id}`);
  return { ask: { id: ask.id, kind: ask.kind, from: ask.from, from_name: name, folders: ask.folders ?? [], words, yes, no }, words: `${words}\n  Yes: ${yes}\n  No:  ${no}` };
}

export async function permissionsCommand(c, pos, { flags, out, fail, json, nameOf, home }) {
  const [what, ...rest] = pos;
  const old = () => fail(NOT_ASKED, 'old-board');
  const mine = async () => (await c.permissions()) ?? old();
  /** The names given, checked: only what the team can ask for. */
  const which = (words, among = IDS) => {
    const list = [...new Set(words.join(',').split(/[\s,]+/).map(w => w.toLowerCase()).filter(Boolean))];
    if (!list.length) fail(FROM_LISTS + among.join(', '), 'bad-request');
    const wrong = list.filter(id => !among.includes(id));
    if (wrong.length) fail(`“${cleanName(wrong[0])}” isn’t one of them. They are: ${among.join(', ')}`, 'bad-request');
    return list;
  };
  /** The owner's own commands: anyone else is told so (the board refuses them too). */
  const owners = async run => {
    try {
      return await run();
    } catch (e) {
      if (e?.code === 'forbidden') fail('Only the team’s owner can do that. What you allow yourself: telepathy permissions', 'forbidden');
      if (e?.code === 'public-mail') fail(e.message, 'public-mail');
      throw e;
    }
  };

  switch (what) {
    case undefined:
      return show();
    case 'yes':
    case 'no':
      return change();
    case 'agree':
    case 'answer':
      return answer();
    case 'auto':
      return auto();
    case 'everyone':
      return everyone();
    case 'team':
      return team();
    case 'domain':
    case 'domains':
      return domain();
    case 'email':
      return email();
    default:
      return fail(`There’s no “telepathy permissions ${cleanName(what)}”.\n\n${PERMISSIONS_HELP}`, 'bad-request');
  }

  // ---------- Mine ----------

  async function show() {
    const ui = new UI({ json });
    let p = await c.permissions();
    const name = await nameOf();
    if (json) return out(seen(p, name));
    // Someone who still has to be asked is asked here, on the same screens as when they'd join.
    const watched = ui.interactive && !!process.stdin.isTTY && !process.env.TELEPATHY_RUN;
    try {
      if (watched && p && !p.agent_of) p = await askPermissions(ui, c);
      const offered = watched && p && !p.agent_of && p.needed !== 'domain';
      print(ui, p, name, offered);
      if (offered) await offer(ui, p);
    } catch (e) {
      if (e instanceof Stopped) {
        ui.line('Stopped. Nothing changed.');
        process.exitCode = 130;
      } else if (e instanceof Need) print(ui, p, name); // nobody at the terminal after all
      else throw e;
    }
  }

  /** Everything a chat needs to show it, and what to do when something waits for the person's answer. */
  function seen(p, name) {
    const mineNow = rules(home).map(r => ({ id: r.id, kind: r.kind, from: r.from, from_name: name(r.from), folders: r.folders ?? [], words: ruleWords(r, name(r.from)), stop: stopRule(r, name(r.from)) }));
    const waiting = asks(home).map(a => askAfterSend(a, name(a.from)).ask);
    const own = { rules: mineNow, asks: waiting };
    if (!p) return { permissions: null, words: NOT_ASKED, ...own };
    return {
      team: p.team ? cleanName(p.team) : null,
      owner: cleanName(p.owner),
      is_owner: p.is_owner,
      agent_of: p.agent_of ? cleanName(p.agent_of) : null,
      email: p.email,
      needed: p.needed,
      terms: p.terms,
      ...(p.needed === 'news' ? { news: p.news } : {}),
      items: askedOf(p).map(({ id, label, detail, on, no }) => ({ id, label, detail, on, no })),
      ...own,
      ...(p.needed ? { then: nextFor(p) } : {}),
    };
  }

  /** `terms`: which list they're shown. An answer to an older one is refused, and the list shown again. */
  function nextFor(p, terms = p.terms) {
    if (p.needed === 'domain')
      return 'Ask the owner which email ending is the team’s own (theirs, like acme.com, or none). Then: telepathy permissions domain <acme.com> or telepathy permissions domain none.';
    const showing = 'Show the person every line, with what it means. Don’t answer for them.';
    if (p.needed === 'summary')
      return `${showing} They were invited as ${p.email}. If that’s their email and it’s OK with them: telepathy permissions agree --terms ${terms} --email-ok. If it isn’t their email, they go through the list: telepathy permissions answer --terms ${terms} --yes "<ids they allow>" --no "<the rest>" --not-my-email.`;
    return `${showing} ${p.needed === 'news' ? `New: ${p.news.join(', ')}. ` : ''}Take their own ticks, naming ${p.needed === 'news' ? 'each new one' : 'every line'}: telepathy permissions answer --terms ${terms} --yes "<ids they allow>" --no "<ids they don’t>"${p.email && p.needed === 'checklist' ? ` and --email-ok or --not-my-email (they were invited as ${p.email})` : ''}.`;
  }

  function print(ui, p, name, offered = false) {
    const on = rules(home);
    const waiting = asks(home);
    if (!p) ui.para(NOT_ASKED);
    else {
      ui.line('');
      ui.line(ui.bold(p.agent_of ? `What ${cleanName(p.agent_of)} lets the team do, which goes for this agent too` : `What you let ${p.team ? cleanName(p.team) : 'the team'} do`));
      for (const i of askedOf(p)) {
        const mark = i.on ? ui.teal('✓') : i.no ? ui.amber('✗') : ui.dim('·');
        ui.line(`  ${mark} ${ui.dim(i.id.padEnd(12))}  ${i.on ? i.label : ui.dim(i.label)}`);
      }
      if (p.needed && p.needed !== 'domain') ui.warn('You haven’t said yet what you allow. In a terminal: telepathy permissions. Or ask your agent.');
      if (p.needed === 'domain')
        ui.warn('Which email ending is your team’s own? Until you say, nobody already on the team is asked what they allow: telepathy permissions domain acme.com (or none)');
    }
    if (on.length || waiting.length) {
      ui.line('');
      ui.line(ui.bold('By itself, on this laptop'));
      for (const r of on) {
        ui.para(ruleWords(r, name(r.from)), { lead: `  ${ui.teal('✓')} `, indent: '    ' });
        ui.line(`    ${ui.dim(`To stop: ${stopRule(r, name(r.from))}`)}`);
      }
      for (const a of waiting) {
        const q = askAfterSend(a, name(a.from)).ask;
        ui.para(q.words, { lead: `  ${ui.sky('?')} `, indent: '    ' });
        ui.line(`    ${ui.dim(`Yes: ${q.yes}`)}`);
        ui.line(`    ${ui.dim(`No:  ${q.no}`)}`);
      }
    }
    if (p && !p.agent_of && !offered) {
      ui.line('');
      ui.para(`To change one: telepathy permissions no <name>, or yes <name>.${p.is_owner ? ' What everyone allows: telepathy permissions everyone.' : ` ${cleanName(p.owner)} sees what you change.`}`, { style: ui.dim });
    }
  }

  /** In a terminal: leave it, or go through the ticks again. Only what changed is sent. */
  async function offer(ui, p) {
    const again = await ui.pick({ id: 'change', question: 'Change any of it?', hint: p.is_owner ? undefined : `${cleanName(p.owner)} sees what you change.`, options: [{ value: false, label: 'No, leave it' }, { value: true, label: 'Yes, show me the ticks' }] }).catch(e => {
      if (e instanceof Need) return false;
      throw e;
    });
    if (!again) return;
    const items = askedOf(p);
    const ticked = await ui.pickMany({
      id: 'permissions',
      question: `What do you let ${p.team ? cleanName(p.team) : 'your team'} do?`,
      short: 'You allow',
      hint: 'What’s ticked is what you allow. You need none of it to send and get notes.',
      options: items.map(i => ({ value: i.id, label: i.label, detail: i.detail })),
      initial: items.filter(i => i.on).map(i => i.id),
      none: 'none of it',
      said: v => (v.length === items.length ? 'all of it' : v.length ? `${v.length} of ${items.length}` : 'none of it'),
    });
    const yes = items.filter(i => !i.on && ticked.includes(i.id)).map(i => i.id);
    const no = items.filter(i => i.on && !ticked.includes(i.id)).map(i => i.id);
    if (!yes.length && !no.length) return ui.line('Nothing changed.');
    await c.setPermissions({ how: 'change', terms: p.terms, yes, no });
    const now = await c.permissions();
    ui.para(allowedWords(now));
    for (const w of alsoFor(yes)) ui.para(w, { style: ui.dim });
  }

  /** What else on this laptop still holds back something they just allowed. */
  function alsoFor(yes) {
    const words = [];
    if (yes.includes('answers') && readLocks(home).locks.mode === 'approve') words.push('On this laptop answers still wait for you, as you chose. To let them go by themselves: telepathy locks mode send');
    if (yes.includes('code-red') && !readConfig(home).on) words.push('This laptop isn’t turned on for that yet, so nothing runs here by itself. To turn it on: telepathy runs on');
    if (yes.includes('code-red') && readLocks(home).locks.mode === 'approve')
      words.push('You approve things first on this laptop, so a teammate’s task still waits for your yes. To let one teammate’s start by themselves: telepathy permissions auto on <name> --kind task');
    return words;
  }

  async function change() {
    const p = await mine();
    if (p.agent_of) fail(`What the team may do with this agent is ${cleanName(p.agent_of)}’s to change, on their own laptop.`, 'forbidden');
    const list = which(rest, askedOf({ ...p, items: p.items.map(i => ({ ...i, team: true })) }).map(i => i.id));
    const unasked = list.filter(id => !p.items.find(i => i.id === id)?.team);
    if (unasked.length) fail(`Your team doesn’t ask for this, so it’s off for everyone: ${unasked.join(', ')}. Nothing changed.`, 'team-off');
    await c.setPermissions({ how: 'change', terms: p.terms, [what]: list });
    return done(await c.permissions(), what === 'yes' ? list : []);
  }

  function done(p, yes = []) {
    const lines = askedOf(p);
    const words = [allowedWords(p), ...alsoFor(yes), ...(p.needed && p.needed !== 'domain' ? ['You haven’t gone through the whole list yet: telepathy permissions'] : [])];
    return out({ ok: true, allow: lines.filter(i => i.on).map(i => i.id), dont_allow: lines.filter(i => !i.on).map(i => i.id), needed: p.needed, words }, words.join('\n'));
  }

  /** `agree` (OK to the team's terms, for its own people) and `answer` (the list, or what's new). */
  async function answer() {
    const p = await mine();
    if (p.agent_of) fail(`What the team may do with this agent is ${cleanName(p.agent_of)}’s to say, on their own laptop.`, 'forbidden');
    if (p.needed === 'domain' || !p.needed) return fail(`Nothing waits for your answer. ${p.is_owner ? '' : 'To change what you allow: telepathy permissions yes <name>, or no <name>.'}`.trim(), 'nothing-to-answer');
    const said = heard({}, { ok: what === 'agree', yes: flags.yes, no: flags.no, emailOk: flags['email-ok'], notMine: flags['not-my-email'] });
    if (flags.terms !== undefined) said.terms = Number(flags.terms);
    const ui = new UI({ json, plain: true });
    try {
      return done(await askPermissions(ui, c, { said, way: CLI_WAY }));
    } catch (e) {
      if (!(e instanceof Need)) throw e;
      const q = e.need;
      const lines = q.more.items.map(i => `  ${i.id}: ${i.label}`);
      return json
        ? out({ status: 'needs-answer', question: { id: q.id, ask: q.question, ...q.more, ...(q.error ? { problem: q.error } : {}) }, then: nextFor(p, q.more.terms) })
        : fail([...(q.error ? [`${q.error}.`] : []), 'Nothing changed. The list:', ...lines, `In a terminal, telepathy permissions shows it with ticks. Or: ${what === 'agree' && !q.many ? `telepathy permissions agree --terms ${q.more.terms} --email-ok` : `telepathy permissions answer --terms ${q.more.terms} --yes "<a,b>" --no "<c>"`}`].join('\n'), 'needs-answer');
    }
  }

  // ---------- By itself, for a teammate ----------

  async function auto() {
    const name = await nameOf();
    const [verb, ...who] = rest;
    if (!verb) {
      const { rules: list, asks: waiting } = seen(null, name);
      return out({ rules: list, asks: waiting }, () =>
        [
          ...list.map(r => `${r.words}\n  To stop: ${r.stop}`),
          ...waiting.map(a => `${a.words}\n  Yes: ${a.yes}\n  No:  ${a.no}`),
          ...(list.length || waiting.length ? [] : ['Nothing goes by itself for anyone in particular. After your second yes in a row to the same teammate, you’re asked whether the next ones may.']),
        ].join('\n'),
      );
    }
    if (!['on', 'off', 'yes', 'no'].includes(verb) || !who.length) fail('Usage: telepathy permissions auto on <who> | off <who>', 'bad-request');
    const kind = flags.kind === undefined ? null : ['answer', 'task'].includes(flags.kind) ? flags.kind : fail('--kind is answer or task', 'bad-request');
    // A rule's own id works too: its person may have left the team.
    const byId = verb === 'off' && rules(home).find(r => r.id === who.join(' '));
    if (byId) {
      removeRule(home, byId.id);
      return out({ ok: true, removed: [byId.id] }, `Stopped: ${name(byId.from)} waits for you again.`);
    }
    // The answer to one question, by its id: gone when it was answered elsewhere (its card in Claude Code), whatever that was.
    const answering = ['yes', 'no'].includes(verb);
    const it = answering && asks(home).find(a => a.id === who.join(' '));
    if (answering && !it) fail('That isn’t being asked any more. Nothing changed. What goes by itself: telepathy permissions auto', 'not-found');
    if (verb === 'no') {
      answerAsk(home, it.id, false);
      return out({ ok: true }, `OK: ${it.kind === 'task' ? `${name(it.from)}’s tasks` : `answers to ${name(it.from)}`} keep waiting for you.`);
    }
    const person = it ? { id: it.from } : await c.findPerson(who.join(' '));
    const them = name(person.id);
    if (verb === 'off') {
      const gone = ['answer', 'task'].filter(k => !kind || k === kind).map(k => ruleId(k, person.id)).filter(id => removeRule(home, id));
      if (!gone.length) {
        const all = kind !== 'task' && readLocks(home).locks.mode === 'send';
        fail(all ? `Nothing is set for ${them} in particular: your locks let every answer go by itself. To approve each one first: telepathy locks mode approve\nNothing changed.` : `Nothing goes by itself for ${them}. Nothing changed.`, 'not-found');
      }
      return out({ ok: true, removed: gone }, `Stopped. ${gone.map(id => (id.startsWith('task') ? `${them}’s tasks wait for you` : `Answers to ${them} wait for you`)).join(', and ')}.`);
    }
    if (person.id === c.identity.pid) fail('That’s you: this is for a teammate’s questions and tasks.', 'bad-request');
    // What they were just asked, if anything was; else questions, from every folder the agent may read.
    const asked = it ? [it] : asks(home).filter(a => a.from === person.id && (!kind || a.kind === kind));
    const kinds = asked.length ? asked.map(a => a.kind) : [kind ?? 'answer'];
    // A rule never beats what they don't allow, so one that could do nothing isn't kept as if it did.
    const p = await c.permissions();
    const off = kinds.flatMap(k => (k === 'answer' ? ['answers'] : ['tasks', 'code-red'])).filter(id => p && !p.items.find(i => i.id === id)?.on);
    if (off.length)
      fail(
        off.every(id => p.items.find(i => i.id === id)?.team)
          ? `You don’t allow this, and that always wins: ${noWords(off).join(', ')}. First: telepathy permissions yes ${off.join(' ')}\nNothing changed.`
          : 'Your team doesn’t ask for this, so it’s off for everyone. Nothing changed.',
        'not-allowed',
      );
    const { locks } = readLocks(home);
    if (kinds.includes('answer') && !asked.length && !locks.folders.length) fail('Your agent may read no folders yet, so there’s nothing it can answer from. Add one: telepathy locks folders add <folder>', 'no-folders');
    const kept = asked.filter(a => answerAsk(home, a.id, true));
    if (it && !kept.length) fail('That isn’t being asked any more. Nothing changed.', 'not-found');
    if (!asked.length) addRule(home, { kind: kinds[0], from: person.id });
    const made = rules(home).filter(r => r.from === person.id && kinds.includes(r.kind));
    const words = [
      ...made.map(r => `On: ${ruleWords(r, them).replace(/^./, x => x.toLowerCase())}.`),
      ...(locks.mode === 'send' ? ['Your locks let everything go by itself already (telepathy locks), so this only matters once you switch to approving first.'] : []),
      ...(kinds.includes('task') && !readConfig(home).on ? ['This laptop isn’t turned on to run tasks by itself yet. To turn it on: telepathy runs on'] : []),
      ...made.slice(0, 1).map(r => `To stop: ${stopRule(r, them)}`),
    ];
    return out({ ok: true, rules: made.map(r => ({ id: r.id, kind: r.kind, from: r.from, from_name: them, folders: r.folders ?? [] })), words }, words.join('\n'));
  }

  // ---------- The owner's ----------

  async function everyone() {
    const r = (await owners(() => c.everyonesPermissions())) ?? old();
    const name = await nameOf();
    const people = r.people.map(p => ({ ...p, name: name(p.id) }));
    return out({ domains: r.domains, asks: r.asks, off: r.off, people }, () => {
      const lines = [
        r.domains === null
          ? 'You haven’t said which email ending is your team’s, so nobody already on the team is asked yet: telepathy permissions domain acme.com (or none)'
          : r.domains.length
            ? `Your team’s email: ${r.domains.map(d => `@${d}`).join(', ')}`
            : 'Your team has no email ending of its own: everyone goes through the list.',
        `Asks everyone for: ${r.off.length ? `${r.asks.join(', ') || 'nothing'}. Not for: ${r.off.join(', ')}` : 'all of it'}`,
      ];
      for (const p of people) {
        if (p.id === c.identity.pid && !p.no.length) continue;
        const mail = !p.email ? 'no email given' : p.email_ok === false ? `${p.email}, which they say isn’t theirs` : p.inside ? p.email : `${p.email}, not the team’s email`;
        lines.push('', `${p.name} (${mail})`);
        if (p.no.length) lines.push(`  Doesn’t allow: ${noWords(p.no).join(', ')}`);
        if (!p.answered) lines.push(`  Hasn’t answered yet.${p.not_yet.length ? ` Off until then: ${noWords(p.not_yet).join(', ')}` : ''}`);
        else if (p.not_yet.length) lines.push(`  Not asked yet about: ${noWords(p.not_yet).join(', ')}`);
        else if (!p.no.length) lines.push('  Allows everything the team asks for');
      }
      if (people.length < 2) lines.push('', 'Nobody else is on the team yet.');
      return lines.join('\n');
    });
  }

  async function team() {
    const [verb, ...words] = rest;
    if (!['on', 'off'].includes(verb)) fail('Usage: telepathy permissions team on <which>... | off <which>...', 'bad-request');
    const list = which(words);
    if (!(await c.permissions())) old();
    const r = await owners(() => c.setTeamPermissions({ [verb]: list }));
    const labels = worded(list.map(id => ({ id })), c.identity.name ?? 'The owner').map(i => `“${i.label}”`).join(', ');
    return out(
      { ok: true, asks: IDS.filter(id => !r.off.includes(id)), off: r.off },
      verb === 'off' ? `Off for everyone now, and nobody is asked for it: ${labels}` : `Your team asks for this now: ${labels}. Anyone who hasn’t been asked about it is asked first.`,
    );
  }

  async function domain() {
    const typed = rest.join(',').split(/[\s,]+/).filter(Boolean);
    if (!typed.length) fail('Say your team’s email ending: telepathy permissions domain acme.com (several with commas), or: telepathy permissions domain none', 'bad-request');
    const none = typed.length === 1 && /^none$/i.test(typed[0]);
    const domains = none
      ? []
      : typed.map(t => {
          const d = cleanDomain(t) ?? domainOf(cleanEmail(t)); // an email is as good: its ending is what counts
          if (!d) fail(`“${cleanName(t)}” isn’t an email ending, like acme.com. Nothing changed.`, 'bad-request');
          if (isPublicMail(d)) fail(`Anyone can have an address at ${d}, so it can’t be your team’s own. Nothing changed.`, 'public-mail');
          return d;
        });
    if (!(await c.permissions())) old();
    const r = await owners(() => c.setTeamPermissions({ domains }));
    return out(
      { ok: true, domains: r.domains },
      r.domains.length
        ? `Your team’s email: ${r.domains.map(d => `@${d}`).join(', ')}. People with it see what the team asks for and say OK. Anyone else goes through the list.`
        : 'Your team has no email ending of its own now: everyone goes through the list.',
    );
  }

  async function email() {
    const address = cleanEmail(rest.at(-1));
    const who = rest.slice(0, -1).join(' ');
    if (!who || !address) fail(rest.length > 1 ? `“${cleanName(rest.at(-1))}” isn’t an email address. Nothing changed.` : 'Usage: telepathy permissions email <who> <email>', 'bad-request');
    if (!(await c.permissions())) old();
    const person = await c.findPerson(who);
    const r = await owners(() => c.setEmail(person.id, address));
    const them = (await nameOf())(person.id);
    return out({ ok: true, id: person.id, name: them, email: r.email, inside: r.inside }, `${them}’s email is ${r.email}, ${r.inside ? 'the team’s own' : 'not one of the team’s own'}. What they already said they allow stays as it is.`);
  }
}
