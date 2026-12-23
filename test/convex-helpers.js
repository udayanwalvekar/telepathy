// Tests run against a real Convex project: the local one `npx convex dev` keeps for this folder
// (CONVEX_AGENT_MODE=anonymous), or any deployment named in TELEPATHY_TEST_URL + TELEPATHY_TEST_ADMIN_KEY.
// Its TELEPATHY_ALLOW_RESET must be 1: each run wipes the board first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { sha256 } from '../src/crypto.js';
import { Client, newInviteCode } from '../src/client.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export function testDeployment() {
  if (process.env.TELEPATHY_TEST_URL) return { url: process.env.TELEPATHY_TEST_URL, adminKey: process.env.TELEPATHY_TEST_ADMIN_KEY };
  const cfg = JSON.parse(fs.readFileSync(path.join(root, '.convex/local/default/config.json'), 'utf8'));
  return { url: `http://127.0.0.1:${cfg.ports.cloud}`, adminKey: cfg.adminKey };
}

// Every laptop folder a test makes is deleted by the next team.cleanup, whether or not the test listed it.
const madeHomes = new Set();
export const tmpHome = () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-test-'));
  madeHomes.add(h);
  return h;
};

export function admin() {
  const { url, adminKey } = testDeployment();
  const c = new ConvexHttpClient(url);
  c.setAdminAuth(adminKey);
  return c;
}

/** A fresh board with its owner joined. Returns the owner's client and a helper to add people. */
export async function freshTeam() {
  const { url } = testDeployment();
  const code = newInviteCode();
  for (let n = 1; ; n++)
    try {
      await admin().mutation(anyApi.devtools.reset, { ownerInviteHash: sha256(code) });
      break;
    } catch (e) {
      // Something left from the file before (a sign-in ending, say) changed the board at that moment: once more.
      if (n === 5 || !/OptimisticConcurrencyControlFailure/.test(String(e?.message))) throw e;
      await new Promise(r => setTimeout(r, 200 * n));
    }
  const homes = [];
  const owner = new Client((homes.push(tmpHome()), homes.at(-1)));
  await owner.join(url, code, { name: 'Udayan' });
  // The invite is the key: everyone joins straight in. The board tells the owner in a line of its own; the owner's
  // laptop takes those lines here, so each test starts with an empty inbox.
  // Someone new has to say what they let the team do before anything is on for them (convex/consent.ts): here they allow
  // everything, unless a test asks for them `unasked`.
  const add = async (name, { unasked = false, ...extra } = {}) => {
    const c = new Client((homes.push(tmpHome()), homes.at(-1)));
    const out = await c.join(url, await owner.invite({ name, ...extra }), { label: `${name}’s laptop` });
    if (out.status !== 'active') throw new Error(`${name} joined as ${out.status}`);
    if (!unasked) await allowAll(c);
    await takeBoardLines(owner);
    return c;
  };
  const cleanup = async clients => {
    for (const c of clients) await c.close();
    for (const h of [...homes, ...madeHomes]) fs.rmSync(h, { recursive: true, force: true });
    madeHomes.clear();
  };
  return { url, owner, add, homes, cleanup };
}

/** This person goes through the whole list and says yes to each (a laptop on a board that doesn't ask: nothing to do). */
export async function allowAll(c) {
  const p = await c.permissions();
  if (p?.needed === 'checklist') await c.setPermissions({ how: 'checklist', terms: p.terms, yes: p.items.filter(i => i.team).map(i => i.id) });
  if (p?.needed === 'summary') await c.setPermissions({ how: 'summary', terms: p.terms });
}

/** The laptop takes the board's own lines waiting for it (only those, and only up to the first message that isn't one). */
export async function takeBoardLines(c) {
  const { messages } = await c.call('query', anyApi.messages.pending);
  for (const m of messages) {
    if (!m.system) break;
    await c.call('mutation', anyApi.messages.ack, { id: m.id });
  }
}

export const waitFor = async (ok, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 15));
  }
};
