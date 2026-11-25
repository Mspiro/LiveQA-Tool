#!/usr/bin/env node
// List the Figma components used inside a node (page, section, frame…), compactly.
// Usage: node figma-inventory.mjs <figma-url> [--mcp <path/to/.mcp.json>] [--cache <dir>] [--offline]
//                                 [--page <name|id>] [--refresh] [--max-age <days>] [--check-fresh]
// With --cache, the raw Figma response is saved there (and reused if already saved), so one page
// fetch can later serve every component on it via figma-node.mjs — Figma's per-month API limits
// for View/Collab seats are tiny.
// A file URL without node-id: only the page list is fetched (GET /files/:key?depth=1, cached as
// <cache>/<key>.pages.json) and printed as { file_key, name, pages: [{id, name, link}] }, exit 8 —
// re-run with a page link or --page <name|id>.
// --refresh bypasses the cache; --max-age N treats cache older than N days as a miss (unless
// --offline); --check-fresh prints "fresh" (exit 0) or "stale (cache <v1>, Figma <v2>)" (exit 7).
// Token (only needed when not cached): $FIGMA_TOKEN / $FIGMA_API_KEY / $FIGMA_ACCESS_TOKEN, or a
// Figma MCP server's --figma-api-key in the given (or nearest) .mcp.json or ~/.claude.json. Never printed.
// Output (JSON): { file_key, node: {id,name,type}, sets: [...], singles: [...], frames?: [...] }
//   sets    = component sets (e.g. "Quote", "Banner") with their variants and how often they're used
//   singles = components that aren't part of a set
//   frames  = only when the node has no instances/components: its top-level FRAME/SECTION/GROUP
//             children { id, name, type, size, children, link } to map to components by hand

import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { argOpt, hasFlag, maxAgeOpt, parseFigmaUrl, cacheStem, figmaLink, findToken, figmaGet, die } from './figma-common.mjs';
import { readJson, writeJson, writeNodeCache, fileMeta, ageDays, pagesFile, newestCacheEntry, syncIndex, runCheckFresh } from './figma-cache.mjs';

const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith('http'));
if (!url) die('Usage: node figma-inventory.mjs <figma-url> [--mcp path/to/.mcp.json] [--cache <dir>] [--offline] [--page <name|id>] [--refresh] [--max-age <days>] [--check-fresh]', 2);
const parsed = parseFigmaUrl(url);
if (!parsed?.fileKey) die('Not a Figma file/design URL', 2);
const { fileKey } = parsed;
let { nodeId } = parsed;
const offline = hasFlag(args, '--offline');
const refresh = hasFlag(args, '--refresh');
if (offline && refresh) die('--refresh and --offline contradict each other.', 2);
const maxAge = maxAgeOpt(args);

// Token is only looked up when a fetch is actually needed (cached pages need none).
let token = null;
const get = (path) => figmaGet(path, { token: (token ??= findToken({ mcp: argOpt(args, '--mcp') })) });

const cacheDir = argOpt(args, '--cache') ? resolve(argOpt(args, '--cache')) : null;

if (hasFlag(args, '--check-fresh')) {
  if (offline) die('--check-fresh needs the network (it makes one small request); drop --offline.', 2);
  if (!cacheDir) die('--check-fresh needs --cache <dir>.', 2);
  let cached = null;
  if (nodeId) {
    const idx = syncIndex(cacheDir);
    const f = idx.nodes[fileKey]?.[nodeId];
    cached = f ? idx.files[f] : null;
  } else cached = newestCacheEntry(cacheDir, fileKey)?.meta || null;
  await runCheckFresh({ cached, fileKey, get, die });
}

const usable = (c, what) => {
  if (!c) return false;
  if (maxAge == null || ageDays(c.fetched) <= maxAge) return true;
  if (offline) {
    console.error(`Note: cached ${what} is ${Math.floor(ageDays(c.fetched))} days old (> --max-age ${maxAge}); using it because of --offline.`);
    return true;
  }
  console.error(`Cached ${what} is older than ${maxAge} days — refetching.`);
  return false;
};

// No node-id: a legacy whole-file cache is still honoured; otherwise list pages (depth=1).
const legacyFile = cacheDir && join(cacheDir, `${cacheStem(fileKey, null)}.json`);
const pageArg = argOpt(args, '--page');
if (!nodeId && !(legacyFile && existsSync(legacyFile) && !refresh && !pageArg)) {
  const pf = cacheDir && pagesFile(cacheDir, fileKey);
  let pinfo = pf && !refresh && existsSync(pf) ? readJson(pf) : null;
  if (!usable(pinfo, 'page list')) pinfo = null;
  if (!pinfo) {
    if (offline) die(`${pf || 'No --cache given'}: page list not cached and --offline was given.`, 3);
    const r = await get(`/files/${fileKey}?depth=1`);
    pinfo = {
      fetched: new Date().toISOString(),
      file_key: fileKey,
      ...fileMeta(r),
      pages: (r.document?.children || []).map((p) => ({ id: p.id, name: p.name })),
    };
    if (pf) {
      mkdirSync(cacheDir, { recursive: true });
      writeJson(pf, pinfo);
    }
  }
  const pages = pinfo.pages || [];
  if (pageArg) {
    const want = pageArg.trim();
    const norm = want.replace(/-/g, ':');
    const hit =
      pages.find((p) => p.id === norm) || pages.find((p) => p.name === want) || pages.find((p) => p.name.trim().toLowerCase() === want.toLowerCase());
    if (!hit) die(`--page "${want}" not found. Pages: ${pages.map((p) => `${p.name} (${p.id})`).join(', ')}`, 2);
    nodeId = hit.id;
  } else {
    console.log(JSON.stringify({ file_key: fileKey, name: pinfo.name, pages: pages.map((p) => ({ ...p, link: figmaLink(fileKey, p.id) })) }, null, 2));
    console.error('This link has no node-id. Pick a page above and re-run with its link (or --page "<name|id>").');
    process.exit(8);
  }
}

