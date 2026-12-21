// The three doors anyone can knock on without a pass are rate-limited: joining, signing in, and redeeming a board link.
// A refused knock (a wrong invite, a bad proof) still counts, so guessing can't go on forever and a flood is turned
// away before it uses up the team's free Convex allowance. Junk and real knocks are counted apart, so a flood of junk
// never turns away a real teammate. Also here: a join whose answer was lost on the way back is finished on the retry.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ConvexClient, ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { Client } from '../src/client.js';
import { joinText, newKeyPair, sha256, signInText, signText } from '../src/crypto.js';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import { admin, freshTeam, tmpHome } from './convex-helpers.js';

let team, owner, clients;
before(async () => {
  team = await freshTeam();
  owner = team.owner;
  clients = [owner];
  await admin().mutation(anyApi.devtools.clearLimits, {});
});
after(async () => {
  await admin().mutation(anyApi.devtools.clearLimits, {});
  await team.cleanup(clients);
});

const code = e => e?.data?.code ?? e?.code;
/** A throwaway laptop folder, deleted with the team's at the end. */
const home = () => (team.homes.push(tmpHome()), team.homes.at(-1));
const settle = p =>
  p.then(
    () => 'ok',
    e => code(e),
  );

/**
 * Knocks (ten at a time) until the door says slow down. Windows are fixed minutes, so a run that crosses into the next
 * minute gets through more: never more than two windows' worth. Returns how many got the door's own refusal first.
 */
async function floodUntilSlowDown(knock, refusal, perWindow) {
  let refused = 0;
  while (refused <= 2 * perWindow) {
    const r = await Promise.all(Array.from({ length: 10 }, () => settle(knock())));
    // A junk knock that loses a race for the shared counter fails with Convex's own conflict error: refused all the same.
    assert.ok(
      r.every(x => x === refusal || x === 'slow-down' || x === undefined),
      JSON.stringify(r),
    );
    refused += r.filter(x => x === refusal).length;
    if (r.includes('slow-down')) return refused;
  }
  assert.fail(`no slow-down after ${refused} refused knocks`);
}

/** A join with a made-up invite (or a real one, with a proof that doesn't match its key when `badProof`). */
function joinTry(c, invite, { badProof = false } = {}) {
  const keys = newKeyPair();
  const signer = badProof ? newKeyPair() : keys;
  const time = Date.now();
  return c.action(anyApi.auth.join, {
    invite,
    publicKey: keys.publicKey,
    time,
    proof: signText(signer.privateKey, joinText({ invite, publicKey: keys.publicKey, time })),
    pid: 'p_' + randomBytes(12).toString('hex'),
    did: 'd_' + randomBytes(12).toString('hex'),
  });
}

