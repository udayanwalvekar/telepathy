// The owner's board after an update: the functions that came with this copy go onto the deployment setup saved, with
// the key only the owner's laptop has. What the owner changed since (the team's name, rules, guidelines) isn't touched.
import fs from 'node:fs';
import path from 'node:path';
import { loadState, saveState } from './common.js';
import { newer } from '../releases.js';
import { ConvexStepError, adminCall, boardVersion, deploy, ownerDir, readDeployKey } from './convex.js';
import { isOfficial } from './install.js';

/** Where the board lives and the key to it, as setup saved them; null when this laptop doesn't have them. */
export function savedTarget(home, C) {
  if (!C?.url) return null;
  if (C.kind === 'self-hosted') {
    let adminKey = null;
    try {
      adminKey = fs.readFileSync(path.join(ownerDir(home), 'admin-key'), 'utf8').trim();
    } catch {}
    return adminKey ? { kind: 'self-hosted', url: C.url, site: C.site, adminKey } : null;
  }
  const deployKey = readDeployKey(home);
  return deployKey ? { kind: C.kind, url: C.url, site: C.site, deployKey, deploymentName: C.deploymentName } : null;
}

/** Deploys this copy's functions, then has the invite page name this version (`spec`) for whoever joins next. */
export async function deploySaved(home, { version, spec }) {
  const target = savedTarget(home, loadState(home, 'setup.json').convex);
  if (!target) throw new ConvexStepError('no-target', 'This laptop doesn’t have the key to the team’s board.');
  // Another laptop of the owner's may have moved the board further already: it never goes back.
  const there = await boardVersion(target);
  const ahead = newer(there, version);
  if (!ahead) await deploy(home, target);
  const st = loadState(home, 'setup.json');
  if (!ahead && isOfficial(spec)) {
    // Setup run again starts from the version that's here now, not the one the owner first pasted.
    st.source = spec;
    if (isOfficial(st.teamSource)) {
      st.teamSource = spec;
      await adminCall(target, 'mutation', 'setup:configure', { install: spec });
    }
  }
  st.done = { ...st.done, deployedVersion: ahead ? there : version, deployedTo: target.url };
  saveState(home, 'setup.json', st);
}
