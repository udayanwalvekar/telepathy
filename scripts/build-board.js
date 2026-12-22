#!/usr/bin/env node
// Builds the board page into one self-contained HTML file and writes it into convex/boardPage.ts, which the team's
// Convex project serves at <its site address>/board. Its script and styles are inline, with their hashes in the
// page's Content-Security-Policy, so nothing else can run on it. Run after changing anything in board/:
//   npm run build:board
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(root, 'convex', 'boardPage.ts');
const csp = text => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

export async function buildBoard() {
  const js = await build({
    entryPoints: [path.join(root, 'board', 'app.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
    // Never a tsconfig.json from a folder above this one: the page must come out the same on every computer.
    tsconfigRaw: { compilerOptions: { alwaysStrict: true } },
    write: false,
    logLevel: 'silent',
  });
  const script = js.outputFiles[0].text.trim().replaceAll('</script', '<\\/script');
  const style = fs.readFileSync(path.join(root, 'board', 'style.css'), 'utf8').trim();
  const html = fs
    .readFileSync(path.join(root, 'board', 'index.html'), 'utf8')
    .replace('/*STYLE*/', () => style)
    .replace('/*SCRIPT*/', () => script);
  const ts =
    `// Made by scripts/build-board.js from board/. Don't edit by hand: change board/ and run \`npm run build:board\`.\n` +
    `export const BOARD_HTML = ${JSON.stringify(html)};\n` +
    `export const SCRIPT_HASH = ${JSON.stringify(csp(script))};\n` +
    `export const STYLE_HASH = ${JSON.stringify(csp(style))};\n`;
  return { html, script, style, ts };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ts, html } = await buildBoard();
  fs.writeFileSync(OUT, ts);
  console.log(`Wrote ${path.relative(root, OUT)} (${Math.round(html.length / 1024)} KB page).`);
}