describe('rate limits on the doors without a pass', () => {
  it('joining: 30 made-up invites a minute, then junk is turned away; a real invite still gets in', async () => {
    const c = new ConvexHttpClient(team.url, { logger: false });
    const n = await floodUntilSlowDown(() => joinTry(c, 'tp_' + randomBytes(16).toString('hex')), 'bad-invite', 30);
    assert.ok(n >= 30, `${n}`);
    await assert.rejects(
      joinTry(c, 'tp_' + randomBytes(16).toString('hex')),
      e => code(e) === 'slow-down' && /Try again in \d+ seconds/.test(e.data.message),
    );
    const m = new Client(home());
    clients.push(m);
    const out = await m.join(team.url, await owner.invite({ name: 'Meera' }));
    assert.equal(out.status, 'pending');
  });

  it('joining: a real invite with a proof that doesn’t match gets 5 tries in 10 minutes, and isn’t used up by them', async () => {
    const c = new ConvexHttpClient(team.url, { logger: false });
    const invite = await owner.invite({ name: 'Gita' });
    for (let i = 0; i < 5; i++)
      await assert.rejects(joinTry(c, invite, { badProof: true }), e => code(e) === 'bad-proof');
    const g = new Client(home());
    clients.push(g);
    await assert.rejects(g.join(team.url, invite), e => e.code === 'slow-down');
    await admin().mutation(anyApi.devtools.clearLimits, {});
    assert.equal((await g.join(team.url, invite)).status, 'pending');
  });

  it('signing in: forged sign-ins are counted apart (300 a minute) and never hold up a real laptop', async () => {
    const c = new ConvexHttpClient(team.url, { logger: false });
    const did = owner.identity.did;
    const forged = newKeyPair();
    const forge = () => {
      const passHash = sha256(randomBytes(32).toString('hex'));
      const time = Date.now();
      const nonce = randomBytes(16).toString('hex');
      return c.action(anyApi.auth.signIn, {
        did,
        passHash,
        time,
        nonce,
        sig: signText(forged.privateKey, signInText({ did, passHash, time, nonce })),
      });
    };
    assert.ok((await floodUntilSlowDown(forge, 'bad-proof', 300)) >= 300);
    owner.pass = null;
    await owner.signIn(); // the real laptop, unaffected
  });

  it('signing in: a laptop’s own key gets 60 sign-ins a minute; other laptops aren’t held up', async () => {
    const anmol = await team.add('Anmol');
    clients.push(anmol);
    // Fixed one-minute windows: the run may cross into the next one, so at most two windows' worth get through.
    let ok = 0;
    let refused = null;
    while (ok <= 120 && !refused) {
      try {
        await anmol.signIn();
        ok++;
      } catch (e) {
        refused = e;
      }
    }
    assert.equal(refused?.code, 'slow-down');
    assert.ok(ok >= 59 && ok <= 120, `${ok} sign-ins got through`);
    owner.pass = null;
    await owner.signIn();
    await admin().mutation(anyApi.devtools.clearLimits, {});
    await anmol.signIn();
  });

  it('a laptop keeps its pass between commands (mode 600), so each command doesn’t sign in again', async () => {
    const home = owner.dir;
    owner.pass = null;
    await owner.me();
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'pass.json'), 'utf8'));
    assert.equal(fs.statSync(path.join(home, 'pass.json')).mode & 0o777, 0o600);
    assert.equal(saved.did, owner.identity.did);
    const again = new Client(home);
    clients.push(again);
    // This test board's passes last 4 seconds, so a saved one is too close to its end to reuse; a real one (12 hours) is.
    assert.equal(again.pass, saved.expiresAt - 5 * 60_000 > Date.now() ? saved.pass : null);
  });

  it('redeeming a board link: junk tokens are counted apart; a real link gets 5 tries, then waits', async () => {
    const convex = new ConvexClient(team.url, { unsavedChangesWarning: false, logger: false });
    try {
      const junk = async () =>
        new BoardSession(convex, await newBrowserKey()).redeem(randomBytes(24).toString('base64url'), 'Junk');
      assert.ok((await floodUntilSlowDown(junk, 'bad-link', 30)) >= 30);

      const { url } = await owner.boardLink();
      const token = tokenFrom(new URL(url).hash);
      for (let i = 0; i < 5; i++) {
        const k = await newBrowserKey();
        const other = await newBrowserKey();
        const s = new BoardSession(convex, { ...k, privateKey: other.privateKey });
        await assert.rejects(s.redeem(token, 'Test'), e => e.code === 'bad-proof');
      }
      const s = new BoardSession(convex, await newBrowserKey());
      await assert.rejects(s.redeem(token, 'Test'), e => e.code === 'slow-down');
      await admin().mutation(anyApi.devtools.clearLimits, {});
      assert.match((await s.redeem(token, 'Test')).pairCode, /^\d{3}-\d{3}$/);
    } finally {
      await convex.close();
    }
  });
});

describe('a join whose answer never arrived', () => {
  it('is finished on the retry: the laptop takes the place its kept key already has', async () => {
    await admin().mutation(anyApi.devtools.clearLimits, {});
    const invite = await owner.invite({ name: 'Ravi' });
    const dir = home();
    const first = new Client(dir);
    const out = await first.join(team.url, invite);
    // As if the answer had been lost: the laptop has its kept key, but no identity.
    fs.writeFileSync(
      path.join(dir, 'joining.json'),
      JSON.stringify({
        url: team.url,
        publicKey: first.identity.publicKey,
        privateKey: first.identity.privateKey,
        pid: first.identity.pid,
        did: first.identity.did,
      }),
      { mode: 0o600 },
    );
    fs.rmSync(path.join(dir, 'identity.json'));
    await first.close();
    const retry = new Client(dir);
    clients.push(retry);
    const again = await retry.join(team.url, invite); // the invite is used: the server says so, and the kept key wins
    assert.equal(again.status, 'pending');
    assert.equal(again.pairCode, out.pairCode);
    assert.equal(retry.identity.did, first.identity.did);
    assert.ok(!fs.existsSync(path.join(dir, 'joining.json')));
    await owner.approve(out.pairCode);
    await retry.signIn();
  });
});
