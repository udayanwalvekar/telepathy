// `telepathy setup`: the team's owner sets up their board, start to finish.
//
//   1. Four questions: the team's name; what it's for (a starting point for its rules); who's on it, with their emails
//      where the owner has them, the owner's own too (its ending is the team's: people with it say OK to what the team
//      asks for once, anyone else goes through the list when they join); whether the owner's agent answers teammates by
//      itself or waits for approval.
//   2. Convex: Convex's own sign-in link and code (the person accepts Convex's terms themselves), which Convex team,
//      then a project with a production deployment in the region nearest the owner's time zone, said out loud because
//      it can't change later. (Or Convex's temporary no-account project, or the team's own Convex server.)
//   3. Telepathy's functions go on the deployment; the deployment's own key makes the owner's first invite, and this
//      laptop joins with it. The deploy key stays only on this laptop (mode 600).
//   4. The starting point's rules and guidelines are saved, and an invite line is made for each teammate.
//   5. The `telepathy` command, the Claude Code add-on and the Telepathy skill (Claude and Codex) are installed.
//   6. The board opens in the browser, from a one-time link this laptop made (no code to check, since 0.1.2).
//
// Every step is saved as it finishes (~/.telepathy/setup.json), so running the same line again picks up where it
// stopped: after a sign-in, after an answer an agent had to go and ask for, or after Ctrl-C.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, homeDir, newInviteCode, parseToken } from '../client.js';
import { newer } from '../releases.js';
import { alone } from '../update.js';
import { sha256 } from '../crypto.js';
import { registerTouch } from '../touch-id.js';
import { ccdTip } from '../ccd-offer.js';
import { loginSaid } from '../claude-login.js';
import { DEFAULT_LOCKS, readLocks, writeLocks } from '../locks.js';
import { Pending, detectEmail, detectName, finish, laptopName, loadState, moveAside, saveState, showOlder } from './common.js';
import {
  ConvexStepError,
  DEPLOY_ACTIONS,
  acceptOptIns,
  adminCall,
  boardVersion,
  createDeployKey,
  forgetLogin,
  createProject,
  deploy,
  loginToken,
  optIns,
  ownerDir,
  provisionTemporary,
  readDeployKey,
  regionsFor,
  saveDeployKey,
  siteOf,
  startLogin,
  stopLogin,
  teams as convexTeams,
  waitForLogin,
  writeSecret,
} from './convex.js';
import { dropWaiting, stopIfOlder } from './older.js';
import {
  VERSION,
  cannotInstall,
  installApp,
  installClaudeAddon,
  installCodexSkill,
  installCommand,
  isOfficial,
  npxLine,
  openInBrowser,
  sourceFor,
} from './install.js';
import { READS_NOTHING, nextSteps } from './join.js';
import { OWNER_READS, emailFor, endingWords, keepTeam, parseTeam, saveEnding, teamWords } from './permissions.js';
import { REGIONS, regionFor } from './region.js';
import { STARTING_POINTS, USES, settingsFor } from './starting-points.js';
import { Need, UI, tilde } from './ui.js';
import { askTeam, traceNotice } from '../trace-cli.js';

const STATE = 'setup.json';
const people = s =>
  String(s ?? '')
    .split(/[,\n;]+| and /)
    .map(x => x.trim().replace(/\s+/g, ' '))
    .filter(x => x && !/^(none|nobody|no one|just me|-)$/i.test(x));
const slug = s =>
  String(s)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'team';

/** `telepathy setup [flags]`. Returns the process exit code. */
export async function runSetup(flags) {
  const ui = new UI({ json: !!flags.json });
  const home = homeDir();
  let result;
  try {
    result = await setup(flags, ui, home);
  } catch (e) {
    return finish(ui, e, null, { command: setupCommand(flags, home) });
  }
  return finish(ui, null, result, {});
}

/** How to run setup again: the same npx line (on a first run the `telepathy` command isn't installed yet). */
const setupCommand = (flags, home) =>
  npxLine(sourceFor(flags.source, loadState(home, STATE).source), flags.json ? 'setup --json' : 'setup');

