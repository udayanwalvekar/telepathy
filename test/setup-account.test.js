// The owner's own Convex account, end to end, without a real account: a stand-in for Convex's platform API (teams,
// terms, projects, deploy keys) and a stand-in for the `convex` command whose sign-in prints Convex's real words (as
// captured from the real one) and whose deploy goes to a brand-new local Convex server. The checks: setup shows
// Convex's own link and code and stops for the agent to show them; the person accepts Convex's terms themselves
// (nothing is accepted without that answer); it asks which Convex team before making anything; the region comes from
// the time zone and is said out loud (in the agent's tell_person too); the deploy key can only deploy and run
// Telepathy's own functions, and is kept only in Telepathy's folder; Telepathy's own Convex login is taken back and
// deleted once that key is saved; and the person's own Convex login (~/.convex) is never read or changed.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { ROOT, person } from './sandbox.js';

const skip = !backendBinary() && 'no Convex backend binary cached';
const TEAM_SOURCE = 'github:udayanwalvekar/telepathy#0123456789abcdef0123456789abcdef01234567';
const DEPLOY_ACTIONS = [
  'deployment:deploy',
  'deployment:env:view',
  'deployment:env:write',
  'deployment:functions:runInternalQueries',
  'deployment:functions:runInternalMutations',
];

