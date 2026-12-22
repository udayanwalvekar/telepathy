// A project's exact address: github.com/acme/web. One file, used by the team's board (which keeps the list of projects
// agents may speak up about, speakUp.ts) and by each laptop (which matches what's on it against that list), so an address
// is written the same way on both, and one that would never match is never kept.
const ADDRESS = /^[a-z0-9.-]{2,100}(\/[a-z0-9._~-]{1,100}){2,8}$/;
const MOST = 200; // the owner's Touch ID window shows all of it (src/touch-id.swift)
// Where these say to send ssh when its own port is blocked: the same server.
const SAME = { 'ssh.github.com': 'github.com', 'altssh.gitlab.com': 'gitlab.com', 'altssh.bitbucket.org': 'bitbucket.org' };

/** What a remote says: its server, the rest, and whether it's reached by ssh, where the server may be a name of the
 * person's own (src/speak-up.js asks ssh). Null for a folder on this laptop. */
export function remoteParts(remote) {
  const r = String(remote ?? '').trim();
  const [, host, rest] = /^(?:https?|ssh|git):\/\/(?:[^@/]*@)?([^/:@]+)(?::\d+)?\/(.+)$/i.exec(r) ?? /^(?:[^@/:]+@)?([^/:@]+):(?!\/\/)(.+)$/.exec(r) ?? [];
  return host ? { host, rest, ssh: !/^(https?|git):\/\//i.test(r) } : null;
}

/** A project's address from what its remote says, however it's written: no name, port, capitals or .git. Null when that
 * isn't a plain address of a project on a server. `host`: the server, when it's known better than the remote says. */
export function addressOf(remote, host) {
  const p = remoteParts(remote);
  if (!p) return null;
  const server = (host ?? p.host).toLowerCase().replace(/\.$/, '');
  const address = `${SAME[server] ?? server}/${p.rest.toLowerCase().replace(/^\/+/, '').replace(/(\/|\.git)+$/, '')}`;
  return address.length <= MOST && ADDRESS.test(address) && !address.split('/').some(s => s === '.' || s === '..') ? address : null;
}

/** The same, from what a person or a program typed: a remote, or the address itself. */
export const projectAddress = typed => addressOf(typed) ?? addressOf(`https://${String(typed ?? '').trim()}`);

/** The board's own line to the owner when the list changed. */
export const projectLine = (project, listed) => `Your team’s agents ${listed ? 'can now' : 'no longer'} speak up about ${project}`;
/** That line as it may be shown anywhere: only when it's exactly those words around a plain address. */
export function plainProjectLine(text) {
  const [, now, project] = /^Your team’s agents (can now|no longer) speak up about (\S+)$/.exec(String(text ?? '')) ?? [];
  return project && projectAddress(project) === project ? projectLine(project, now === 'can now') : null;
}