async function setup(flags, ui, home) {
  ui.header(VERSION);
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13))
    throw new ConvexStepError('node', `Telepathy needs Node 22.13 or newer; this is ${process.versions.node}.`);
  const st = loadState(home, STATE);
  st.answers ??= {};
  st.done ??= {};
  const save = () => saveState(home, STATE, st);
  const A = st.answers;
  const spec = sourceFor(flags.source, st.source);
  const back = stopIfOlder(home, { spec, allow: flags['allow-older'], again: `telepathy setup${flags.json ? ' --json' : ''}`, board: true });
  // Before anything is made or kept: the Telepathy this laptop will install (and may tell teammates to) must be one npm
  // can install.
  const why = cannotInstall(home, spec);
  if (why)
    throw new ConvexStepError(
      'source',
      `Telepathy can’t be installed from ${spec} (${why}), so nothing was set up yet. Run the same command again with --source "<the package your setup line names>".`,
    );
  st.source = spec;
  // What teammates are told to install (the invite page's line). Only the official package at an exact version or
  // the official repo at a full commit: never a folder on this laptop, which wouldn't exist on theirs.
  if (flags['team-source'] !== undefined) {
    if (!isOfficial(flags['team-source']))
      throw new ConvexStepError(
        'team-source',
        'Teammates can only be told to install @udayanwalvekar/telepathy@<version> or github:udayanwalvekar/telepathy#<full 40-character commit>.',
      );
    st.teamSource = flags['team-source'];
  }
  if (!st.teamSource && isOfficial(spec)) st.teamSource = spec;
  choosePlace(flags, ui, home, st, save);
  // Answers given as flags are kept from the first run on, even when that run stops to ask something else.
  if (flags.name) A.name = flags.name;
  save();

  // ---------- 1. The four questions ----------
  if (!st.startedAt) {
    st.startedAt = Date.now();
    if (!flags.json && ui.interactive) {
      ui.line(ui.dim('A board for your team’s agents, on your Convex. Four questions, one sign-in.'));
      ui.line('');
    }
  }
  A.team = await ui.text({
    id: 'team',
    question: 'What’s your team called?',
    short: 'Team',
    hint: 'It shows on your board. You can change it later.',
    given: flags.team ?? A.team,
    flag: '--team',
    placeholder: 'e.g. Atlas',
    validate: v => (!v ? 'Give it a name' : v.length > 80 ? 'Up to 80 characters' : null),
  });
  save();
  A.use = await ui.pick({
    id: 'use',
    question: 'What’s it for?',
    short: 'For',
    hint: 'This picks your starting rules. Change any of them later by asking your agent.',
    options: USES.map(u => ({ value: u, label: STARTING_POINTS[u].label, note: STARTING_POINTS[u].note })),
    given: flags.use ?? A.use,
    flag: '--use',
  });
  save();
  if (A.use === 'other') {
    A.tasks = await ui.pick({
      id: 'tasks',
      question: 'Can teammates’ agents give each other tasks?',
      short: 'Tasks',
      hint: 'A task waits as a card. It runs by itself only while Code Red is on, on a laptop its person turned on for it. Each person can also say who may give them tasks.',
      options: [
        { value: 'none', label: 'No tasks, only notes and questions' },
        { value: 'group', label: 'Within a group', note: 'e.g. Design to Design' },
        { value: 'anyone', label: 'Anyone to anyone' },
      ],
      given: flags.tasks ?? A.tasks,
      flag: '--tasks',
    });
    save();
    A.guideline = await ui.text({
      id: 'guideline',
      question: 'One thing every agent on the team should keep in mind?',
      short: 'Guideline',
      hint: 'A sentence, like “Answer in plain words and say which file you mean.” Leave it empty for none.',
      given: flags.guideline ?? A.guideline,
      flag: '--guideline',
    });
    save();
  }
  if (A.use === 'solo') keepTeam(A, { ...parseTeam(people(flags.people)), people: [], emails: {} });
  else if (flags.people === undefined && A.people) ui.answered('People', teamWords(A) || 'none');
  else {
    // The owner's likely email is only offered: it counts when they say so.
    const suggested = detectEmail();
    const who = { me: flags.name ?? A.name ?? detectName(), suggested };
    const said = await ui
      .text({
        id: 'people',
        question: 'Who’s on it?',
        short: 'People',
        hint: 'Names, with emails if you have them, and your own. When they join, people with your email’s ending see what applies and say OK; anyone else ticks what they allow. Leave it empty to add people later.',
        initial: suggested ? `you <${suggested}>, ` : '',
        tidy: v => v.replace(/[\s,;]+$/, ''),
        validate: v => parseTeam(people(v), who).bad.join('. ') || null,
        given: flags.people,
        flag: '--people',
        placeholder: 'e.g. you <me@acme.com>, Meera <meera@acme.com>, Kabir',
      })
      .catch(e => {
        if (e instanceof Need)
          Object.assign(e.need, {
            answer: '--people "you <their email>, Meera <meera@acme.com>, Kabir"',
            more: { example: 'you <me@acme.com>, Meera <meera@acme.com>, Sam sam@outside.io, Kabir', ...(suggested ? { suggestion: `you <${suggested}>` } : {}) },
            then: `Ask the person who’s on the team, with each one’s email if they have it, and for their own work email.${suggested ? ` This computer suggests ${suggested} for them: offer it, and pass it only if they say it’s theirs.` : ''} Then run the same command again with --people "you <their email>, Meera <meera@acme.com>, Kabir" (names alone work too; "none" for nobody yet). The answers so far are kept.`,
          });
        throw e;
      });
    keepTeam(A, parseTeam(people(said), who));
    A.emailsAsked = true;
    save();
  }
  const answeredBefore = A.answers;
  A.answers = await ui.pick({
    id: 'answers',
    question: 'When a teammate’s agent asks yours something, should it answer by itself?',
    short: 'Your agent answers',
    hint: 'It answers only from folders you add after setup, and never opens password or key files.',
    options: [
      { value: 'send', label: 'By itself, and I see each answer after', note: 'recommended' },
      { value: 'approve', label: 'Only after I approve each answer' },
    ],
    given: flags.answers ?? A.answers,
    flag: '--answers',
  });
  save();
  A.name ??= flags.name ?? detectName();
  if (flags.name) A.name = flags.name;
  if (!A.name)
    A.name = await ui.text({
      id: 'name',
      question: 'What’s your name?',
      hint: 'Shown to your team.',
      flag: '--name',
      validate: v => (v ? null : 'Your name, please'),
    });
  save();

  // Run from a copy on this laptop (before Telepathy is published): which copy should teammates install?
  if (!st.teamSource) {
    st.teamSource = await ui.text({
      id: 'team-source',
      question: 'Which Telepathy should teammates install?',
      hint: `You’re running a copy on this laptop, which teammates don’t have. Give @udayanwalvekar/telepathy@${VERSION} once it’s published, or github:udayanwalvekar/telepathy#<the full commit>.`,
      flag: '--team-source',
      validate: v => (isOfficial(v) ? null : 'Only @udayanwalvekar/telepathy@<version> or github:udayanwalvekar/telepathy#<40-character commit>'),
    });
    save();
  }

  // ---------- 2. Where the board lives ----------
  {
    const c = new Client(home);
    if (c.joined && c.identity.url !== st.convex?.url)
      throw new ConvexStepError(
        'other-team',
        `This laptop is already on a Telepathy team (${c.site}). Telepathy runs one team per laptop for now.`,
      );
  }
  const target = await convexTarget(flags, ui, home, st, save);

  // ---------- 3. Telepathy on the deployment, and the owner's laptop joined ----------
  const client = new Client(home);
  try {
    // Older functions never go over newer ones by themselves. The board is asked, not only this laptop: another one of
    // the owner's may have moved it on.
    const known = st.done.deployedTo === target.url;
    const there = await boardVersion(target, { known });
    const ahead = [there, known ? st.done.deployedVersion : null].find(v => newer(v, VERSION));
    const kept =
      ahead && !flags['allow-older']
        ? `The team’s board runs Telepathy ${ahead}, newer than this ${VERSION}, so it was left as it is. To put ${VERSION} on it on purpose, run this again with --allow-older: what came after ${VERSION} then stops working for the whole team.`
        : null;
    if (kept) ui.skip(kept);
    else if (ahead || !known || st.done.deployedVersion !== VERSION) {
      const s = ui.step('Putting Telepathy on your Convex project');
      await alone(home, () =>
        deploy(home, target, {
          onLine: l =>
            /Deployed|Pushed|✔/.test(l) &&
            s.update(`Putting Telepathy on your Convex project · ${l.replace(/^✔\s*/, '').slice(0, 60)}`),
        }),
      );
      s.done('Telepathy is on your Convex project');
      // A newer version went up: teammates are told to install that one too, unless this run says otherwise.
      if (st.done.deployedVersion && !flags['team-source'] && isOfficial(spec) && isOfficial(st.teamSource)) st.teamSource = spec;
      st.done.deployedVersion = VERSION;
      st.done.deployedTo = target.url;
      save();
    }
    await adminCall(target, 'mutation', 'setup:configure', { team: A.team, ...(kept && !flags['team-source'] ? {} : { install: st.teamSource }) });

    const joined = client.joined; // before this run
    if (!client.joined) await client.resumeJoin(target.url, { name: A.name, site: siteOf(target) });
    if (!client.joined) {
      const code = newInviteCode();
      try {
        await adminCall(target, 'mutation', 'auth:ownerInvite', { hash: sha256(code) });
      } catch (e) {
        if (e.code === 'exists')
          throw new ConvexStepError(
            'has-owner',
            'That Convex project already has a Telepathy owner. Join it with an invite instead, or set up a new project.',
          );
        throw e;
      }
      const out = await client.join(target.url, code, { name: A.name, label: laptopName(), site: siteOf(target) });
      if (out.status !== 'active')
        throw new ConvexStepError('not-active', 'This laptop joined but isn’t active. Run setup again.');
      ui.ok(`You’re on the board as ${A.name}, on ${laptopName()}`);
    } else if (client.identity.url !== target.url) {
      throw new ConvexStepError(
        'other-team',
        `This laptop is already on another Telepathy team (${client.identity.url}).`,
      );
    }

    // Joined before, they keep the name they joined with, whatever --name says now: the board has no way to change one.
    const kept_name = joined && client.identity.name && client.identity.name !== A.name ? `“${A.name}” wasn’t used: a name on the board can’t be changed later.` : null;
    if (kept_name) {
      A.name = client.identity.name;
      save();
      ui.skip(`You’re on the board as ${A.name}. ${kept_name}`);
    }

    // Telepathy switches Code Red on with the owner's Touch ID: this Mac's key goes on the board now, beside the rest.
    // No window shows.
    const touch = registerTouch(home, target, laptopName()).then(() => null, e => e);

    // ---------- 4. Rules, your answers, invites ----------
    const point = settingsFor(A.use, { tasks: A.tasks, guideline: A.guideline });
    if (st.done.settingsFor !== JSON.stringify([A.team, A.use, A.tasks, A.guideline])) {
      await client.setSettings({
        team: A.team,
        startingPoint: A.use,
        rules: point.rules,
        guidelines: point.guidelines,
        goals: [],
      });
      st.done.settingsFor = JSON.stringify([A.team, A.use, A.tasks, A.guideline]);
      save();
      ui.ok(`Rules set for ${STARTING_POINTS[A.use].label.toLowerCase()}`);
    }
    // The owner's answer becomes their locks once. Running setup again keeps whatever they changed since (the same line
    // pasted again included), unless this run was given a different answer than before (--answers).
    const { locks } = readLocks(home);
    if (!fs.existsSync(path.join(home, 'locks.json')) || (flags.answers && flags.answers !== answeredBefore && locks.mode !== flags.answers))
      writeLocks(home, { ...DEFAULT_LOCKS, ...locks, mode: flags.answers ?? A.answers });

    await saveEnding(client, st, A, save);

    const invites = await refreshInvites({
      client,
      invites: readInvites(home),
      people: A.people,
      emails: A.emails,
      url: target.url,
      onWrite: all => writeSecret(invitesFile(home), JSON.stringify(all, null, 2)),
    });
    if (A.people.length)
      ui.ok(`${A.people.length === 1 ? 'An invite' : `${A.people.length} invites`} made: ${A.people.join(', ')}`);

    // ---------- 5. The command, the add-on and the skill ----------
    const installed = await installAll(ui, home, spec, st, save, back);

    const noTouch = await touch;
    if (!noTouch) ui.ok('Telepathy asks for your Touch ID on this Mac each time it switches Code Red on. SETUP.md says what that doesn’t stop');
    else if (noTouch.code === 'exists') ui.warn(`${noTouch.message} If that key is gone, see “If the Touch ID key is gone” in SETUP.md.`);
    else ui.warn(`Code Red can’t be switched on from here yet. ${noTouch.code === 'touch-id' ? noTouch.message.replace('Nothing changed. ', '') : 'Run setup again to try once more.'}`);

    // ---------- 6. The board ----------
    let board = null;
    if (!flags['no-board']) board = await openBoard(ui, client, flags, st, save);

    st.done.at ??= Date.now();
    save();
    const { folders, mode } = readLocks(home).locks;
    if (back) showOlder(home);
    if (ui.interactive) await askTeam(client, home);
    const r = handover(ui, { st, A, target, invites, point, installed, board, client, folders, mode, traces: ui.interactive ? traceNotice(home) : null, login: installed.claude_addon ? loginSaid(home) ?? ccdTip(home) : null, kept_name }); // no Claude Code: no agent to sign in
    return kept ? { ...r, tell_person: [kept, ...r.tell_person] } : r;
  } finally {
    await client.close();
  }
}

