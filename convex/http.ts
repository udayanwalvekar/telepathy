// The board's page, served by the team's own Convex project at <its site address>/board. One self-contained file:
// its script and styles are inline and pinned by hash, it talks only to this project, and it's never cached, framed
// or sent a referrer. The one-time token arrives in the link's fragment, which browsers never send here.
import { httpRouter } from 'convex/server';
import { httpAction } from './_generated/server';
import { BOARD_HTML, SCRIPT_HASH, STYLE_HASH } from './boardPage';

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

http.route({
  path: '/',
  method: 'GET',
  handler: httpAction(async () => new Response(null, { status: 302, headers: { location: '/board' } })),
});

export default http;
