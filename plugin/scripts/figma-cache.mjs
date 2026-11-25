// Cache helpers shared by the live-qa Figma scripts.
//
// Cache directory layout (all JSON):
//   <fileKey>__<nodeId-url-form>.json  node / page responses { fetched, file_key, version, lastModified,
//                                      name, document, components, componentSets }
//   <fileKey>__variables.json          local variables response (figma-vars.mjs)
//   <fileKey>.pages.json               page list from GET /files/:key?depth=1 (figma-inventory.mjs)
//   index.json                         { v, files: {cacheFile: meta}, nodes: {fileKey: {nodeId: cacheFile}},
//                                        meta: {fileKey: {componentOrSetId: cacheFile}} }
//                                      kept in sync on every write; rebuilt when missing/corrupt
//   remote-index.json                  { <component(-set) key>: { kind, file_key, node_id, name, resolved } }

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const INDEX_V = 1;
export const INDEX_FILE = 'index.json';
export const REMOTE_FILE = 'remote-index.json';

export const variablesFile = (dir, fileKey) => join(dir, `${fileKey}__variables.json`);
export const pagesFile = (dir, fileKey) => join(dir, `${fileKey}.pages.json`);

// Node-cache files: "<key>__<something>.json", except the variables cache.
const isNodeCacheName = (f) => /^[A-Za-z0-9]+__.+\.json$/.test(f) && !/__variables\.json$/.test(f);

export function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

// Atomic-ish write (tmp + rename) so an interrupted run never leaves a half-written cache file.
export function writeJson(p, obj, pretty = false) {
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, pretty ? JSON.stringify(obj, null, 1) : JSON.stringify(obj));
  renameSync(tmp, p);
}

export function findNode(n, id) {
  if (!n) return null;
  if (n.id === id) return n;
  for (const c of n.children || []) {
    const hit = findNode(c, id);
    if (hit) return hit;
  }
  return null;
}

export function ageDays(iso) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? (Date.now() - t) / 86400000 : Infinity;
}

// ------------------------------------------------------------ index

function scanFile(dir, f) {
  const data = readJson(join(dir, f));
  if (!data || !data.document) return null;
  const fileKey = data.file_key || f.split('__')[0];
  const ids = [];
  (function walk(n) {
    if (!n || !n.id) return;
    ids.push(n.id);
    (n.children || []).forEach(walk);
  })(data.document);
  const inDoc = new Set(ids);
  const metaIds = [...Object.keys(data.components || {}), ...Object.keys(data.componentSets || {})].filter((id) => !inDoc.has(id));
  return {
    fileKey,
    ids,
    metaIds,
    meta: {
      file_key: fileKey,
      fetched: data.fetched || null,
      version: data.version || null,
      lastModified: data.lastModified || null,
      root: data.document.id,
    },
  };
}

function emptyIndex() {
  return { v: INDEX_V, files: {}, nodes: {}, meta: {} };
}

function addToIndex(idx, f, scan, st) {
  idx.files[f] = { ...scan.meta, mtimeMs: st.mtimeMs, size: st.size };
  const fetchedOf = (g) => Date.parse(idx.files[g]?.fetched || '') || 0;
  const mine = Date.parse(scan.meta.fetched || '') || 0;
  for (const [bucket, list] of [['nodes', scan.ids], ['meta', scan.metaIds]]) {
    const m = (idx[bucket][scan.fileKey] ||= {});
    for (const id of list) {
      const cur = m[id];
      // Newest fetch wins when the same node is in several cache files (e.g. page + --refresh).
      if (!cur || cur === f || !idx.files[cur] || fetchedOf(cur) <= mine) m[id] = f;
    }
  }
}

function removeFromIndex(idx, f) {
  delete idx.files[f];
  for (const bucket of ['nodes', 'meta']) {
    for (const m of Object.values(idx[bucket])) for (const [id, g] of Object.entries(m)) if (g === f) delete m[id];
  }
}

function listNodeCacheFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(isNodeCacheName);
}

export function rebuildIndex(dir) {
  const idx = emptyIndex();
  const scans = [];
  for (const f of listNodeCacheFiles(dir)) {
    const scan = scanFile(dir, f);
    if (!scan) {
      console.error(`Skipping unreadable cache file ${f}`);
      continue;
    }
    scans.push([f, scan, statSync(join(dir, f))]);
  }
  scans.sort((a, b) => (Date.parse(a[1].meta.fetched || '') || 0) - (Date.parse(b[1].meta.fetched || '') || 0));
  for (const [f, scan, st] of scans) addToIndex(idx, f, scan, st);
  saveIndex(dir, idx);
  return idx;
}

function saveIndex(dir, idx) {
  if (!existsSync(dir)) return;
  try {
    writeJson(join(dir, INDEX_FILE), idx);
  } catch (e) {
    console.error(`Could not write ${INDEX_FILE}: ${e?.message || e}`);
  }
}