let doc, components, componentSets;
const cacheFile = cacheDir && join(cacheDir, `${cacheStem(fileKey, nodeId)}.json`);
const cachedData = cacheFile && !refresh && existsSync(cacheFile) ? readJson(cacheFile) : null;
if (cacheFile && !refresh && existsSync(cacheFile) && !cachedData) console.error(`Ignoring unreadable cache file ${cacheFile}`);
let fresh = null;
if (usable(cachedData, 'data')) {
  ({ document: doc, components = {}, componentSets = {} } = cachedData);
} else if (offline) {
  die(`${cacheFile || 'No --cache given'}: not cached and --offline was given.`, 3);
} else {
  const r = await get(`/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`);
  const n = r.nodes?.[nodeId];
  if (!n?.document) die(`Figma API: node ${nodeId} not found in file ${fileKey}`, 1);
  ({ document: doc, components = {}, componentSets = {} } = n);
  fresh = fileMeta(r);
}

if (cacheFile && fresh) {
  writeNodeCache(cacheDir, `${cacheStem(fileKey, nodeId)}.json`, { fetched: new Date().toISOString(), file_key: fileKey, ...fresh, document: doc, components, componentSets });
}

// Count instances per main component, and note where component definitions live locally.
const uses = new Map(); // componentId -> { count, firstInstance }
const localDefs = new Map(); // component / set id -> node id (defined inside this node)
(function walk(n) {
  if (n.type === 'INSTANCE' && n.componentId) {
    const u = uses.get(n.componentId) || { count: 0, firstInstance: n.id };
    u.count += 1;
    uses.set(n.componentId, u);
  }
  if (n.type === 'COMPONENT' || n.type === 'COMPONENT_SET') localDefs.set(n.id, n.id);
  (n.children || []).forEach(walk);
})(doc);
// Component definitions placed on the page count as "present" even with no instances.
for (const id of localDefs.keys()) if (components[id] && !uses.has(id)) uses.set(id, { count: 0, firstInstance: null });

const link = (id) => figmaLink(fileKey, id);
const sets = new Map();
const singles = [];
for (const [cid, u] of uses) {
  const c = components[cid] || { name: cid };
  const setId = c.componentSetId;
  if (setId) {
    const s = sets.get(setId) || {
      id: setId,
      name: componentSets[setId]?.name || setId,
      remote: !!(componentSets[setId]?.remote ?? c.remote),
      instances: 0,
      variants: [],
    };
    s.instances += u.count;
    if (!s.variants.includes(c.name)) s.variants.push(c.name);
    s.sample_instance = s.sample_instance || u.firstInstance;
    sets.set(setId, s);
  } else {
    singles.push({ id: cid, name: c.name, remote: !!c.remote, instances: u.count, sample_instance: u.firstInstance });
  }
}
// Sets defined in this node but never instantiated (e.g. a components page).
for (const [id, s] of Object.entries(componentSets)) {
  if (!sets.has(id) && localDefs.has(id)) sets.set(id, { id, name: s.name, remote: false, instances: 0, variants: [] });
}

// Link to the definition when it's in this file; otherwise to an instance on this page.
const withLink = (x) => ({ ...x, link: link(x.remote && x.sample_instance ? x.sample_instance : x.id) });
const out = {
  file_key: fileKey,
  node: { id: doc.id, name: doc.name, type: doc.type },
  sets: [...sets.values()].map(withLink).sort((a, b) => b.instances - a.instances),
  singles: singles.map(withLink).sort((a, b) => b.instances - a.instances),
};
// No components at all (hand-drawn designs): list the top-level frames so they can be mapped.
if (!out.sets.length && !out.singles.length) {
  const FRAME_TYPES = new Set(['FRAME', 'SECTION', 'GROUP']);
  const r2 = (v) => Math.round(v * 100) / 100;
  out.frames = (doc.children || [])
    .filter((c) => FRAME_TYPES.has(c.type))
    .map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      ...(c.absoluteBoundingBox ? { size: `${r2(c.absoluteBoundingBox.width)}×${r2(c.absoluteBoundingBox.height)}` } : {}),
      children: (c.children || []).length,
      ...(c.visible === false ? { hidden: true } : {}),
      link: link(c.id),
    }));
  if (!out.frames.length && FRAME_TYPES.has(doc.type)) out.frames = [{ id: doc.id, name: doc.name, type: doc.type, children: (doc.children || []).length, link: link(doc.id) }];
  console.error('No component instances or definitions here — listing top-level frames instead (map them to components by hand).');
}
console.log(JSON.stringify(out, null, 2));
