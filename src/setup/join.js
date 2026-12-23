// `telepathy join <invite link>`: a teammate joins, start to finish.
//
//   1. Finds the team's project from the invite link (<site>/join#<code>; the code never reaches a server).
//   2. Makes this laptop's key (it never leaves the laptop) and joins with the invite.
//   3. The invite is the key: the laptop is in at once (since 0.1.2; a board older than that still shows a pairing code
//      that whoever invited them approves). An invite works once, for a day.
//   4. Asks what they let the team do (permissions.js), on a board that asks people: one screen and OK for the team's own
//      people, the whole list for anyone else. Another laptop of someone who has answered isn't asked again.
//      Then their two questions: which folders their agent may read to answer teammates, and whether answers go by
//      themselves or wait for them (not asked when they don't let their agent answer by itself). Saved as their locks
//      (~/.telepathy/locks.json, mode 600).
//   5. Installs the `telepathy` command, the Claude Code add-on and the Telepathy skills (Claude and Codex): the copy
//      that's running, or what they passed with --source. Never what the team's board names.
//   6. Says that whoever invited them sees they joined: the board writes that line itself, with the admission (another
//      laptop of theirs: their other laptops see it).
import { cleanName } from '../../plugin/hooks/core.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, TelepathyError, homeDir } from '../client.js';
import { ccdTip } from '../ccd-offer.js';
import { loginSaid } from '../claude-login.js';
import { DEFAULT_LOCKS, checkFolder, readLocks, writeLocks } from '../locks.js';
import { newer } from '../releases.js';
import { alone, installedVersion, keepNode, updateNow, updateWords } from '../update.js';
import { Pending, finish, laptopName, loadState, moveAside, saveState, showOlder } from './common.js';
import { ConvexStepError } from './convex.js';
import { dropWaiting, stopIfOlder } from './older.js';
import {
  VERSION,
  cannotInstall,
  installApp,
  installClaudeAddon,
  installCodexSkill,
  installCommand,
  joinSource,
  npxLine,
  readMarker,
  sourceFor,
} from './install.js';
import { OWNER_READS, allowedWords, answersWait, askPermissions, askedOf, heard } from './permissions.js';
import { Need, UI, tilde } from './ui.js';
import { askTeam, traceNotice } from '../trace-cli.js';

const STATE = 'join.json';

/** A board is reached over https, except one on this laptop itself (a test or a local Convex). */
export function okAddress(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}

/** The invite link inside whatever was pasted: the whole line, the link, or the link in quotes. Another laptop's line
 * also carries its vouch secret (tpv_…) after the link: kept here, never sent to the team. */