// Load index.json and bring it up to date with the directory: new/changed cache files are
// (re)scanned, removed ones trigger a full rebuild. Unchanged files are never re-parsed.
export function syncIndex(dir) {
  if (!existsSync(dir)) return emptyIndex();
  const idx = readJson(join(dir, INDEX_FILE));
  if (!idx || idx.v !== INDEX_V || typeof idx.files !== 'object' || typeof idx.nodes !== 'object') return rebuildIndex(dir);
  idx.meta ||= {};
  const present = listNodeCacheFiles(dir);
  const presentSet = new Set(present);
  if (Object.keys(idx.files).some((f) => !presentSet.has(f))) return rebuildIndex(dir);
  let changed = false;
  for (const f of present) {
    const st = statSync(join(dir, f));
    const known = idx.files[f];
    if (known && known.mtimeMs === st.mtimeMs && known.size === st.size) continue;
    const scan = scanFile(dir, f);
    if (known) removeFromIndex(idx, f);
    changed = true;
    if (!scan) {
      console.error(`Skipping unreadable cache file ${f}`);
      continue;
    }
    addToIndex(idx, f, scan, st);
  }
  if (changed) saveIndex(dir, idx);
  return idx;
}

// Find a node (document node, or a component / component-set id known only from the
// components maps) in the cache. Returns { file, data, node|null, metaOnly } or null.
export function findInCache(dir, fileKey, nodeId) {
  if (!dir || !existsSync(dir)) return null;
  let idx = syncIndex(dir);
  for (let attempt = 0; attempt < 2; attempt++) {
    const f = idx.nodes[fileKey]?.[nodeId];
    if (f) {
      const data = readJson(join(dir, f));
      const node = data?.document && findNode(data.document, nodeId);
      if (node) return { file: f, data, node, metaOnly: false };
    }
    const g = idx.meta[fileKey]?.[nodeId];
    if (!f && g) {
      const data = readJson(join(dir, g));
      if (data && (data.components?.[nodeId] || data.componentSets?.[nodeId])) return { file: g, data, node: null, metaOnly: true };
    }
    if (!f && !g) return null;
    idx = rebuildIndex(dir); // index pointed at a file that doesn't have it — rebuild once
  }
  return null;
}

// Newest cache entry for a file key (for --check-fresh without a node id).
export function newestCacheEntry(dir, fileKey) {
  const idx = syncIndex(dir);
  let best = null;
  for (const [f, m] of Object.entries(idx.files)) {
    if (m.file_key !== fileKey) continue;
    if (!best || (Date.parse(m.fetched || '') || 0) > (Date.parse(best.meta.fetched || '') || 0)) best = { file: f, meta: m };
  }
  return best;
}

export function writeNodeCache(dir, fname, obj) {
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, fname), obj);
  syncIndex(dir);
}

// Figma file-level metadata to keep beside cached documents.
export const fileMeta = (body) => ({
  ...(body?.version ? { version: body.version } : {}),
  ...(body?.lastModified ? { lastModified: body.lastModified } : {}),
  ...(body?.name ? { name: body.name } : {}),
});

// ------------------------------------------------------------ remote library index

export function loadRemoteIndex(dir) {
  const j = dir && readJson(join(dir, REMOTE_FILE));
  return j && typeof j === 'object' ? j : {};
}

export function saveRemoteIndex(dir, obj) {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, REMOTE_FILE), obj, true);
}

// ------------------------------------------------------------ freshness

// cached = { version, lastModified, fetched }, live = GET /files/:key?depth=1 body.
export function compareFreshness(cached, live) {
  if (cached.version && live.version) return { fresh: String(cached.version) === String(live.version), cacheV: cached.version, liveV: live.version };
  const liveT = Date.parse(live.lastModified || '');
  const cacheT = Date.parse(cached.lastModified || '') || Date.parse(cached.fetched || '');
  const fresh = Number.isFinite(liveT) && Number.isFinite(cacheT) ? liveT <= cacheT : false;
  return { fresh, cacheV: cached.version || cached.lastModified || `fetched ${cached.fetched || 'unknown'}`, liveV: live.version || live.lastModified || 'unknown' };
}

// Prints "fresh" / "stale (cache <v1>, Figma <v2>)" and exits 0 / 7.
export async function runCheckFresh({ cached, fileKey, get, die }) {
  if (!cached) die('Nothing cached for this node/file — nothing to compare (fetch it first).', 3);
  const live = await get(`/files/${fileKey}?depth=1`);
  const r = compareFreshness(cached, live);
  if (r.fresh) {
    console.log('fresh');
    process.exit(0);
  }
  console.log(`stale (cache ${r.cacheV}, Figma ${r.liveV})`);
  process.exit(7);
}
