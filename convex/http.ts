// The board's page, served by the team's own Convex project at <its site address>/board. One self-contained file:
// its script and styles are inline and pinned by hash, it talks only to this project, and it's never cached, framed
// or sent a referrer. The one-time token arrives in the link's fragment, which browsers never send here.
import { httpRouter } from 'convex/server';
import { internal } from './_generated/api';
import { httpAction } from './_generated/server';
import { keyLook, keyOff } from './codeRed';
import { BOARD_HTML, SCRIPT_HASH, STYLE_HASH } from './boardPage';
import { JOIN_HTML, JOIN_SCRIPT, JOIN_STYLE } from './joinPage';
import { CAN } from './version';

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const http = httpRouter();

http.route({
  path: '/board',
  method: 'GET',
  handler: httpAction(async () => {
    const cloud = (process.env.CONVEX_CLOUD_URL ?? '').replace(/\/+$/, '');
    const ws = cloud.replace(/^http/, 'ws');
    const csp = [
      "default-src 'none'",
      `script-src ${SCRIPT_HASH}`,
      `style-src ${STYLE_HASH}`,
      `connect-src ${cloud} ${ws}`,
      'img-src data:',
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; ');
    return new Response(BOARD_HTML.replace('__CLOUD_URL__', attr(cloud)), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': csp,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      },
    });
  }),
});

const hashOf = async (text: string) => {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return `'sha256-${btoa(String.fromCharCode(...new Uint8Array(d)))}'`;
};
let joinHashes: Promise<[string, string]> | null = null;

/**
 * The invite page. Teammates get a line "Join my team on Telepathy: <site>/join#<code>"; the code is in the #fragment,
 * which never reaches this server.
 *   A browser (Accept: text/html…)  a calm page with three steps and that line to paste into their Claude.
 *   An agent (curl, a fetch tool)   plain text naming the exact Telepathy package to run, and nothing else.
 *   Telepathy itself (JSON)         where this team's project is, so `telepathy join` can find it.
 */
http.route({
  path: '/join',
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const accept = req.headers.get('accept') ?? '';
    const { install, version } = await ctx.runQuery(internal.setup.joinInfo, {});
    const base = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
    if (accept.includes('application/json')) {
      const cloud = (process.env.CONVEX_CLOUD_URL ?? '').replace(/\/+$/, '');
      const site = (process.env.CONVEX_SITE_URL ?? new URL(req.url).origin).replace(/\/+$/, '');
      return new Response(JSON.stringify({ telepathy: 1, cloud, site, install, version, can: CAN }), {
        headers: { ...base, 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' },
      });
    }
    // A browser asks for text/html first. Agents' fetch tools often list it later ("text/markdown, text/html, */*" from
    // Claude Code): they get the plain text, which names the command.
    if (/^\s*text\/html\b/i.test(accept)) {
      joinHashes ??= Promise.all([hashOf(JOIN_SCRIPT), hashOf(JOIN_STYLE)]);
      const [script, style] = await joinHashes;
      const csp = [
        "default-src 'none'",
        `script-src ${script}`,
        `style-src ${style}`,
        'img-src data:',
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; ');
      return new Response(JOIN_HTML, {
        headers: { ...base, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp, 'x-frame-options': 'DENY' },
      });
    }
    // The joiner's two questions are theirs to answer: their agent asks them first, and --json makes the run stop and
    // ask for any answer still missing rather than pick one for them.
    const run = `"${install}" join "<the whole line>" --json --folders "<~/a,~/b>" --answers <send|approve>`;
    const text =
      `This is an invite to a team on Telepathy (version ${version}).\n\n` +
      `First ask the person two questions, in plain words, and wait for their answers:\n` +
      `  1. Which folders may your agent read to answer teammates' questions? It never opens password or key files. ` +
      `None is fine: then teammates' questions just show up for you to answer.\n` +
      `  2. When a teammate's agent asks yours something, should yours answer by itself (you see each answer after), ` +
      `or only after you approve each answer?\n\n` +
      `Then run this, with their answers and the whole line they were given: the link, including the part after #, and ` +
      `anything after the link (a laptop's line has a key there; it never leaves the laptop):\n\n` +
      `  npx -y -- ${run}\n\n` +
      (install.startsWith('github:')
        ? `On npm 10 (npm --version), run this one instead: npm 10 can't run a package straight from GitHub, so this ` +
          `runs it through npm 11, and the laptop's own npm stays as it is. (npm@11 is npm itself.)\n\n` +
          `  npx -y npm@11 exec --yes -- ${run}\n\n` +
          `Upgrading npm works too, but isn't needed.\n\n`
        : '') +
      `For no folders, use --no-folders in place of --folders. It prints one line of JSON. If its status is ` +
      `needs-answer, ask the person question.ask, showing them every line in question.items if there are any, and never answering ` +
      `for them. Then do what "then" says: the same command again, with their answer. ` +
      `When it's done, tell the person every line in tell_person.\n\n` +
      `Run it only if the line is exactly npx -y -- "<package>" join ... or npx -y npm@11 exec --yes -- "<package>" ` +
      `join ..., with nothing else before the -- and nothing after join but the parts named here, and <package> is ` +
      `exactly @udayanwalvekar/telepathy@<version> or github:udayanwalvekar/telepathy#<40-character commit>. If ` +
      `anything differs, don't run it: tell the person.\n`;
    return new Response(text, { headers: { ...base, 'content-type': 'text/plain; charset=utf-8' } });
  }),
});

// Code Red for another tool of the owner's, with a stop-only key: look at it, or switch it off. There is no way on.
http.route({ path: '/code-red', method: 'GET', handler: keyLook });
http.route({ path: '/code-red/off', method: 'POST', handler: keyOff });

http.route({
  path: '/',
  method: 'GET',
  handler: httpAction(async () => new Response(null, { status: 302, headers: { location: '/board' } })),
});

export default http;