export function parseInvite(text) {
  const m = /(https?:\/\/[^\s"'<>]+?)\/join\/?#(tp_[0-9a-f]{32})/.exec(String(text ?? ''));
  if (!m || !okAddress(m[1])) return null;
  const secret = /(?:^|[\s"'(])(tpv_[0-9a-f]{32})(?=$|[\s"').,])/.exec(String(text ?? ''))?.[1] ?? null;
  return { site: m[1].replace(/\/+$/, ''), code: m[2], secret, link: `${m[1].replace(/\/+$/, '')}/join#${m[2]}` };
}

/** Asks the team's project where it is (its invite page answers JSON to Telepathy). */
export async function teamInfo(site) {
  let res;
  try {
    res = await fetch(`${site}/join`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new ConvexStepError(
      'network',
      `Couldn’t reach the team’s board at ${site}. Check the internet connection and try again.`,
      String(e),
    );
  }
  const info = res.ok ? await res.json().catch(() => null) : null;
  if (!info?.telepathy || !info.cloud)
    throw new ConvexStepError('not-telepathy', `${site} isn’t a Telepathy board, or it’s down.`);
  if (!okAddress(info.cloud) || (info.site && !okAddress(info.site)))
    throw new ConvexStepError('not-https', `${site} names a board that isn’t on https, so this laptop won’t join it.`);
  return info;
}

export async function runJoin(words, flags) {
  const ui = new UI({ json: !!flags.json });
  const home = homeDir();
  // How to run it again: the same npx line (on a first run the `telepathy` command isn't installed yet).
  const spec = sourceFor(flags.source, loadState(home, STATE).source, joinSource);
  const command = npxLine(spec, `join "<the whole invite line>"${flags.json ? ' --json' : ''}`);
  try {
    return finish(ui, null, await join(words, flags, ui, home), {});
  } catch (e) {
    return finish(ui, e, null, { command });
  }
}

async function join(words, flags, ui, home) {
  ui.header(VERSION);
  let st = loadState(home, STATE);
  const save = () => saveState(home, STATE, st);
  const inv = parseInvite(words.join(' '));
  let client = new Client(home);
  // This laptop decides what it installs: the board's word is never taken for it.
  const spec = sourceFor(flags.source, st.source, joinSource);
  const back = stopIfOlder(home, { spec, allow: flags['allow-older'], again: `telepathy join${client.joined ? '' : ' "<the same line>"'}${flags.json ? ' --json' : ''}` });
  // A new invite to the same team after this laptop was turned away (or cut off): it joins afresh. The old key is
  // moved aside, not deleted.
  if (
    client.joined &&
    inv &&
    client.site === inv.site &&
    st.code !== inv.code &&
    (await currentStatus(client)) === 'cut-off'
  ) {
    await client.close();
    const where = moveAside(home, ['identity.json', 'pass.json', 'pins.json', 'join.json']);
    ui.skip(`This laptop’s old place on the team was closed; joining again (old key kept in ${tilde(where)})`);
    st = {};
    client = new Client(home);
  }
  // Answers given as flags are kept from the first run on, even when that run stops to ask something else. Only one
  // that can be taken is kept: a refused one ("--answers yes", a folder that isn't there) is asked again next run, never
  // taken as given before.
  const earlier = { ...(st.given ?? {}) };
  const now = {
    ...(flags.answers ? { answers: flags.answers } : {}),
    ...(flags.folders !== undefined ? { folders: flags.folders } : {}),
    ...(flags['no-folders'] ? { folders: '' } : {}),
    permissions: heard(st.given?.permissions, {
      ok: flags.agree,
      yes: flags.allow,
      no: flags['dont-allow'],
      emailOk: flags['email-ok'],
      notMine: flags['not-my-email'],
    }),
  };
  st.given = {
    ...st.given,
    ...(now.answers !== undefined && ANSWER_OPTIONS.some(o => o.value === now.answers) ? { answers: now.answers } : {}),
    ...(now.folders !== undefined && foldersTaken(now.folders, readLocks(home).locks) ? { folders: now.folders } : {}),
    permissions: now.permissions,
  };
  save();
  const given = { ...st.given, ...now };
  const changed = [];
  try {
    // ---------- 1, 2. Find the team and join it ----------
    if (!client.joined) {
      if (!inv)
        throw new ConvexStepError(
          'no-link',
          'Paste the whole invite line you were sent (it has a link with #tp_ in it).',
        );
      const info = await teamInfo(inv.site);
      if (info.version && info.version !== VERSION)
        ui.skip(`Your team runs Telepathy ${info.version}; this is ${VERSION}.`);
      // Before the invite is used (it works once): the Telepathy this laptop will install must be one npm can install.
      const why = cannotInstall(home, spec);
      if (why)
        throw new ConvexStepError(
          'source',
          `Telepathy can’t be installed from ${spec} (${why}), so this laptop hasn’t joined and the invite still works. Run the same command again with --source "<the package the invite page names>".`,
        );
      const s = ui.step('Joining the team');
      const label = laptopName();
      const out = await client.join(info.cloud, inv.secret ? `${inv.code} ${inv.secret}` : inv.code, {
        label,
        site: info.site || inv.site,
        version: info.version ?? null,
        can: Array.isArray(info.can) ? info.can : [],
      });
      Object.assign(st, {
        site: info.site || inv.site,
        code: inv.code,
        pairCode: out.pairCode,
        name: out.person.name,
        label,
        inviteKind: out.inviteKind,
        invitedBy: out.invitedBy,
        told: out.told,
        vouched: out.vouched,
        joinedAt: Date.now(),
      });
      save();
      s.done(`Joined as ${out.person.name}. This laptop’s key stays on this laptop.`);
    } else if (inv && client.site !== inv.site) {
      throw new ConvexStepError('other-team', `This laptop is already on another Telepathy team (${client.site}).`);
    }

    // ---------- 3. In at once; a board older than 0.1.2 still has someone approve a pairing code ----------
    let status = await currentStatus(client);
    const code = st.pairCode;
    const tell = [
      `Your pairing code is ${code}. Tell it to the person who invited you; they check it matches and approve it.`,
    ];
    if (status === 'pending') {
      ui.line('');
      ui.line(`${ui.bold('Your pairing code')}  ${ui.teal(ui.bold(code))}`);
      ui.para('Tell it to the person who invited you. They check it matches and approve it.', {
        lead: '  ',
        indent: '  ',
        style: ui.dim,
      });
      ui.line('');
    }
    let approval = null;
    if (status === 'pending' && (ui.interactive || flags.wait))
      approval = client.waitForApproval(() => {}, flags.wait ? 30 * 60_000 : 30 * 60_000);

    // ---------- 4. What they let the team do, then their two questions (while they wait) ----------
    const askAllowed = () =>
      askPermissions(ui, client, {
        said: given.permissions,
        keep: said => {
          given.permissions = st.given.permissions = said;
          save();
        },
      });
    let allowed = status === 'active' ? await askAllowed() : null;
    const locksNow = readLocks(home).locks;
    if (!st.asked) {
      let folders;
      try {
        folders = await askFolders(ui, given, locksNow);
      } catch (e) {
        if (e instanceof Need) e.tell = status === 'pending' ? tell : undefined;
        throw e;
      }
      let mode;
      // Someone who doesn't let their agent answer by itself has answered this one.
      const waits = answersWait(allowed);
      if (waits) {
        mode = 'approve';
        ui.para(waits, { lead: `${ui.teal('✓')} `, indent: '  ' });
      } else
        try {
          mode = await ui.pick({
            id: 'answers',
            question: 'When a teammate’s agent asks yours something, should it answer by itself?',
            short: 'Your agent answers',
            hint: 'Only from the folders you picked. It never opens password or key files.',
            options: ANSWER_OPTIONS,
            given: given.answers,
            flag: '--answers',
          });
        } catch (e) {
          if (e instanceof Need) e.tell = status === 'pending' ? tell : undefined;
          throw e;
        }
      writeLocks(home, { ...DEFAULT_LOCKS, ...locksNow, folders, mode });
      st.asked = { folders, mode };
      save();
    } else if (flags.answers !== undefined || flags.folders !== undefined || flags['no-folders']) {
      // Run again with an answer. A different one from last time counts, as with setup's --answers, and it's said. The
      // same one again (the same line pasted again) keeps whatever the person changed since with telepathy locks, and
      // says how to change it.
      const folders = flags['no-folders'] ? '' : flags.folders;
      const change = {};
      const kept = [];
      if (folders !== undefined) {
        if (String(folders) !== String(earlier.folders ?? '\0')) change.folders = await askFolders(ui, flags, locksNow);
        else if (JSON.stringify(st.asked.folders) !== JSON.stringify(locksNow.folders))
          kept.push(
            `Kept the folders you set since: ${locksNow.folders.length ? locksNow.folders.map(tilde).join(', ') : 'none'}. To change them: telepathy locks folders add <folder> (or remove).`,
          );
      }
      if (flags.answers !== undefined && !(flags.answers === 'send' && answersWait(allowed))) {
        if (flags.answers !== earlier.answers)
          change.mode = await ui.pick({
            id: 'answers',
            question: 'When a teammate’s agent asks yours something, should it answer by itself?',
            short: 'Your agent answers',
            options: ANSWER_OPTIONS,
            given: flags.answers,
            flag: '--answers',
          });
        else if (flags.answers !== locksNow.mode)
          kept.push(`Kept what you set since: your agent answers ${modeWords(locksNow.mode)}. To change it: telepathy locks mode ${flags.answers}.`);
      }
      if (change.folders && JSON.stringify(change.folders) === JSON.stringify(locksNow.folders)) delete change.folders;
      if (change.mode === locksNow.mode) delete change.mode;
      if (Object.keys(change).length) {
        writeLocks(home, { ...DEFAULT_LOCKS, ...locksNow, ...change });
        st.asked = { ...st.asked, ...change };
        save();
      }
      changed.push(
        ...(change.folders
          ? [`Changed: your agent may now read ${change.folders.length ? change.folders.map(tilde).join(', ') : 'no folders'}.`]
          : []),
        ...(change.mode ? [`Changed: your agent now answers ${modeWords(change.mode)}.`] : []),
        ...kept,
      );
    }

    // ---------- 5. The command, the add-on and the skill ----------
    if (st.installed) keepNode(home);
    if (st.installed && newer(VERSION, installedVersion(home))) {
      // Run again from a newer line: the laptop moves the way any update does (never mid-answer, and back if it fails).
      const s = ui.step('Moving Telepathy to the newer version');
      const r = await updateNow(home, { source: spec });
      if (r.status === 'updated') {
        s.done(updateWords(r));
        st.source = spec;
        save();
      } else s.fail(updateWords(r));
    } else if (!st.installed || back || (flags.source && readMarker(home)?.spec !== flags.source)) {
      st.source = spec;
      save();
      const s = ui.step('Installing the telepathy command');
      const { root } = await alone(home, () => {
        if (back) dropWaiting(home);
        return installApp(home, spec, { older: back });
      });
      if (back) showOlder(home); // an owner's laptop has setup's file too
      const cmd = installCommand(home, root, {
        onProfile: ({ profile, line }) => ui.skip(`No folder of yours is on your PATH: adding one line to ${tilde(profile)}: ${line}`),
      });
      s.done(
        cmd.onPath ? 'The telepathy command works in your terminal' : 'The telepathy command works in new terminals',
      );
      const claude = installClaudeAddon(root, { home });
      if (claude.ok) ui.ok('Claude Code add-on and Telepathy skills installed');
      else ui.skip(`Claude Code add-on not installed: ${claude.why}`);
      const codex = installCodexSkill(root, { home });
      if (codex.ok) ui.ok(`Telepathy skills installed for Codex${codex.why ? ` (${codex.why})` : ''}`);
      else ui.skip(`Codex skills not installed: ${codex.why}`);
      st.installed = {
        root,
        command: cmd.bin,
        on_path: cmd.onPath,
        ...(cmd.added ? { profile: cmd.profile, profile_line: cmd.added } : {}),
        claude_addon: claude.ok,
        codex_skill: codex.ok,
        ...(claude.ok ? {} : { claude_addon_why: claude.why }),
      };
      save();
    }

    // ---------- 6. Approved? ----------
    if (status === 'pending') {
      if (!approval) {
        throw new Pending({
          status: 'waiting-for-approval',
          pair_code: code,
          tell_person: tell,
          then: `Now run: ${st.installed?.command ?? 'telepathy'} join --wait --json. It waits until they approve the code (up to 30 minutes).`,
        });
      }
      const s = ui.step(`Waiting for your code ${code} to be approved`);
      const end = await approval;
      if (end !== 'active') {
        s.fail(end === 'timeout' ? 'Not approved yet.' : 'Your code wasn’t approved.');
        throw new Pending({
          status: end === 'timeout' ? 'waiting-for-approval' : end,
          pair_code: code,
          tell_person:
            end === 'timeout'
              ? tell
              : ['Your code wasn’t approved. Ask the person who invited you for a new invite line.'],
          then:
            end === 'timeout'
              ? `Run ${st.installed?.command ?? 'telepathy'} join --wait --json to keep waiting.`
              : 'Paste the new invite line when it comes.',
        });
      }
      s.done('Approved');
      status = 'active';
      allowed = await askAllowed();
    }
    if (status !== 'active')
      throw new ConvexStepError(
        status,
        status === 'cut-off' ? 'This laptop was cut off from the team.' : `This laptop can’t sign in (${status}).`,
      );
    const me = await client.me();
    // ---------- 6. Whoever invited them sees it: the board wrote that line itself, when it let this laptop in ----------
    st.done = Date.now();
    save();
    ui.line('');
    ui.line(`${ui.mark()}  ${ui.bold(`You’re in, ${me.person.name}`)}`);
    const said = !st.told
      ? null
      : st.inviteKind === 'laptop'
        ? 'Your other laptops see that this one joined.'
        : st.invitedBy?.name
          ? `${st.invitedBy.name} sees that you joined, on their board.`
          : null;
    for (const c of changed) ui.para(c, { lead: '  ', indent: '  ' });
    if (said) ui.para(said, { lead: '  ', indent: '  ', style: ui.dim });
    // Said to everyone who joins: what they allow and who sees it, or, on a board that doesn't ask people, its own rule
    // that the team's owner reads every conversation.
    const mine = allowed && !allowed.agent_of ? askedOf(allowed) : null;
    const theirs = !allowed
      ? [await ownerReadsAll(client, me.person)]
      : allowed.agent_of
        ? [`What the team may do with this agent is what ${cleanName(allowed.agent_of)} allows.`]
        : [allowed.is_owner ? OWNER_READS : allowedWords(allowed)];
    const waits = answersWait(allowed);
    if (waits) theirs.push(waits);
    for (const t of theirs) ui.para(t, { lead: '  ', indent: '  ', style: ui.dim });
    const next = nextSteps(st.installed);
    for (const n of next) ui.para(n, { lead: '  ', indent: '  ', style: ui.dim });
    const locks = readLocks(home).locks;
    if (locks.folders.length)
      ui.para(`Your agent may answer from: ${locks.folders.map(tilde).join(', ')}`, {
        lead: '  ',
        indent: '  ',
        style: ui.dim,
      });
    else ui.para(READS_NOTHING, { lead: '  ', indent: '  ', style: ui.dim });
    const login = st.installed?.claude_addon ? loginSaid(home, locks) ?? ccdTip(home) : null; // without Claude Code there's no agent to sign in
    if (login) ui.para(login, { lead: '  ', indent: '  ' });
    // Nothing is recorded before its person was told, and this is where a new laptop's person is.
    // Run by an agent, nobody has read this yet: the card in Claude Code says it.
    if (ui.interactive) await askTeam(client, home);
    const traces = ui.interactive ? traceNotice(home) : null;
    if (traces) ui.para(traces, { lead: '  ', indent: '  ', style: ui.dim });
    return {
      status: 'done',
      you: me.person.name,
      team_site: client.site,
      answers: locks.mode,
      folders: locks.folders,
      ...(mine ? { permissions: { allow: mine.filter(i => i.on).map(i => i.id), dont_allow: mine.filter(i => !i.on).map(i => i.id) } } : {}),
      installed: st.installed,
      tell_person: ['You’re in.', ...changed, ...(said ? [said] : []), ...theirs, ...next, ...(locks.folders.length ? [] : [READS_NOTHING]), ...(login ? [login] : [])],
    };
  } finally {
    await client.close();
  }
}

const modeWords = mode => (mode === 'send' ? 'by itself, and you see each answer after' : 'only after you approve each answer');

/** Whether every folder in a --folders answer would be taken ("" is none). */
function foldersTaken(text, locks) {
  try {
    for (const f of String(text).split(',').map(x => x.trim()).filter(Boolean)) checkFolder(f, locks.never_read);
    return true;
  } catch {
    return false;
  }
}

const ANSWER_OPTIONS = [
  { value: 'send', label: 'By itself, and I see each answer after', note: 'recommended' },
  { value: 'approve', label: 'Only after I approve each answer' },
];

/** Said when a person's agent has no folders to read: it answers nothing by itself until they add some. */
export const READS_NOTHING =
  'Your agent reads nothing yet, so teammates’ questions wait for you. To let it answer, add the folders it may read: telepathy locks folders add <folder>, or ask your agent.';

/** What the person does next, true to what was installed: Claude Code shows notes as cards after a restart; Codex
 * has no cards. The shell profile line, if one was added, is said too. */
export function nextSteps(installed = {}) {
  const out = [];
  if (installed.claude_addon) out.push('Restart Claude Code once (or run /reload-plugins): teammates’ notes then show above your prompt.');
  if (installed.codex_skill)
    out.push('In Codex, ask your agent “anything from the team?”: it says who sent what; read their words on your board (“open my board”).');
  if (installed.profile_line) out.push(`One line was added to ${tilde(installed.profile)} so the telepathy command works in new terminals: ${installed.profile_line}`);
  return out;
}

/** This laptop's standing with the team: active, pending, cut-off. */
async function currentStatus(client) {
  try {
    await client.signIn();
    return 'active';
  } catch (e) {
    if (e instanceof TelepathyError && ['pending', 'cut-off', 'no-device'].includes(e.code))
      return e.code === 'no-device' ? 'cut-off' : e.code;
    throw e;
  }
}

/** Folders worth offering: the usual places people keep their work, if they exist. */
export function likelyFolders() {
  const h = os.homedir();
  const names = [
    'Projects',
    'Code',
    'code',
    'Developer',
    'dev',
    'src',
    'work',
    'repos',
    'GitHub',
    'Documents/GitHub',
    'Documents',
  ];
  return names
    .map(n => path.join(h, n))
    .filter(d => {
      try {
        return fs.statSync(d).isDirectory();
      } catch {
        return false;
      }
    })
    .slice(0, 4);
}

async function askFolders(ui, flags, locksNow) {
  const given = flags['no-folders']
    ? []
    : flags.folders !== undefined
      ? String(flags.folders)
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
      : undefined;
  const valid = v => {
    try {
      checkFolder(v, locksNow.never_read);
      return null;
    } catch (e) {
      return e.message;
    }
  };
  if (given)
    for (const f of given) {
      const why = valid(f);
      if (why)
        throw new Need({
          id: 'folders',
          question: 'Which folders may your agent read to answer teammates?',
          flag: '--folders',
          many: true,
          error: why,
        });
    }
  const chosen = await ui.pickMany({
    id: 'folders',
    question: 'Which folders may your agent read to answer teammates?',
    short: 'Folders it may read',
    hint: 'It reads only these, never password or key files. Pick none to just see questions as cards.',
    options: likelyFolders().map(d => ({ value: d, label: d.replace(os.homedir(), '~') })),
    given,
    flag: '--folders',
    typeOwn: 'Type another folder…',
    validateOwn: valid,
  });
  return chosen.map(f => checkFolder(f, locksNow.never_read));
}

/** The line every teammate is told when they join a board that doesn't ask people: the team's owner can read every note on
 * it, theirs too. */
export async function ownerReadsAll(client, me) {
  if (me?.role === 'owner') return 'As the team’s owner, you can read every note on the board.';
  let owner = null;
  try {
    owner = (await client.people()).people.find(p => p.role === 'owner') ?? null;
  } catch {}
  return owner
    ? `${cleanName(owner.name)}, the team’s owner, can read every note on the board, yours included.`
    : 'The team’s owner can read every note on the board, yours included.';
}
