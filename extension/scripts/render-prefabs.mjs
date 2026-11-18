// Renders every kit prefab to PNG for review, without building the extension:
//   node scripts/render-prefabs.mjs [id ...] [--dark]
// Writes test-results/prefabs/<id>.png (the whole model) and <id>-parts.png (three parts named, with labels).
// Uses esbuild (installed with Vite) and Playwright's bundled Chromium.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chromium } from '@playwright/test';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'test-results/prefab-preview');
const shots = resolve(root, 'test-results/prefabs');
mkdirSync(out, { recursive: true });
mkdirSync(shots, { recursive: true });

const args = process.argv.slice(2);
const dark = args.includes('--dark');
const wanted = args.filter((a) => !a.startsWith('--'));

await build({
  entryPoints: [resolve(root, 'src/lib/kit/preview.ts')],
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  outfile: resolve(out, 'preview.js'),
  logLevel: 'warning',
});
const background = dark ? '#1d1f24' : '#f4f5f7';
writeFileSync(resolve(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>kit preview</title>
<style>html,body{margin:0;background:${background}}#stage{position:relative;margin:0}</style>
<div id="stage"></div><script src="preview.js"></script>`);

// --build=<parts.json>: replay a build (a JSON list of PartSpec) instead, to test-results/prefabs/build-<name>.png.
const buildArg = args.find((a) => a.startsWith('--build='));
if (buildArg) {
  const file = resolve(buildArg.slice('--build='.length));
  const parts = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(resolve(out, 'build.html'), `<!doctype html><meta charset="utf-8"><title>kit build</title>
<style>html,body{margin:0;background:${background}}#stage{position:relative;margin:0}</style>
<div id="stage"></div><script>window.kitBuild = ${JSON.stringify(parts).replace(/</g, '\\u003c')};</script>
<script src="preview.js"></script>`);
  const browser = await chromium.launch({ channel: 'chromium', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 560, height: 560 } });
  await page.goto(`${pathToFileURL(resolve(out, 'build.html')).href}?wait=${1200 + parts.length * 60}`);
  await page.waitForFunction(() => window.kitPreviewDone === true, null, { timeout: 30_000 });
  const shot = resolve(shots, `build-${file.replace(/^.*[\\/]/, '').replace(/\.json$/, '')}${dark ? '-dark' : ''}.png`);
  await page.locator('#stage').screenshot({ path: shot });
  console.log(`${parts.length} parts -> ${shot}`);
  await browser.close();
  process.exit(0);
}

// The catalog the extension's catalog.gen.ts is generated from.
const catalog = JSON.parse(readFileSync(resolve(root, '../backend/kit.catalog.json'), 'utf8'));
const prefabs = catalog.prefabs.filter((p) => !wanted.length || wanted.includes(p.id));

const browser = await chromium.launch({ channel: 'chromium', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 560, height: 560 } });
let failed = 0;
for (const prefab of prefabs) {
  for (const variant of ['', '-parts']) {
    const parts = variant ? prefab.parts.slice(0, 3).map((p) => p.name).join(',') : '';
    const url = `${pathToFileURL(resolve(out, 'index.html')).href}?id=${prefab.id}&parts=${parts}&wait=${variant ? 1400 : 1600}`;
    await page.goto(url);
    await page.waitForFunction(() => window.kitPreviewDone === true, null, { timeout: 30_000 });
    const errors = await page.evaluate(() => window.kitPreviewErrors ?? []);
    const file = resolve(shots, `${prefab.id}${variant}${dark ? '-dark' : ''}.png`);
    await page.locator('#stage').screenshot({ path: file });
    console.log(`${errors.length ? 'ERROR' : 'ok   '} ${file}${errors.length ? `  ${errors.join(' | ')}` : ''}`);
    if (errors.length) failed += 1;
  }
}
await browser.close();
process.exit(failed ? 1 : 0);
