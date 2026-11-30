#!/usr/bin/env node
/* =============================================================================
 * build-artifact.js — Builds the self-contained page used to publish the
 * simulator as a sandboxed web page (no doctype/head/body skeleton, CSS
 * inlined, the sim's scripts served beside the page, no tile servers).
 *
 *   node tools/build-artifact.js <outDir>
 *
 * Writes <outDir>/index.html and <outDir>/files.json, the map of published
 * path -> source file for every script the page loads (including the
 * built-in world data that terrain.js loads on demand).
 * ========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const out = process.argv[2];
if (!out) { console.error('usage: node tools/build-artifact.js <outDir>'); process.exit(1); }

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const title = html.match(/<title>([^<]*)<\/title>/)[1];
const fonts = html.match(/<link href="https:\/\/fonts\.googleapis\.com[^>]*>/)[0];
const css = fs.readFileSync(path.join(ROOT, 'css/sim.css'), 'utf8').replace(/<\/style/gi, '<\\/style');
let body = html.slice(html.indexOf('<body>') + 6, html.lastIndexOf('</body>'));
const scripts = [...body.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
body = body.replace(/\s*<!-- three\.js[^>]*-->/, '').replace(/\s*<script src="[^"]+"><\/script>/g, '').trimEnd();

const local = scripts.filter((s) => !/^https?:/.test(s));
const files = {};
for (const s of [...local, 'js/data/world-dem.js', 'js/data/world-imagery.js']) {
  if (!fs.existsSync(path.join(ROOT, s))) throw new Error(`missing ${s}`);
  files[s] = path.join(ROOT, s);
}

const page = `<title>${title}</title>
<meta name="claude:viewport-fit-sides" content="cover">
${fonts}
<style>
${css}</style>
${body.trim()}

<!-- Self-contained build: built-in world only, no tile servers -->
<script>window.SIM_OFFLINE = true;</script>
${scripts.map((s) => `<script src="${s}"></script>`).join('\n')}
`;

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'index.html'), page);
fs.writeFileSync(path.join(out, 'files.json'), JSON.stringify(files, null, 2));
const size = Object.values(files).reduce((a, f) => a + fs.statSync(f).size, page.length);
console.log(`page ${(page.length / 1024).toFixed(0)} KB, ${Object.keys(files).length} files, total ${(size / 1048576).toFixed(1)} MB -> ${out}`);
