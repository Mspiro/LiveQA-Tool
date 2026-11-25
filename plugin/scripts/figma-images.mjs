#!/usr/bin/env node
// Render Figma nodes to image files, keeping the token inside this script (never in a shell line).
// Usage: node figma-images.mjs <file_key|figma-url> <outDir> <id>=<name.png> [<id>=<name.svg> …]
//                              [--scale 2] [--mcp path/to/.mcp.json]
//   ids may be "4354:1837", "4354-1837" or instance ids ("I3766-12454%3B1037-34209").
//   The format comes from each name's extension (png, jpg, svg, pdf); one /v1/images request per
//   format. Prints one saved path per line; failures go to stderr (exit 1 if any failed).

import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { argOpt, parseFigmaUrl, normalizeNodeId, findToken, figmaGet, die } from './figma-common.mjs';

const args = process.argv.slice(2);
const VALUE_FLAGS = ['--scale', '--mcp'];
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (VALUE_FLAGS.includes(args[i])) i++;
  else if (!args[i].startsWith('--')) pos.push(args[i]);
}
const [keyArg, outArg, ...pairs] = pos;
const usage = 'Usage: node figma-images.mjs <file_key> <outDir> id1=name1.png [id2=name2.png …] [--scale 2] [--mcp .mcp.json]';
if (!keyArg || !outArg || !pairs.length) die(usage, 2);

const fileKey = keyArg.startsWith('http') ? parseFigmaUrl(keyArg)?.fileKey : keyArg;
if (!fileKey || !/^[A-Za-z0-9]+$/.test(fileKey)) die(`Bad file key: ${keyArg}`, 2);
const scale = Number(argOpt(args, '--scale') || 2);
if (!(scale >= 0.01 && scale <= 4)) die('--scale must be between 0.01 and 4', 2);
const outDir = resolve(outArg);

const FORMATS = { png: 'png', jpg: 'jpg', jpeg: 'jpg', svg: 'svg', pdf: 'pdf' };
const jobs = pairs.map((p) => {
  const eq = p.indexOf('=');
  if (eq < 1) die(`Expected id=name.png, got "${p}"\n${usage}`, 2);
  const id = normalizeNodeId(p.slice(0, eq));
  const name = basename(p.slice(eq + 1)); // no directory traversal
  const ext = name.split('.').pop().toLowerCase();
  const format = FORMATS[ext];
  if (!name || !format) die(`"${p}": name needs a .png/.jpg/.svg/.pdf extension`, 2);
  return { id, name, format };
});

const token = findToken({ mcp: argOpt(args, '--mcp') });
mkdirSync(outDir, { recursive: true });

let failed = 0;
const byFormat = new Map();
for (const j of jobs) byFormat.set(j.format, [...(byFormat.get(j.format) || []), j]);
for (const [format, list] of byFormat) {
  const ids = [...new Set(list.map((j) => j.id))];
  const q = `ids=${encodeURIComponent(ids.join(','))}&format=${format}${format === 'svg' || format === 'pdf' ? '' : `&scale=${scale}`}`;
  const body = await figmaGet(`/images/${fileKey}?${q}`, { token, timeoutMs: 120000 });
  const images = body.images || {};
  for (const j of list) {
    const src = images[j.id];
    if (!src) {
      console.error(`${j.id}: Figma returned no image (node missing, invisible, or empty).`);
      failed++;
      continue;
    }
    try {
      const res = await fetch(src, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const dest = join(outDir, j.name);
      writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      console.log(dest);
    } catch (e) {
      console.error(`${j.id}: download failed (${e?.name === 'TimeoutError' ? 'timed out' : e?.message || e}).`);
      failed++;
    }
  }
}
if (failed) process.exit(1);
