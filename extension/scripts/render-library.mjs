// Renders ready-made library models (backend/src/clicky/kit/library/<id>.json) to PNG for review, without building
// the extension:
//   node scripts/render-library.mjs [id ...] [--sheet=<name>] [--labels] [--focus=<part>] [--size=420] [--dark]
// Writes test-results/library/<id>.png (the model as it first shows; --labels adds up to ten labels) and, for several
// models, a contact sheet test-results/library/sheet-<name>.png (three per row). With no ids it renders them all.
// Uses esbuild (installed with Vite) and Playwright's bundled Chromium.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chromium } from '@playwright/test';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const library = resolve(root, '../backend/src/clicky/kit/library');
const out = resolve(root, `test-results/library-preview-${process.pid}`);     // several renders may run at once
const shots = resolve(root, 'test-results/library');
mkdirSync(out, { recursive: true });
mkdirSync(shots, { recursive: true });

const args = process.argv.slice(2);
const dark = args.includes('--dark');
const withLabels = args.includes('--labels');
const focus = args.find((a) => a.startsWith('--focus='))?.slice(8);   // light one part up, as when it is named
const size = Number(args.find((a) => a.startsWith('--size='))?.slice(7) ?? 420);
const sheetName = args.find((a) => a.startsWith('--sheet='))?.slice(8);
const wanted = args.filter((a) => !a.startsWith('--'));
const ids = wanted.length ? wanted : readdirSync(library).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();

await build({
  entryPoints: [resolve(root, 'src/lib/kit/preview.ts')],
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  outfile: resolve(out, 'preview.js'),
  logLevel: 'warning',
});
const background = dark ? '#1d1f24' : '#f4f5f7';

const browser = await chromium.launch({ channel: 'chromium', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: size, height: size } });
const rendered = [];
let failed = 0;
for (const id of ids) {
  let model;
  try {
    model = JSON.parse(readFileSync(resolve(library, `${id}.json`), 'utf8'));
  } catch (error) {
    console.log(`ERROR ${id}: ${error.message}`);
    failed += 1;
    continue;
  }
  const parts = model.parts.map(({ aliases: _aliases, ...part }) => part);
  writeFileSync(resolve(out, `${id}.html`), `<!doctype html><meta charset="utf-8"><title>${id}</title>
<style>html,body{margin:0;background:${background}}#stage{position:relative;margin:0}</style>
<div id="stage"></div><script>window.kitLibrary = ${JSON.stringify(parts).replace(/</g, '\\u003c')};</script>
<script src="preview.js"></script>`);
  await page.goto(`${pathToFileURL(resolve(out, `${id}.html`)).href}?id=${id}&size=${size}&wait=1300${withLabels ? '&labels=1' : ''}${focus ? `&parts=${focus}&wait=2000` : ''}`);
  await page.waitForFunction(() => window.kitPreviewDone === true, null, { timeout: 30_000 });
  const errors = await page.evaluate(() => window.kitPreviewErrors ?? []);
  const file = resolve(shots, `${id}${withLabels ? '-labels' : ''}${focus ? `-${focus}` : ''}${dark ? '-dark' : ''}.png`);
  await page.locator('#stage').screenshot({ path: file });
  const labelled = parts.filter((p) => p.label).length;
  console.log(`${errors.length ? 'ERROR' : 'ok   '} ${id}: ${parts.length} parts, ${labelled} labelled -> ${file}`
    + (errors.length ? `  ${errors.join(' | ')}` : ''));
  if (errors.length) failed += 1;
  rendered.push({ id, title: model.title, file, parts: parts.length });
}

if (rendered.length > 1 || sheetName) {
  const cell = Math.min(size, 400);
  const cards = rendered.map((r) => `<figure><img src="${pathToFileURL(r.file).href}"><figcaption>${r.id} (${r.parts})</figcaption></figure>`).join('');
  writeFileSync(resolve(out, 'sheet.html'), `<!doctype html><meta charset="utf-8"><style>
body{margin:0;background:${background};font:14px system-ui;color:${dark ? '#ddd' : '#222'}}
main{display:grid;grid-template-columns:repeat(3,${cell}px);gap:6px;padding:6px}
figure{margin:0}img{width:${cell}px;height:${cell}px;display:block;border:1px solid #ccc}figcaption{padding:2px 4px}
</style><main>${cards}</main>`);
  await page.setViewportSize({ width: cell * 3 + 30, height: 400 });
  await page.goto(pathToFileURL(resolve(out, 'sheet.html')).href);
  await page.waitForFunction(() => [...document.images].every((img) => img.complete));
  const sheet = resolve(shots, `sheet-${sheetName ?? 'all'}${dark ? '-dark' : ''}.png`);
  await page.screenshot({ path: sheet, fullPage: true });
  console.log(`sheet -> ${sheet}`);
}
await browser.close();
rmSync(out, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