describe('setup on the owner’s own Convex account', { skip }, () => {
  let backend, platform, owner, fakeBin, fakeDir;
  const seen = { auth: [], created: [], accepted: 0, keys: 0, keyBodies: [], revoked: [] };
  let accepted = false;

  before(async () => {
    backend = await freshBackend();
    owner = person('account-owner');
    // The person's own Convex login, which Telepathy must never touch.
    fs.mkdirSync(path.join(owner.home, '.convex'), { recursive: true });
    fs.writeFileSync(
      path.join(owner.home, '.convex', 'config.json'),
      JSON.stringify({ accessToken: 'their-own-login' }),
    );
    platform = http.createServer((req, res) => {
      let body = '';
      req.on('data', b => (body += b));
      req.on('end', () => {
        seen.auth.push(req.headers.authorization ?? '');
        const send = (code, obj) => {
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (req.headers.authorization !== 'Bearer tok_from_sign_in')
          return send(401, { code: 'Unauthorized', message: 'bad token' });
        const u = req.url;
        if (u === '/api/check_opt_ins')
          return send(200, {
            optInsToAccept: accepted ? [] : [{ optIn: 'tos', message: 'Please accept the Convex Terms of Service.' }],
          });
        if (u === '/api/accept_opt_ins') {
          seen.accepted++;
          accepted = JSON.parse(body).optInsAccepted.includes('tos');
          return send(200, {});
        }
        if (u === '/api/teams')
          return send(200, [
            { id: 11, name: 'Udayan', slug: 'udayan' },
            { id: 12, name: 'Telepathy', slug: 'telepathy-board' },
          ]);
        if (u === '/v1/teams/12/list_deployment_regions')
          return send(200, {
            items: ['aws-us-east-1', 'aws-eu-west-1', 'aws-ca-central-1', 'aws-ap-southeast-2'].map(name => ({
              name,
              displayName: name,
              available: true,
            })),
          });
        if (u === '/v1/teams/12/create_project') {
          seen.created.push(JSON.parse(body));
          return send(200, {
            projectId: 99,
            id: 99,
            slug: 'telepathy-atlas',
            deploymentName: 'quiet-fox-123',
            deploymentUrl: backend.url,
          });
        }
        if (u === '/v1/delete_personal_access_token') {
          seen.revoked.push(JSON.parse(body));
          return send(200, {});
        }
        if (u === '/v1/deployments/quiet-fox-123/create_deploy_key') {
          seen.keys++;
          seen.keyBodies.push(JSON.parse(body));
          // The stand-in hands out the local server's own key, so the rest of setup runs for real.
          return send(200, { deployKey: backend.adminKey });
        }
        send(404, { code: 'NotFound', message: u });
      });
    });
    await new Promise(r => platform.listen(0, '127.0.0.1', r));
    // The stand-in `convex` command.
    fakeDir = fs.mkdtempSync(path.join(owner.root, 'fake-convex-'));
    fs.writeFileSync(
      path.join(fakeDir, 'config.json'),
      JSON.stringify({ url: backend.url, realBin: path.join(ROOT, 'node_modules', 'convex', 'bin', 'main.js') }),
    );
    fakeBin = path.join(fakeDir, 'convex.mjs');
    fs.writeFileSync(
      fakeBin,
      `import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(fakeDir, 'config.json'))}, 'utf8'));
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'login') {
  fs.appendFileSync(${JSON.stringify(path.join(fakeDir, 'calls.txt'))}, JSON.stringify({ args: rest, home: process.env.HOME }) + '\\n');
  console.log('Visit https://auth.convex.dev/device?user_code=QWER-TYUI to finish logging in.');
  console.log('You should see the following code which expires in 299 seconds: QWER-TYUI');
  setTimeout(() => {
    fs.mkdirSync(path.join(process.env.HOME, '.convex'), { recursive: true });
    fs.writeFileSync(path.join(process.env.HOME, '.convex', 'config.json'), JSON.stringify({ accessToken: 'tok_from_sign_in' }));
    // What the real one does with no terminal (convex 1.52.0, login.js): the token is saved, then the terms question
    // can't be asked, and it stops.
    console.log('Please accept the Convex Terms of Service.');
    console.error('Cannot prompt for input in non-interactive terminals. (Please accept the Convex Terms of Service.)');
    process.exit(1);
  }, 1500);
} else if (cmd === 'deploy') {
  const env = { ...process.env, CONVEX_SELF_HOSTED_URL: cfg.url, CONVEX_SELF_HOSTED_ADMIN_KEY: process.env.CONVEX_DEPLOY_KEY };
  delete env.CONVEX_DEPLOY_KEY;
  const r = spawnSync(process.execPath, [cfg.realBin, 'deploy', ...rest], { env, stdio: 'inherit' });
  process.exit(r.status ?? 1);
} else process.exit(2);
`,
    );
  });
  after(async () => {
    owner?.cleanup();
    await new Promise(r => platform?.close(r));
    await backend?.stop();
  });

  const run = args =>
    owner.run(['setup', '--json', '--source', ROOT, '--team-source', TEAM_SOURCE, '--name', 'Udayan', '--no-board', ...args], {
      extraEnv: { TELEPATHY_CONVEX_API: `http://127.0.0.1:${platform.address().port}`, TELEPATHY_CONVEX_BIN: fakeBin },
    });

  it('shows Convex’s own sign-in link and code, then stops so the agent can show them', async () => {
    const r = await run(['--team', 'Atlas', '--use', 'solo', '--answers', 'send']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.status, 'waiting-for-sign-in', JSON.stringify(r.json));
    assert.equal(r.json.url, 'https://auth.convex.dev/device?user_code=QWER-TYUI');
    assert.equal(r.json.code, 'QWER-TYUI');
    assert.match(r.json.tell_person.join('\n'), /accept Convex’s terms there yourself/);
    const call = JSON.parse(fs.readFileSync(path.join(fakeDir, 'calls.txt'), 'utf8').trim().split('\n')[0]);
    assert.deepEqual(call.args.slice(0, 1), ['--device-name']);
    assert.ok(call.args.includes('--no-open'));
    // Telepathy's own Convex login folder, never the person's ~/.convex.
    assert.equal(call.home, path.join(owner.tp, 'owner', 'convex-home'));
  });

  it('after the sign-in, Convex’s terms are the person’s to accept: nothing is accepted without that answer', async () => {
    const r = await run(['--wait']);
    assert.equal(r.json.status, 'needs-answer', JSON.stringify(r.json));
    assert.equal(r.json.question.id, 'convex-terms');
    assert.equal(r.json.question.ask, 'Please accept the Convex Terms of Service.');
    assert.equal(r.json.question.flag, '--accept-convex-terms');
    assert.equal(seen.accepted, 0);
  });

  it('then asks which Convex team, before making anything', async () => {
    const r = await run(['--accept-convex-terms']);
    assert.equal(seen.accepted, 1);
    assert.equal(r.json.status, 'needs-answer');
    assert.equal(r.json.question.id, 'convex-team');
    assert.deepEqual(
      r.json.question.options.map(o => o.value),
      ['udayan', 'telepathy-board', 'new'],
    );
    assert.equal(seen.created.length, 0);
  });

  it('makes the project with a production deployment in the region from the time zone, said out loud, and finishes', async () => {
    const r = await run(['--convex-team', 'telepathy-board']);
    assert.equal(r.json.status, 'done', JSON.stringify(r.json) + r.stderr);
    assert.deepEqual(seen.created, [
      { projectName: 'telepathy-atlas', deploymentType: 'prod', deploymentRegion: 'aws-eu-west-1' },
    ]);
    assert.match(
      r.stderr,
      /Your board will live in Europe \(Ireland\), the nearest Convex region to Asia\/Kolkata\. This can’t be changed later\./,
    );
    assert.equal(r.json.convex.region, 'aws-eu-west-1');
    assert.equal(r.json.convex.deployment, 'quiet-fox-123');
    // An agent's run says it too, for the person: where, and that it can't move.
    assert.ok(
      r.json.tell_person.includes('Your board lives in Convex’s Europe (Ireland) region. That can’t be changed later.'),
      JSON.stringify(r.json.tell_person),
    );
    // The deploy key can only deploy and run Telepathy's own functions, never the whole deployment.
    assert.deepEqual(seen.keyBodies, [{ name: 'telepathy-owner', allowedActions: DEPLOY_ACTIONS }]);
    // Once that key is saved, Telepathy's own account-wide Convex login is taken back from Convex and deleted here.
    assert.deepEqual(seen.revoked, [{ id: 'tok_from_sign_in' }]);
    assert.ok(!fs.existsSync(path.join(owner.tp, 'owner', 'convex-home', '.convex', 'config.json')));
    const keyFile = path.join(owner.tp, 'owner', 'deploy-key');
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(path.join(owner.tp, 'setup.json'), 'utf8').includes(backend.adminKey));
    // The person's own Convex login: never sent anywhere, never changed.
    assert.ok(!seen.auth.includes('Bearer their-own-login'));
    assert.equal(
      fs.readFileSync(path.join(owner.home, '.convex', 'config.json'), 'utf8'),
      JSON.stringify({ accessToken: 'their-own-login' }),
    );
    const p = await owner.installed(['people', '--json']);
    assert.deepEqual(
      p.json.people.map(x => x.name),
      ['Udayan'],
    );
    // A team that installs straight from GitHub: npm 10 can't, so the invite page has the same line through npm 11 too.
    const join = await (await fetch(`${backend.site}/join`)).text();
    const [plain, through] = join.split('\n').filter(l => /^\s+npx /.test(l));
    assert.ok(plain?.startsWith(`  npx -y -- "${TEAM_SOURCE}" join "<the whole line>" --json`), join);
    assert.equal(through, plain.replace('npx -y --', 'npx -y npm@11 exec --yes --'), join);
    assert.doesNotMatch(join, /install -g/);
  });
});
