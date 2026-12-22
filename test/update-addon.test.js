// What goes with an update on a laptop: the Claude Code add-on and the Codex skills move to the version that came with
// the new copy, and nothing the person removed, switched off or changed comes back. The real `claude`, always on a
// throwaway person's own config folder; the update itself is played by putting a newer copy in the installed one's
// place, as the swap does (test/update.test.js does the whole of it).
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, person } from './sandbox.js';

const people = [];
after(() => people.forEach(p => p.cleanup()));

/** A person whose installed copy is at `version`: only what the add-on and the skills come from. */
function laptop(name, version) {
  const p = person(name);
  people.push(p);
  p.app = path.join(p.tp, 'app', 'node_modules', '@udayanwalvekar', 'telepathy');
  p.put = (v, change) => {
    fs.rmSync(p.app, { recursive: true, force: true });
    fs.mkdirSync(p.app, { recursive: true });
    for (const f of ['.claude-plugin', 'plugin', 'package.json']) fs.cpSync(path.join(ROOT, f), path.join(p.app, f), { recursive: true });
    for (const f of ['package.json', 'plugin/.claude-plugin/plugin.json']) {
      const at = path.join(p.app, f);
      fs.writeFileSync(at, fs.readFileSync(at, 'utf8').replace(/"version": "[^"]+"/, `"version": "${v}"`));
    }
    change?.(p.app);
  };
  p.put(version);
  return p;
}

/** Calls one function of src/setup/install.js as this person, in a program of its own. */
function call(p, fn, env = p.env) {
  if (!p.home.startsWith(path.dirname(p.root) + path.sep)) throw new Error('refusing: not a sandbox');
  const js = `const m = await import(process.argv[1]); console.log(JSON.stringify(m[process.argv[2]](process.argv[3], { home: process.argv[4] })));`;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', js, path.join(ROOT, 'src', 'setup', 'install.js'), fn, p.app, p.tp], {
    env,
    cwd: p.home,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}
/** The helper runs updates, and nothing of a chat's Claude Code settings is in its environment. */
const asHelper = p => Object.fromEntries(Object.entries(p.env).filter(([k]) => !k.startsWith('CLAUDE')));
const claude = (p, args, env = p.env) => {
  const r = spawnSync('claude', ['plugin', ...args], { env, cwd: p.home, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
};
const json = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const addonVersion = dir => json(path.join(dir, 'plugins', 'installed_plugins.json')).plugins['telepathy@telepathy']?.[0].version;
const enabled = dir => json(path.join(dir, 'settings.json')).enabledPlugins?.['telepathy@telepathy'];

const probe = person('probe');
people.push(probe);
const noClaude = fs.existsSync(path.join(probe.root, 'claude-bin', 'claude')) ? false : 'Claude Code isn’t on this computer';

describe('the Claude Code add-on after an update', { skip: noClaude }, () => {
  it('moves to the new version', () => {
    const p = laptop('nina', '0.1.3');
    const dir = path.join(p.home, '.claude');
    assert.equal(call(p, 'installClaudeAddon').ok, true);
    assert.equal(addonVersion(dir), '0.1.3');
    p.put('0.1.4');
    assert.deepEqual(call(p, 'refreshClaudeAddon', asHelper(p)), { updated: [dir] });
    assert.equal(addonVersion(dir), '0.1.4');
    assert.equal(enabled(dir), true);
  });

  it('setup run again over an older add-on moves it too', () => {
    const p = laptop('vikram', '0.1.3');
    assert.equal(call(p, 'installClaudeAddon').ok, true);
    p.put('0.1.4');
    assert.equal(call(p, 'installClaudeAddon').ok, true);
    assert.equal(addonVersion(path.join(p.home, '.claude')), '0.1.4');
  });

  it('one the person removed stays removed; one they switched off stays off', () => {
    const p = laptop('kabir', '0.1.3');
    const dir = path.join(p.home, '.claude');
    call(p, 'installClaudeAddon');
    claude(p, ['disable', 'telepathy@telepathy']);
    p.put('0.1.4');
    assert.deepEqual(call(p, 'refreshClaudeAddon', asHelper(p)), { updated: [dir] });
    assert.equal(addonVersion(dir), '0.1.4');
    assert.equal(enabled(dir), false, 'still switched off');
    claude(p, ['uninstall', 'telepathy@telepathy']);
    p.put('0.1.5');
    assert.deepEqual(call(p, 'refreshClaudeAddon', asHelper(p)), { updated: [] });
    assert.equal(addonVersion(dir), undefined, 'still removed');
    assert.notEqual(enabled(dir), true);
  });

  it('goes to the Claude config folder setup used, not the usual one', () => {
    const p = laptop('meera', '0.1.3');
    const work = path.join(p.home, 'claude-work');
    call(p, 'installClaudeAddon', { ...p.env, CLAUDE_CONFIG_DIR: work });
    assert.deepEqual(json(path.join(p.tp, 'claude-addon.json')), { config_dirs: [work] });
    p.put('0.1.4');
    assert.deepEqual(call(p, 'refreshClaudeAddon', asHelper(p)), { updated: [work] });
    assert.equal(addonVersion(work), '0.1.4');
    assert.ok(!fs.existsSync(path.join(p.home, '.claude', 'plugins', 'installed_plugins.json')), 'nothing put in the usual folder');
  });

  it('a laptop from before the folder was written down: the folder of the chat that runs the update, then written down', () => {
    const p = laptop('rohan', '0.1.3');
    const work = path.join(p.home, 'claude-work');
    const env = { ...p.env, CLAUDE_CONFIG_DIR: work };
    call(p, 'installClaudeAddon', env);
    fs.rmSync(path.join(p.tp, 'claude-addon.json'));
    p.put('0.1.4');
    assert.deepEqual(call(p, 'refreshClaudeAddon', env), { updated: [work] });
    assert.equal(addonVersion(work), '0.1.4');
    assert.deepEqual(json(path.join(p.tp, 'claude-addon.json')), { config_dirs: [work] });
  });

  it('a “telepathy” add-on from somewhere else isn’t touched', () => {
    const p = laptop('asha', '0.1.3');
    const own = path.join(p.home, 'my-telepathy');
    fs.cpSync(p.app, own, { recursive: true });
    claude(p, ['marketplace', 'add', own]);
    claude(p, ['install', 'telepathy@telepathy']);
    p.put('0.1.4');
    const manifest = path.join(own, 'plugin', '.claude-plugin', 'plugin.json');
    fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replace('0.1.3', '0.1.9'));
    assert.deepEqual(call(p, 'refreshClaudeAddon', asHelper(p)), { updated: [] });
    assert.equal(addonVersion(path.join(p.home, '.claude')), '0.1.3');
  });
});

describe('the Codex skills after an update', () => {
  const skill = (p, name) => path.join(p.home, '.codex', 'skills', name, 'SKILL.md');
  const newWords = app => {
    for (const name of ['telepathy', 'telepathy-locks']) fs.appendFileSync(path.join(app, 'plugin', 'skills', name, 'SKILL.md'), `\nNew in this version.\n`);
  };

  it('move to the new version, and can move again after that', () => {
    const p = laptop('riya', '0.1.3');
    assert.equal(call(p, 'installCodexSkill').ok, true);
    p.put('0.1.4', newWords);
    assert.deepEqual(call(p, 'refreshCodexSkills').updated.sort(), [skill(p, 'telepathy'), skill(p, 'telepathy-locks')].sort());
    assert.match(fs.readFileSync(skill(p, 'telepathy'), 'utf8'), /In Codex:[\s\S]*New in this version\./);
    assert.deepEqual(call(p, 'refreshCodexSkills').updated, [], 'nothing left to change');
    p.put('0.1.5');
    assert.equal(call(p, 'refreshCodexSkills').updated.length, 2);
    assert.doesNotMatch(fs.readFileSync(skill(p, 'telepathy'), 'utf8'), /New in this version/);
  });

  it('one the person changed is left as it is, and one they deleted stays deleted', () => {
    const p = laptop('tara', '0.1.3');
    call(p, 'installCodexSkill');
    fs.appendFileSync(skill(p, 'telepathy'), '\nMy own line.\n');
    const mine = fs.readFileSync(skill(p, 'telepathy'), 'utf8');
    fs.rmSync(path.dirname(skill(p, 'telepathy-locks')), { recursive: true });
    p.put('0.1.4', newWords);
    assert.deepEqual(call(p, 'refreshCodexSkills').updated, []);
    assert.equal(fs.readFileSync(skill(p, 'telepathy'), 'utf8'), mine);
    assert.ok(!fs.existsSync(skill(p, 'telepathy-locks')));
  });

  it('nothing happens on a laptop where setup never wrote them', () => {
    const p = laptop('omar', '0.1.3');
    assert.deepEqual(call(p, 'refreshCodexSkills').updated, []);
    assert.ok(!fs.existsSync(skill(p, 'telepathy')));
  });
});