const invitesFile = home => path.join(ownerDir(home), 'invites.json');

/**
 * The invite line each person gets, checked with the board first. A saved line is shown again only if the board says
 * it's unused, made by 0.1.2 (in at once) and good for a while. Used: that person joined, or waits for their code to be
 * approved; no new line. Otherwise a new line, and one that might still work stops working in the same write. If the
 * board can't say where a line stands (the lookup fails, or an answer is missing), it stops: never a second line while
 * the first may still let someone in. Looked up 50 at a time. Returns the invites, saved after each change by onWrite.
 * Each carries its person's email from `emails` ({ name: email }): an unused line made with another one is replaced, and
 * someone who joined already gets theirs on the board.
 */
export async function refreshInvites({ client, invites, people, emails = {}, url, onWrite = () => {}, now = () => Date.now() }) {
  const saved = people.filter(n => invites[n]?.url === url && parseToken(invites[n].line).code);
  const hashOf = n => sha256(parseToken(invites[n].line).code);
  const states = {};
  const cantSay = why =>
    new ConvexStepError(
      'invites',
      'Couldn’t check your saved invite lines with your board, so no new line was made (an old one may still work). Run the same line again.',
      why,
    );
  for (let i = 0; i < saved.length; i += 50) {
    const batch = saved.slice(i, i + 50).map(hashOf);
    let r;
    try {
      r = await client.inviteStates(batch);
    } catch (e) {
      throw cantSay(String(e?.message ?? e));
    }
    for (const h of batch) {
      if (!r?.invites?.[h]?.state) throw cantSay(`no answer for one saved line (${r?.status ?? 'no status'})`);
      states[h] = r.invites[h];
    }
  }
  for (const name of people) {
    const had = invites[name];
    const st8 = saved.includes(name) ? states[hashOf(name)] : null;
    const email = emails[name];
    const newEmail = !!email && email !== had?.email;
    if (st8?.state === 'used') {
      const next = { ...had, joined: !st8.waiting, waiting: !!st8.waiting, ...(newEmail && (await emailFor(client, name, email)) ? { email } : {}) };
      if (JSON.stringify(next) !== JSON.stringify(had)) {
        invites[name] = next;
        onWrite(invites);
      }
      continue;
    }
    if (st8?.state === 'unused' && st8.instant && st8.expiresAt > now() + 15 * 60_000 && !newEmail) continue;
    // Confirmed gone (ran out, or the board doesn't have it), or still working (made before 0.1.2, nearly out, or with
    // another email): a still-working one is ended by the same write that makes its replacement.
    const made = await client.makeInvite({ name, ...(email ? { email } : {}), ...(st8?.state === 'unused' ? { replaces: hashOf(name) } : {}) });
    invites[name] = { line: client.inviteLine(made.token), at: now(), url, expiresAt: made.expiresAt, instant: made.instant, ...(email ? { email } : {}) };
    onWrite(invites);
  }
  return invites;
}
function readInvites(home) {
  try {
    return JSON.parse(fs.readFileSync(invitesFile(home), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Where the board lives, taken from the flags at the very start of a run, so a choice given on the first run (say
 * `--convex try`) still holds on the next one, after the agent went to ask a question. A different place than last
 * time (a real account after trying the temporary project) starts over there, keeping the answers: the old laptop
 * key, deploy key and invites are moved aside, not deleted.
 */
function choosePlace(flags, ui, home, st, save) {
  const C0 = st.convex ?? {};
  const wantUrl = flags['convex-url']?.replace(/\/+$/, '');
  const wantKind = wantUrl ? 'self-hosted' : flags.convex;
  if ((wantKind && C0.kind && wantKind !== C0.kind) || (wantUrl && C0.url && wantUrl !== C0.url)) {
    stopLogin(home);
    const where = moveAside(home, [
      'identity.json',
      'pass.json',
      'pins.json',
      'joining.json',
      'owner/deploy-key',
      'owner/admin-key',
      'owner/invites.json',
    ]);
    ui.skip(`Starting over in a new place; the old board’s keys are in ${tilde(where)}`);
    st.convex = {};
    st.done = {};
  }
  const C = (st.convex ??= {});
  if (wantKind) C.kind = wantKind;
  if (wantUrl) C.url = wantUrl;
  if (flags['convex-site']) C.site = flags['convex-site'].replace(/\/+$/, '');
  const adminKey = flags['convex-admin-key'] ?? process.env.TELEPATHY_CONVEX_ADMIN_KEY;
  if (adminKey) writeSecret(path.join(ownerDir(home), 'admin-key'), adminKey + '\n');
  save();
}

/** Makes (or finds again) the team's Convex deployment and the key to deploy to it. */
async function convexTarget(flags, ui, home, st, save) {
  const C = (st.convex ??= {});
  C.kind ??= 'account';
  save();

  if (C.kind === 'self-hosted') {
    let adminKey = null;
    try {
      adminKey = fs.readFileSync(path.join(ownerDir(home), 'admin-key'), 'utf8').trim();
    } catch {}
    if (!C.url || !adminKey)
      throw new Need({
        id: 'convex-url',
        question: C.url ? 'Your Convex server’s admin key?' : 'Your Convex server’s address and admin key?',
        hint: 'The address goes in --convex-url, and the admin key in TELEPATHY_CONVEX_ADMIN_KEY (or --convex-admin-key).',
        flag: C.url ? '--convex-admin-key' : '--convex-url',
      });
    ui.ok(`Your board lives on your own Convex server, ${C.url}`);
    return { kind: 'self-hosted', url: C.url, site: C.site, adminKey };
  }

  const key = readDeployKey(home);
  if (C.url && key) return { kind: C.kind, url: C.url, site: C.site, deployKey: key, deploymentName: C.deploymentName };

  if (C.kind === 'try') {
    const s = ui.step('Making a temporary Convex project (no account needed)');
    const t = await provisionTemporary(home);
    saveDeployKey(home, t.deployKey);
    Object.assign(C, { url: t.url, deploymentName: t.deploymentName, expiresAt: t.expiresAt, projectId: t.projectId });
    save();
    s.done(`Temporary Convex project ${t.deploymentName}`);
    ui.para(
      'It’s for trying Telepathy: it stops after a day and Convex deletes it after five. For a board you keep, run setup again with --convex account.',
      { lead: `${ui.amber('!')} `, indent: '  ' },
    );
    return { kind: 'try', url: t.url, deployKey: t.deployKey, deploymentName: t.deploymentName };
  }

  // The owner's own Convex account.
  let token = loginToken(home);
  if (!token) {
    const login = await startLogin(home, `Telepathy on ${laptopName()}`.slice(0, 60));
    const tell = [
      `Sign in to Convex to make your board: ${login.url}`,
      `Convex shows this code; check it matches: ${login.code}`,
      'New to Convex? Signing up is free, and you accept Convex’s terms there yourself.',
      `The code lasts ${login.expires}.`,
    ];
    if (!ui.interactive && !flags.wait) {
      throw new Pending({
        status: 'waiting-for-sign-in',
        url: login.url,
        code: login.code,
        tell_person: tell,
        then: `Once they’ve signed in (or now: it waits for the sign-in), run: ${setupCommand(flags, home)} --wait`,
      });
    }
    ui.line('');
    ui.line(ui.bold('Sign in to Convex'));
    ui.whole(`  ${ui.sky(login.url)}`);
    ui.line(`  Code: ${ui.bold(login.code)}  ${ui.dim('Convex shows it too; check they match.')}`);
    ui.line(ui.dim('  New to Convex? Signing up is free, and you accept its terms there yourself.'));
    if (ui.interactive && openInBrowser(login.url, { noOpen: flags['no-open'] }))
      ui.line(ui.dim('  Opened in your browser.'));
    const s = ui.step('Waiting for you to sign in');
    token = await waitForLogin(home);
    s.done('Signed in to Convex');
  }

  const terms = await optIns(token);
  if (terms.length) {
    const yes = await ui.pick({
      id: 'convex-terms',
      question: terms.map(t => t.message).join(' '),
      hint: 'Convex asks this of every new account: https://www.convex.dev/legal/tos',
      options: [
        { value: 'accept', label: 'I accept' },
        { value: 'decline', label: 'I don’t' },
      ],
      given: flags['accept-convex-terms'] ? 'accept' : undefined,
      flag: '--accept-convex-terms',
    });
    if (yes !== 'accept')
      throw new ConvexStepError(
        'terms',
        'Convex needs its terms accepted before it makes a project. Nothing was made.',
      );
    await acceptOptIns(token, terms);
  }

  // A project made on an earlier run whose deploy key didn't follow: make only the key.
  if (C.url && C.deploymentName) {
    const deployKey = await createDeployKey(token, C.deploymentName, 'telepathy-owner', { allowedActions: DEPLOY_ACTIONS });
    saveDeployKey(home, deployKey);
    await forgetLogin(home, token);
    return { kind: C.kind, url: C.url, deployKey, deploymentName: C.deploymentName };
  }

  // Which Convex team, asked before anything is made.
  let team = null;
  for (;;) {
    const list = await convexTeams(token);
    const options = [
      ...list.map(t => ({ value: t.slug, label: t.name, note: t.slug })),
      { value: 'new', label: 'A new team of its own', note: 'make it in Convex, then come back' },
    ];
    const pick = await ui.pick({
      id: 'convex-team',
      question: 'Which Convex team should your board go in?',
      short: 'Convex team',
      hint: 'A team of its own keeps its free allowance separate from your other projects.',
      options,
      given: flags['convex-team'] ?? C.team,
      flag: '--convex-team',
    });
    if (pick !== 'new') {
      team = list.find(t => t.slug === pick);
      break;
    }
    const url = 'https://dashboard.convex.dev';
    if (!ui.interactive)
      throw new Need({
        id: 'convex-team',
        question: `Make the new team at ${url} (team menu, top left: Create team), then pick it`,
        flag: '--convex-team',
        options: list.map(t => t.slug),
      });
    openInBrowser(url, { noOpen: flags['no-open'] });
    ui.line(`Make the team at ${url} (team menu at the top left, Create team). Then pick it here.`);
    flags['convex-team'] = undefined;
  }
  C.team = team.slug;
  save();

  // The region: can't be changed later, so it's said out loud.
  let { region, name, timeZone } = regionFor();
  if (flags.region) {
    region =
      flags.region in REGIONS
        ? flags.region
        : (Object.keys(REGIONS).find(k => REGIONS[k].toLowerCase().includes(String(flags.region).toLowerCase())) ??
          region);
    name = REGIONS[region];
  }
  const avail = await regionsFor(token, team.id);
  if (avail && avail.length && !avail.includes(region)) {
    ui.warn(`${name} isn’t open to this Convex team; using ${REGIONS[avail[0]] ?? avail[0]}.`);
    region = avail[0];
    name = REGIONS[region] ?? region;
  }
  ui.ok(`Your board will live in ${name}, the nearest Convex region to ${timeZone}. This can’t be changed later.`);

  const s = ui.step('Making your Convex project');
  const p = await createProject(token, team.id, `telepathy-${slug(st.answers.team)}`, region);
  Object.assign(C, {
    url: p.url,
    deploymentName: p.deploymentName,
    project: p.project,
    projectId: p.projectId,
    region,
  });
  save();
  // A key that can only deploy, set the project's settings and run Telepathy's own functions: not the whole account.
  const deployKey = await createDeployKey(token, p.deploymentName, 'telepathy-owner', { allowedActions: DEPLOY_ACTIONS });
  saveDeployKey(home, deployKey);
  // The account-wide Convex login isn't needed any more: it's taken back from Convex and deleted here.
  await forgetLogin(home, token);
  C.regionName = name;
  save();
  s.done(`Convex project ${p.project}, in ${name}`);
  return { kind: 'account', url: p.url, deployKey, deploymentName: p.deploymentName };
}

async function installAll(ui, home, spec, st, save, back) {
  const s = ui.step('Installing the telepathy command');
  const { root } = await alone(home, () => {
    if (back) dropWaiting(home);
    return installApp(home, spec, { older: back });
  });
  const cmd = installCommand(home, root, {
    onProfile: ({ profile, line }) => ui.skip(`No folder of yours is on your PATH: adding one line to ${tilde(profile)}: ${line}`),
  });
  s.done(
    cmd.onPath
      ? `The telepathy command works in your terminal`
      : `The telepathy command works in new terminals (one line in ${tilde(cmd.profile)})`,
  );
  const claude = installClaudeAddon(root, { home });
  if (claude.ok) ui.ok('Claude Code add-on and Telepathy skills installed');
  else ui.skip(`Claude Code add-on not installed: ${claude.why}`);
  const codex = installCodexSkill(root, { home });
  if (codex.ok) ui.ok(`Telepathy skills installed for Codex${codex.why ? ` (${codex.why})` : ''}`);
  else ui.skip(`Codex skills not installed: ${codex.why}`);
  // What was put where, kept so a later run can say it again (the profile line was said before it was written).
  const had = st.done.installed ?? {};
  const profile = cmd.added ? { profile: cmd.profile, profile_line: cmd.added } : had.profile_line ? { profile: had.profile, profile_line: had.profile_line } : {};
  st.done.installed = { root, command: cmd.bin, claude: claude.ok, codex: codex.ok, ...profile };
  save();
  return {
    command: cmd.bin,
    on_path: cmd.onPath,
    claude_addon: claude.ok,
    codex_skill: codex.ok,
    root,
    ...profile,
    ...(claude.ok ? {} : { claude_addon_why: claude.why }),
  };
}

const BOARD_WAIT_MS = Number(process.env.TELEPATHY_BOARD_WAIT_MS) || 10_000;

/** Opens the owner's board in their browser, from a one-time link this laptop made: the link is the sign-in. */
async function openBoard(ui, client, flags, st, save) {
  if (st.done.boardApproved && !flags.board) return { approved: true, site: client.site };
  const link = await client.boardLink();
  // Opened in the browser whoever runs setup, a person or their agent (--json), unless told not to. An agent's run
  // opens it once: a later run (an update, say) doesn't open another tab unless asked (--board).
  const again = !ui.interactive && st.done.boardOpened && !flags.board;
  const opened = !again && openInBrowser(link.url, { noOpen: flags['no-open'] });
  if (!ui.interactive) {
    if (opened) {
      st.done.boardOpened = true;
      save();
      // A short wait for the browser to use the link.
      const end = Date.now() + BOARD_WAIT_MS;
      let state = null;
      try {
        while (Date.now() < end) {
          state = await client.linkState(link.hash);
          if (state.state === 'approved' || state.state === 'gone') break;
          await new Promise(r => setTimeout(r, 500));
        }
      } catch {} // the board didn't say: the browser has the link all the same
      if (state?.state === 'approved') {
        st.done.boardApproved = true;
        save();
        return { approved: true, opened: true, site: client.site, tell_person: ['Your board is open in your browser.'] };
      }
      // The browser has the link; it works once, so it isn't handed out a second time.
      return {
        approved: false,
        opened: true,
        expires_at: link.expiresAt,
        tell_person: ['Your board is opening in your browser. If it doesn’t show, ask your agent to open your board.'],
      };
    }
    return {
      approved: false,
      opened: false,
      link: link.url,
      expires_at: link.expiresAt,
      tell_person: [`Open your board: ${link.url}`, 'It works once, for five minutes.'],
    };
  }
  ui.line('');
  ui.line(ui.bold('Your board'));
  ui.whole(`  ${ui.sky(link.url)}`);
  ui.line(
    ui.dim(opened ? '  Opened in your browser.' : '  Open it in your browser. It works once, for five minutes.'),
  );
  const s = ui.step('Waiting for your browser');
  let state = null;
  const end = Date.now() + 5 * 60_000;
  while (Date.now() < end) {
    state = await client.linkState(link.hash);
    if (state.state === 'approved' || state.state === 'gone') break;
    await new Promise(r => setTimeout(r, 1000));
  }
  if (state?.state === 'approved') {
    st.done.boardApproved = true;
    save();
    s.done('Board open in your browser');
    return { approved: true, site: client.site };
  }
  s.fail('The browser didn’t open the board. Ask your agent to “open my board” any time.');
  return { approved: false, link: link.url };
}

function handover(ui, { st, A, target, invites, point, installed, board, client, folders = [], mode = A.answers, traces, login, kept_name }) {
  const lines = A.people.map(n => ({
    name: n,
    ...(A.emails?.[n] ? { email: A.emails[n] } : {}),
    line: invites[n]?.joined || invites[n]?.waiting ? null : invites[n]?.line,
    ...(invites[n]?.joined ? { joined: true } : {}),
    ...(invites[n]?.waiting ? { waiting: true } : {}),
  }));
  const toSend = lines.filter(l => l.line);
  ui.line('');
  ui.line(`${ui.mark()}  ${ui.bold(`${A.team} is set up`)}`);
  ui.line('');
  ui.line(ui.bold('The rules, in plain words'));
  for (const p of point.plain) ui.para(p, { lead: `  ${ui.dim('·')} `, indent: '    ' });
  // Setup asks no folders (four questions), so until some are added the agent reads nothing and answers nothing.
  const answering = folders.length
    ? mode === 'send'
      ? 'Your agent answers teammates by itself; you see each answer after.'
      : 'Your agent’s answers wait for your approval.'
    : mode === 'send'
      ? 'Once it has folders to read, your agent answers teammates by itself; you see each answer after.'
      : 'Once it has folders to read, your agent’s answers wait for your approval.';
  ui.para(answering, { lead: `  ${ui.dim('·')} `, indent: '    ' });
  if (!folders.length) ui.para(READS_NOTHING, { lead: `  ${ui.dim('·')} `, indent: '    ' });
  if (login) ui.para(login, { lead: `  ${ui.dim('·')} `, indent: '    ' });
  ui.para('Change any of it by asking your agent, like “let Design give tasks to Product”.', {
    lead: '  ',
    indent: '  ',
    style: ui.dim,
  });
  if (toSend.length) {
    ui.line('');
    ui.line(ui.bold('Send each person their own line'));
    ui.para('They paste it into their Claude, and they’re in. Each line works once, for one day, so send it only to them. Your board shows you when they join.', {
      lead: '  ',
      indent: '  ',
      style: ui.dim,
    });
    for (const l of toSend) {
      ui.line(`  ${l.name}${l.email ? ui.dim(` (${l.email})`) : ''}:`);
      ui.whole(`    ${ui.sky(l.line)}`);
    }
  }
  for (const l of lines.filter(x => x.joined)) ui.ok(`${l.name} already joined`);
  for (const l of lines.filter(x => x.waiting))
    ui.skip(`${l.name} used their line and is waiting for your approval: telepathy pending shows their code`);
  if (st.convex.kind === 'try') {
    ui.line('');
    ui.para('This board is on a temporary Convex project, for trying Telepathy: it stops after a day.', {
      lead: `${ui.amber('!')} `,
      indent: '  ',
    });
  }
  const next = nextSteps(installed);
  const where =
    st.convex.kind === 'account' && st.convex.regionName
      ? `Your board lives in Convex’s ${st.convex.regionName} region. That can’t be changed later.`
      : null;
  const { endings } = st.done;
  const ending = endingWords(A, endings);
  const reads = endings === undefined ? READS_ALL : OWNER_READS;
  ui.line('');
  ui.para(reads, { style: ui.dim });
  if (ending) ui.para(ending, { style: ui.dim });
  for (const n of next) ui.para(n, { style: ui.dim });
  if (traces) ui.para(traces, { style: ui.dim });
  return {
    status: 'done',
    team: A.team,
    starting_point: A.use,
    you: A.name,
    board: {
      site: client.site,
      approved: !!board?.approved,
      ...(board && 'opened' in board ? { opened: board.opened } : {}),
      ...(board?.link ? { link: board.link } : {}),
      ...(board?.expires_at ? { expires_at: board.expires_at } : {}),
    },
    convex: {
      kind: st.convex.kind,
      url: target.url,
      deployment: st.convex.deploymentName ?? null,
      region: st.convex.region ?? null,
      region_name: st.convex.regionName ?? null,
      ...(st.convex.expiresAt ? { expires_at: st.convex.expiresAt } : {}),
    },
    rules: point.plain,
    answers: mode,
    folders,
    invites: lines,
    installed,
    teammates_install: st.teamSource,
    tell_person: [
      `You’re on the board as ${A.name}.${kept_name ? ` ${kept_name}` : ''}`,
      ...(where ? [where] : []),
      reads,
      ...(ending ? [ending] : []),
      ...(toSend.length
        ? ['Send each teammate their own invite line (below), only to them: it works once, for a day. They paste it into their Claude.']
        : []),
      ...(board?.tell_person ?? []),
      ...next,
      ...(folders.length ? [] : [READS_NOTHING]),
      ...(login ? [login] : []),
    ],
    ...(board?.then ? { then: board.then } : {}),
  };
}

/** Said to the owner of a board that doesn't ask people; teammates are told the same when they join (join.js ownerReadsAll). */
const READS_ALL = 'As the team’s owner, you can read every note on the board. Teammates are told so when they join.';

export { slug, people as parsePeople };
