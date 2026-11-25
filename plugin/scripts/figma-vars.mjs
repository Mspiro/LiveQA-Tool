#!/usr/bin/env node
// Print a Figma file's local variables (design tokens) as a compact map.
// Usage: node figma-vars.mjs <figma-url|file_key> [--cache <dir>] [--offline] [--refresh] [--max-age <days>]
//                            [--mcp path/to/.mcp.json]
//   Uses GET /v1/files/:key/variables/local — Figma only allows this on Enterprise plans. The raw
//   response is cached as <cache>/<file_key>__variables.json (figma-node.mjs picks it up to name
//   the variables bound to each layer).
// Output: { "VariableID:…": { name, collection, resolvedType, valuesByMode: { <mode name>: value } } }
//   Colors are "#rrggbb" (or "#rrggbb / a"); aliases are { alias: "VariableID:…", name }.
// Exit: 0 ok · 2 usage · 3 not cached with --offline · 4 rate limited · 5 bad token ·
//       6 Variables API not available (needs Enterprise) · 1 other error

import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { argOpt, hasFlag, maxAgeOpt, parseFigmaUrl, findToken, figmaRequest, httpError, compactVariables, die } from './figma-common.mjs';
import { variablesFile, readJson, writeJson, ageDays } from './figma-cache.mjs';

const args = process.argv.slice(2);
const VALUE_FLAGS = ['--cache', '--mcp', '--max-age'];
const pos = args.filter((a, i) => !a.startsWith('--') && !VALUE_FLAGS.includes(args[i - 1]));
const target = pos[0];
const usage = 'Usage: node figma-vars.mjs <figma-url|file_key> [--cache <dir>] [--offline] [--refresh] [--max-age <days>] [--mcp .mcp.json]';
if (!target) die(usage, 2);
const fileKey = target.startsWith('http') ? parseFigmaUrl(target)?.fileKey : target;
if (!fileKey || !/^[A-Za-z0-9]+$/.test(fileKey)) die(`Bad file key or URL: ${target}`, 2);
const cacheDir = argOpt(args, '--cache') ? resolve(argOpt(args, '--cache')) : null;
const offline = hasFlag(args, '--offline');
const refresh = hasFlag(args, '--refresh');
if (offline && refresh) die('--refresh and --offline contradict each other.', 2);
const maxAge = maxAgeOpt(args);

const cachePath = cacheDir && variablesFile(cacheDir, fileKey);
let raw = null;
if (cachePath && !refresh && existsSync(cachePath)) {
  const c = readJson(cachePath);
  if (!c) console.error(`Ignoring unreadable ${cachePath}`);
  else if (maxAge != null && ageDays(c.fetched) > maxAge && !offline) console.error(`Cached variables are older than ${maxAge} days — refetching.`);
  else {
    if (maxAge != null && ageDays(c.fetched) > maxAge) console.error(`Note: cached variables are ${Math.floor(ageDays(c.fetched))} days old (--offline).`);
    raw = c;
  }
}

if (!raw) {
  if (offline) die(`${cachePath || 'No --cache given'}: variables not cached and --offline was given.`, 3);
  const token = findToken({ mcp: argOpt(args, '--mcp') });
  const r = await figmaRequest(`/files/${fileKey}/variables/local`, { token });
  if (!r.ok) {
    if (r.status === 403 && !/token/i.test(r.errMsg || '')) die('Variables API needs an Enterprise plan — token names will be inferred', 6);
    const e = httpError(r);
    die(e.msg, e.code);
  }
  raw = { fetched: new Date().toISOString(), file_key: fileKey, meta: r.body.meta || {} };
  if (cachePath) {
    mkdirSync(cacheDir, { recursive: true });
    writeJson(cachePath, raw);
  }
}

console.log(JSON.stringify(compactVariables(raw), null, 1));
