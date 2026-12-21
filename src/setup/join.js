// `telepathy join <invite link>`: a teammate joins, start to finish.
//
//   1. Finds the team's project from the invite link (<site>/join#<code>; the code never reaches a server).
//   2. Makes this laptop's key (it never leaves the laptop) and joins with the invite.
//   3. Shows the pairing code: the person who invited them checks it matches and approves it. A forwarded invite gets
//      nobody in.
//   4. Asks their two questions while they wait: which folders their agent may read to answer teammates, and whether
//      answers go by themselves or wait for them. Saved as their locks (~/.telepathy/locks.json, mode 600).
//   5. Installs the `telepathy` command, the Claude Code add-on and the Telepathy skill (Claude and Codex).
//   6. Waits for the approval, then they're in.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, TelepathyError, homeDir } from '../client.js';
import { DEFAULT_LOCKS, checkFolder, readLocks, writeLocks } from '../locks.js';
import { Pending, finish, laptopName, loadState, moveAside, saveState } from './common.js';
import { ConvexStepError } from './convex.js';
import {
  VERSION,
  installApp,
  installClaudeAddon,
  installCodexSkill,
  installCommand,
  npxLine,
  sourceSpec,
} from './install.js';
import { Need, UI, tilde } from './ui.js';

const STATE = 'join.json';

/** The invite link inside whatever was pasted: the whole line, the link, or the link in quotes. */
export function parseInvite(text) {
  const m = /(https?:\/\/[^\s"'<>]+?)\/join\/?#(tp_[0-9a-f]{32})/.exec(String(text ?? ''));
  if (!m) return null;
  return { site: m[1].replace(/\/+$/, ''), code: m[2], link: `${m[1].replace(/\/+$/, '')}/join#${m[2]}` };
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
  return info;
}

export async function runJoin(words, flags) {
  const ui = new UI({ json: !!flags.json });
  const home = homeDir();
  // How to run it again: the same npx line (on a first run the `telepathy` command isn't installed yet).
  const spec = loadState(home, STATE).install || sourceSpec(flags.source);
  const command = npxLine(spec, `join "<the invite link>"${flags.json ? ' --json' : ''}`);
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
  // Answers given as flags are kept from the first run on, even when that run stops to ask something else.
  st.given = {
    ...st.given,
    ...(flags.answers ? { answers: flags.answers } : {}),
    ...(flags.folders !== undefined ? { folders: flags.folders } : {}),
    ...(flags['no-folders'] ? { folders: '' } : {}),
  };
  save();
  const given = st.given;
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
      const s = ui.step('Joining the team');
      const out = await client.join(info.cloud, inv.code, { label: laptopName(), site: info.site || inv.site });
      Object.assign(st, {
        site: info.site || inv.site,
        install: info.install,
        code: inv.code,
        pairCode: out.pairCode,
        name: out.person.name,
        joinedAt: Date.now(),
      });
      save();
      s.done(`Joined as ${out.person.name}. This laptop’s key stays on this laptop.`);
    } else if (inv && client.site !== inv.site) {
      throw new ConvexStepError('other-team', `This laptop is already on another Telepathy team (${client.site}).`);
    }

    // ---------- 3. The pairing code, and the approval, waited for live ----------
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

    // ---------- 4. Their two questions (while they wait) ----------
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
      try {
        mode = await ui.pick({
          id: 'answers',
          question: 'When a teammate’s agent asks yours something, should it answer by itself?',
          short: 'Your agent answers',
          hint: 'Only from the folders you picked. It never opens password or key files.',
          options: [
            { value: 'send', label: 'By itself, and I see each answer after', note: 'recommended' },
            { value: 'approve', label: 'Only after I approve each answer' },
          ],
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
    }

    // ---------- 5. The command, the add-on and the skill ----------
    if (!st.installed) {
      const spec = st.install || flags.source || process.env.TELEPATHY_SOURCE;
      const s = ui.step('Installing the telepathy command');
      const { root } = installApp(home, spec || `@udayanwalvekar/telepathy@${VERSION}`);
      const cmd = installCommand(home, root);
      s.done(
        cmd.onPath ? 'The telepathy command works in your terminal' : 'The telepathy command works in new terminals',
      );
      const claude = installClaudeAddon(root);
      if (claude.ok) ui.ok('Claude Code add-on and Telepathy skill installed');
      else ui.skip(`Claude Code add-on not installed: ${claude.why}`);
      const codex = installCodexSkill(root);
      if (codex.ok) ui.ok('Telepathy skill installed for Codex');
      else ui.skip(`Codex skill not installed: ${codex.why}`);
      st.installed = { root, command: cmd.bin, on_path: cmd.onPath, claude_addon: claude.ok, codex_skill: codex.ok };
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
    }
    if (status !== 'active')
      throw new ConvexStepError(
        status,
        status === 'cut-off' ? 'This laptop was cut off from the team.' : `This laptop can’t sign in (${status}).`,
      );
    const me = await client.me();
    st.done = Date.now();
    save();
    ui.line('');
    ui.line(`${ui.mark()}  ${ui.bold(`You’re in, ${me.person.name}`)}`);
    ui.para('Restart Claude Code once (or run /reload-plugins): teammates’ notes then show above your prompt.', {
      lead: '  ',
      indent: '  ',
      style: ui.dim,
    });
    const locks = readLocks(home).locks;
    if (locks.folders.length)
      ui.para(`Your agent may answer from: ${locks.folders.map(tilde).join(', ')}`, {
        lead: '  ',
        indent: '  ',
        style: ui.dim,
      });
    return {
      status: 'done',
      you: me.person.name,
      team_site: client.site,
      answers: locks.mode,
      folders: locks.folders,
      installed: st.installed,
      tell_person: [
        'You’re in. Restart Claude Code once (or /reload-plugins) to see teammates’ notes above the prompt.',
      ],
    };
  } finally {
    await client.close();
  }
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
