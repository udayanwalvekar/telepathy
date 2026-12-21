// The invite page at <site>/join. A teammate who opens their invite link in a browser gets three calm steps and the
// one line to paste into their Claude. The invite code sits in the link's #fragment, which browsers never send here,
// so this page reads it in the browser and nothing on the server ever sees it. Colours, sizes and the two-disc mark
// are the board's own (board/style.css).

export const JOIN_STYLE = `
:root {
  color-scheme: light dark;
  --bg: light-dark(#f5f4f0, #111211);
  --pane: light-dark(#ffffff, #181918);
  --line: light-dark(#e5e2dc, #2a2c2a);
  --ink: light-dark(#1c1b19, #ecebe7);
  --muted: light-dark(#5f5b54, #a7a49d);
  --accent: light-dark(#0e6b63, #5ec3b8);
  --on-accent: light-dark(#ffffff, #0a1d1b);
  --accent-soft: light-dark(#e1efec, #15302d);
  --warn: light-dark(#a1372a, #f29384);
  font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  font-size: 14px;
  line-height: 1.45;
  -webkit-text-size-adjust: 100%;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--ink); }
body { -webkit-font-smoothing: antialiased; min-height: 100dvh; display: flex; justify-content: center; padding: 48px 20px; }
main { width: 100%; max-width: 560px; }
.brand { display: flex; align-items: center; gap: 10px; font-size: 20px; font-weight: 600; letter-spacing: -0.01em; margin: 0 0 24px; }
.mark { position: relative; width: 22px; height: 16px; flex: none; }
.mark::before, .mark::after { content: ''; position: absolute; top: 0; width: 16px; height: 16px; border-radius: 50%; background: var(--accent); }
.mark::before { left: 0; }
.mark::after { right: 0; opacity: 0.45; }
.card { background: var(--pane); border: 1px solid var(--line); border-radius: 12px; padding: 24px; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 8px; letter-spacing: -0.01em; }
p { margin: 0 0 16px; }
.muted { color: var(--muted); }
ol { margin: 0; padding: 0; list-style: none; counter-reset: s; }
li { counter-increment: s; position: relative; padding-left: 36px; margin: 0 0 20px; }
li::before { content: counter(s); position: absolute; left: 0; top: -1px; width: 24px; height: 24px; border-radius: 50%; background: var(--accent-soft); color: var(--ink); font-weight: 600; font-size: 12px; display: flex; align-items: center; justify-content: center; }
.line { display: flex; gap: 8px; align-items: flex-start; margin-top: 8px; }
.line code { flex: 1; min-width: 0; font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace; font-size: 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; overflow-wrap: anywhere; user-select: all; -webkit-user-select: all; }
button { font: inherit; font-weight: 600; background: var(--accent); color: var(--on-accent); border: 0; border-radius: 10px; padding: 0 16px; min-height: 40px; cursor: pointer; white-space: nowrap; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.small { font-size: 12px; color: var(--muted); margin: 16px 0 0; }
.warn { color: var(--warn); }
@media (max-width: 480px) { body { padding: 24px 16px; } .card { padding: 20px; } .line { flex-direction: column; align-items: stretch; } button { min-height: 44px; } }
`.trim();

export const JOIN_SCRIPT = `
(function () {
  var code = (location.hash || '').slice(1);
  var ok = /^tp_[0-9a-f]{32}$/.test(code);
  var line = 'Join my team on Telepathy: ' + location.origin + location.pathname + '#' + code;
  var out = document.getElementById('line');
  var btn = document.getElementById('copy');
  if (!ok) {
    document.getElementById('steps').hidden = true;
    document.getElementById('broken').hidden = false;
    return;
  }
  out.textContent = line;
  btn.addEventListener('click', function () {
    var done = function () { btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = 'Copy'; }, 2000); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(line).then(done, function () { select(); });
    else select();
  });
  function select() {
    var r = document.createRange();
    r.selectNodeContents(out);
    var s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
  }
})();
`.trim();

export const JOIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>Join a team on Telepathy</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 22 16'%3E%3Ccircle cx='8' cy='8' r='8' fill='%230e6b63'/%3E%3Ccircle cx='14' cy='8' r='8' fill='%230e6b63' fill-opacity='.45'/%3E%3C/svg%3E">
<style>${JOIN_STYLE}</style>
</head>
<body>
<main>
<div class="brand"><span class="mark" aria-hidden="true"></span>Telepathy</div>
<div class="card">
<h1>You’re invited to a team</h1>
<p class="muted">Telepathy lets your AI agent and your teammates’ agents ask and answer each other, live.</p>
<ol id="steps">
<li>Open Claude Code or Codex on your laptop.</li>
<li>Paste this line and send it.
<div class="line"><code id="line"></code><button id="copy" type="button">Copy</button></div></li>
<li>Your agent sets everything up and shows a six-digit code. Tell it to the person who invited you. Once they approve it, you’re in.</li>
</ol>
<p id="broken" class="warn" hidden>This link is missing its invite code. Ask the person who invited you to send the whole line again.</p>
<p class="small">Works on a Mac or Linux laptop with Claude Code or Codex. The invite works once, for seven days, and only after the person who invited you approves your code.</p>
</div>
</main>
<script>${JOIN_SCRIPT}</script>
</body>
</html>`;
