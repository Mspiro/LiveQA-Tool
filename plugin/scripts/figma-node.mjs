#!/usr/bin/env node
// Get one Figma node (component set, component, frame…) as compact design data, using the local
// cache first so Figma's small monthly API limits aren't spent twice on the same design.
// Usage: node figma-node.mjs <figma-url> --cache <dir> [--mcp <path/to/.mcp.json>] [--offline]
//                            [--depth N (default 8)] [--max-bytes N (default 400000)]
//                            [--refresh] [--max-age <days>] [--check-fresh]
//                            [--resolve-remote | --no-resolve-remote] [--vars <variables.json>]
//   Looks for the node inside any cached response in <dir> (via <dir>/index.json, e.g. a whole page
//   saved by figma-inventory.mjs --cache). If not found and not --offline, fetches it once and saves it.
//   --refresh       bypass the cache, refetch and overwrite
//   --max-age N     cached data older than N days counts as a miss (unless --offline)
//   --check-fresh   one cheap GET /files/:key?depth=1; prints "fresh" (exit 0) or
//                   "stale (cache <v1>, Figma <v2>)" (exit 7); prints no node data
//   Remote library components: when the node is an INSTANCE of a component from another (library)
//   file — or with --resolve-remote, a remote component / component-set id listed by
//   figma-inventory — the component key is resolved via /component_sets/:key or /components/:key
//   (cached in <dir>/remote-index.json), the library node is fetched (cache-first) and added as
//   `library_node` with `library: {file_key, node_id, name, kind, …}`. If it can't be resolved
//   (offline, not published, no access, rate limit) the output carries `remote: true,
//   library_unresolved: true` and a note goes to stderr. --no-resolve-remote turns this off.
//   --vars <path>   a figma-vars.mjs cache (default: <dir>/<file_key>__variables.json if present);
//                   bound variables are then named: vars: { fills: [{ id, name }] }.
// Output: compact JSON tree — layout, sizes, spacing, radius, fills, strokes, effects, text styles.
//   Children deeper than --depth, or cut to keep the output under --max-bytes, are replaced by
//   `truncated: <omitted descendant count>`; fetch a deeper node id for those.
//   Frames without auto-layout: children get `pos: {x, y}` (relative to the parent's box) and the
//   parent gets `gaps: {row: [vertical gaps], column: [horizontal gaps]}` and
//   `inferredLayout: 'column'|'row'|'none'`. Grid auto-layout → layout.mode 'grid' with rows/columns/
//   rowGap/columnGap, children `gridPos`. Wrap → layout.wrap + layout.rowGap.
//   Bound variables: `vars: { <prop>: ['VariableID:…'] }` (names with --vars) and `varProps: [<prop>…]`.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { argOpt, hasFlag, maxAgeOpt, parseFigmaUrl, cacheStem, figmaLink, findToken, figmaGet, figmaTry, compactVariables, die } from './figma-common.mjs';
import {
  findInCache,
  findNode,
  syncIndex,
  newestCacheEntry,
  writeNodeCache,
  fileMeta,
  ageDays,
  readJson,
  variablesFile,
  loadRemoteIndex,
  saveRemoteIndex,
  runCheckFresh,
} from './figma-cache.mjs';

const args = process.argv.slice(2);
const url = args.find((a) => a.startsWith('http'));
const opt = (k) => argOpt(args, k);
const cacheDir = opt('--cache') && resolve(opt('--cache'));
const usage =
  'Usage: node figma-node.mjs <figma-url> --cache <dir> [--mcp .mcp.json] [--offline] [--depth 8] [--max-bytes 400000] ' +
  '[--refresh] [--max-age <days>] [--check-fresh] [--resolve-remote|--no-resolve-remote] [--vars <variables.json>]';
if (!url || !cacheDir) die(usage, 2);
const parsed = parseFigmaUrl(url);
const checkFresh = hasFlag(args, '--check-fresh');
if (!parsed?.fileKey || (!parsed.nodeId && !checkFresh)) die('URL needs a Figma file key and a node-id', 2);
const { fileKey, nodeId } = parsed;
const maxDepth = Math.max(1, Number(opt('--depth')) || 8);
const maxBytes = Math.max(10000, Number(opt('--max-bytes')) || 400000);
const offline = hasFlag(args, '--offline');
const refresh = hasFlag(args, '--refresh');
if (offline && refresh) die('--refresh and --offline contradict each other.', 2);
const maxAge = maxAgeOpt(args);
const forceRemote = hasFlag(args, '--resolve-remote');
const noRemote = hasFlag(args, '--no-resolve-remote');

let token = null;
const tok = () => (token ??= findToken({ mcp: opt('--mcp') }));
const get = (path) => figmaGet(path, { token: tok() });
const tryGet = (path) => figmaTry(path, { token: tok() });

// ------------------------------------------------------------ --check-fresh

if (checkFresh) {
  if (offline) die('--check-fresh needs the network (it makes one small request); drop --offline.', 2);
  let cached = null;
  if (nodeId) {
    const idx = syncIndex(cacheDir);
    const f = idx.nodes[fileKey]?.[nodeId];
    cached = f ? idx.files[f] : null;
  } else cached = newestCacheEntry(cacheDir, fileKey)?.meta || null;
  await runCheckFresh({ cached, fileKey, get, die });
}

// ------------------------------------------------------------ cache-first node lookup

// Returns { node, data, source, stale? } for (key, id) from cache, honouring --refresh / --max-age.
function cached(key, id) {
  if (refresh) return null;
  const hit = findInCache(cacheDir, key, id);
  if (!hit) return null;
  const age = ageDays(hit.data.fetched);
  if (maxAge != null && age > maxAge) {
    if (!offline) {
      console.error(`Cache for ${id} is ${Math.floor(age)} days old (> --max-age ${maxAge}); refetching.`);
      return null;
    }
    console.error(`Note: cache for ${id} is ${Math.floor(age)} days old (> --max-age ${maxAge}); using it because of --offline.`);
  }
  return { ...hit, source: `cache:${hit.file}` };
}

// Fetch one node via /files/:key/nodes and cache it. Returns hit-like object or { error }.
async function fetchNode(key, id, { soft = false } = {}) {
  const path = `/files/${key}/nodes?ids=${encodeURIComponent(id)}`;
  let body;
  if (soft) {
    const r = await tryGet(path);
    if (r.error) return { error: r.error.msg };
    body = r.body;
  } else body = await get(path);
  const n = body.nodes?.[id];
  if (!n?.document) {
    if (soft) return { error: `node ${id} not found in file ${key}` };
    die(`Figma API: node ${id} not found in file ${key}`, 1);
  }
  const data = {
    fetched: new Date().toISOString(),
    file_key: key,
    ...fileMeta(body),
    document: n.document,
    components: n.components,
    componentSets: n.componentSets,
  };
  writeNodeCache(cacheDir, `${cacheStem(key, id)}.json`, data);
  return { node: n.document, data, source: 'figma-api (now cached)' };
}

let found = cached(fileKey, nodeId);
if (found?.metaOnly) {
  // Only known from a components map (e.g. a remote set id listed by figma-inventory).
  const m = found.data.components?.[nodeId] || found.data.componentSets?.[nodeId];
  if (!m.remote) found = null; // local component on a page we haven't cached — fetch it below
}
if (!found) {
  if (offline) die(`Node ${nodeId} is not in the cache (${cacheDir}) and --offline was given.`, 3);
  found = await fetchNode(fileKey, nodeId);
}
const components = found.data.components || {};
const componentSets = found.data.componentSets || {};

// ------------------------------------------------------------ remote library resolution

async function resolveRemote(comp, compId) {
  const set = comp.componentSetId && componentSets[comp.componentSetId];
  const useSet = !!(set && set.key);
  const kind = useSet ? 'component_set' : 'component';
  const key = useSet ? set.key : comp.key;
  const name = useSet ? set.name : comp.name;
  const out = { kind, key, name, variant: useSet && comp.name !== set.name ? comp.name : undefined, compId };
  if (!key) return { ...out, error: 'no component key in the file response' };

  const ri = loadRemoteIndex(cacheDir);
  let entry = refresh ? null : ri[key];
  if (entry?.error) return { ...out, error: `${entry.error} (cached in remote-index.json; use --refresh to retry)` };
  if (!entry) {
    if (offline) return { ...out, error: 'library location not in remote-index.json and --offline was given' };
    const r = await tryGet(`/${kind}s/${key}`);
    if (r.error) {
      // Remember permanent failures (unpublished / no access); never cache rate limits or bad tokens.
      if (r.error.status === 404 || r.error.code === 6) {
        ri[key] = { kind, name, error: r.error.status === 404 ? 'component not found in any published library (404)' : 'no access to the library (403)', at: new Date().toISOString() };
        saveRemoteIndex(cacheDir, ri);
      }
      return { ...out, error: r.error.msg };
    }
    const m = r.body.meta || {};
    if (!m.file_key || !m.node_id) return { ...out, error: 'Figma returned no file_key/node_id for this component' };
    entry = { kind, file_key: m.file_key, node_id: m.node_id, name: m.name || name, resolved: new Date().toISOString() };
    if (m.containing_frame?.pageName) entry.page = m.containing_frame.pageName;
    ri[key] = entry;
    saveRemoteIndex(cacheDir, ri);
  }
  const library = { file_key: entry.file_key, node_id: entry.node_id, name: entry.name, kind, key, link: figmaLink(entry.file_key, entry.node_id) };
  if (out.variant) library.variant = out.variant;
  let hit = cached(entry.file_key, entry.node_id);
  if (hit?.metaOnly) hit = null;
  if (!hit) {
    if (offline) return { ...out, library, error: 'library node not cached and --offline was given' };
    hit = await fetchNode(entry.file_key, entry.node_id, { soft: true });
    if (hit.error) return { ...out, library, error: hit.error };
  }
  if (out.variant && hit.node.type === 'COMPONENT_SET') {
    const v = (hit.node.children || []).find((c) => c.name === out.variant);
    if (v) library.variant_node_id = v.id;
  }
  return { ...out, library, hit };
}

let remote = null; // { library?, hit?, error? }
let targetIsMeta = false;
if (found.metaOnly) {
  targetIsMeta = true;
  const comp = components[nodeId] || null;
  const set = componentSets[nodeId];
  // A remote set id: resolve via its own key.
  remote = comp ? await resolveRemote(comp, nodeId) : await resolveRemote({ key: set.key, name: set.name, componentSetId: nodeId }, nodeId);
} else if (!noRemote && found.node.type === 'INSTANCE' && components[found.node.componentId]?.remote) {
  remote = await resolveRemote(components[found.node.componentId], found.node.componentId);
} else if (forceRemote) {
  console.error(`Note: ${nodeId} is not an instance of a remote library component; nothing to resolve.`);
}
if (remote?.error) {
  console.error(
    `Note: ${remote.name || 'this component'} lives in another (library) file and could not be resolved: ${remote.error}. ` +
      (targetIsMeta ? 'No node data available (remote: true, library_unresolved: true).' : 'Output shows the instance only (remote: true, library_unresolved: true).'),
  );
}

// ------------------------------------------------------------ variables map (optional)

let varsMap = null;
{
  const vp = opt('--vars') ? resolve(opt('--vars')) : variablesFile(cacheDir, fileKey);
  if (existsSync(vp)) {
    const raw = readJson(vp);
    if (raw) varsMap = compactVariables(raw);
    else console.error(`Ignoring unreadable variables file ${vp}`);
  } else if (opt('--vars')) die(`--vars: ${vp} not found`, 2);
}

// ------------------------------------------------------------ paint / effect helpers

const r2 = (v) => Math.round(v * 100) / 100;
const hex = ({ r, g, b, a = 1 }, opacity = 1) => {
  const h = [r, g, b].map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('');
  const al = r2(a * opacity);
  return al < 1 ? `#${h} / ${al}` : `#${h}`;
};
const rgba = ({ r, g, b, a = 1 }, opacity = 1) => `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${r2(a * opacity)})`;
const blend = (m) => (m && m !== 'NORMAL' && m !== 'PASS_THROUGH' ? m.toLowerCase().replace(/_/g, '-') : undefined);

// Linear gradient → CSS angle (0 = to top, 90 = to right) from the first two handles, in Figma's
// normalised (0–1) box space. Stop positions: the handle line is extended to where it leaves the
// 0–1 box and each stop is placed proportionally along that segment. This is the same maths as
// Framelink's get_figma_data, so the numbers match what developers were shown.
function linearGradient(p) {
  const stopsRaw = p.gradientStops || [];
  const [h0, h1] = p.gradientHandlePositions || [];
  const dx = h1 && h0 ? h1.x - h0.x : 0;
  const dy = h1 && h0 ? h1.y - h0.y : 0;
  if (!h0 || !h1 || (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9)) {
    return { angle: 180, stops: stopsRaw.map((s) => ({ color: rgba(s.color, p.opacity ?? 1), pos: Math.round(s.position * 100) })) };
  }
  let angle = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
  angle = ((angle % 360) + 360) % 360;
  // Parameter t along h0 + t·(h1-h0) where the line crosses the box edges x∈{0,1}, y∈{0,1}.
  const ts = [];
  if (Math.abs(dx) > 1e-9) ts.push((0 - h0.x) / dx, (1 - h0.x) / dx);
  if (Math.abs(dy) > 1e-9) ts.push((0 - h0.y) / dy, (1 - h0.y) / dy);
  const inside = ts.filter((t) => {
    const x = h0.x + t * dx;
    const y = h0.y + t * dy;
    return x > -1e-6 && x < 1 + 1e-6 && y > -1e-6 && y < 1 + 1e-6;
  });
  let tStart = inside.length ? Math.min(...inside) : 0;
  let tEnd = inside.length ? Math.max(...inside) : 1;
  if (tEnd - tStart < 1e-9) [tStart, tEnd] = [0, 1];
  const span = tEnd - tStart;
  return {
    angle: Math.round(angle),
    stops: stopsRaw.map((s) => ({ color: rgba(s.color, p.opacity ?? 1), pos: Math.round(((s.position - tStart) / span) * 100) })),
  };
}

function paint(p) {
  const bm = blend(p.blendMode);
  if (p.type === 'SOLID') return bm ? { type: 'solid', color: hex(p.color, p.opacity ?? 1), blendMode: bm } : hex(p.color, p.opacity ?? 1);
  if (p.type === 'IMAGE') return { type: 'image', scaleMode: p.scaleMode, ...(p.opacity != null && p.opacity < 1 ? { opacity: r2(p.opacity) } : {}), ...(bm ? { blendMode: bm } : {}) };
  if (p.type.startsWith('GRADIENT_')) {
    const type = p.type.slice(9).toLowerCase(); // linear | radial | angular | diamond
    let o;
    if (type === 'linear') o = { type, ...linearGradient(p) };
    else {
      const h0 = p.gradientHandlePositions?.[0];
      o = {
        type,
        ...(h0 ? { center: `${r2(h0.x * 100)}% ${r2(h0.y * 100)}%` } : {}),
        stops: (p.gradientStops || []).map((s) => ({ color: rgba(s.color, p.opacity ?? 1), pos: r2(s.position * 100) })),
      };
    }
    if (bm) o.blendMode = bm;
    return o;
  }
  return { type: p.type.toLowerCase(), ...(bm ? { blendMode: bm } : {}) };
}

// Figma lists paints bottom → top; CSS lists the top layer first.
const paints = (list) => (list || []).filter((p) => p.visible !== false).map(paint).reverse();

const EFFECT = { DROP_SHADOW: 'drop-shadow', INNER_SHADOW: 'inner-shadow', LAYER_BLUR: 'layer-blur', BACKGROUND_BLUR: 'background-blur' };
function effect(e) {
  const type = EFFECT[e.type] || e.type.toLowerCase();
  if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
    const o = { type, x: r2(e.offset?.x || 0), y: r2(e.offset?.y || 0), blur: r2(e.radius || 0), spread: r2(e.spread || 0), color: rgba(e.color || { r: 0, g: 0, b: 0, a: 1 }) };
    const bm = blend(e.blendMode);
    if (bm) o.blendMode = bm;
    return o;
  }
  return { type, blur: r2(e.radius || 0) };
}

// ------------------------------------------------------------ text helpers

const CASE_CSS = { UPPER: ['textTransform', 'uppercase'], LOWER: ['textTransform', 'lowercase'], TITLE: ['textTransform', 'capitalize'], SMALL_CAPS: ['fontVariantCaps', 'small-caps'], SMALL_CAPS_FORCED: ['fontVariantCaps', 'all-small-caps'] };

function lineHeight(st) {
  const size = st.fontSize;
  if (st.lineHeightUnit === 'INTRINSIC_%') return 'normal'; // Figma "Auto"
  if (st.lineHeightUnit === 'FONT_SIZE_%' && st.lineHeightPercentFontSize != null) return `${r2(st.lineHeightPercentFontSize / 100)}em`;
  return st.lineHeightPx && size ? `${r2(st.lineHeightPx / size)}em` : undefined;
}

function font(st) {
  const f = {
    family: st.fontFamily,
    weight: st.fontWeight,
    size: st.fontSize,
    lineHeight: lineHeight(st),
    letterSpacing: st.letterSpacing && st.fontSize ? `${r2(st.letterSpacing / st.fontSize)}em` : undefined,
    textCase: st.textCase,
    align: st.textAlignHorizontal?.toLowerCase(),
    italic: st.italic || undefined,
    decoration: st.textDecoration && st.textDecoration !== 'NONE' ? st.textDecoration.toLowerCase().replace('strikethrough', 'line-through') : undefined,
  };
  const c = CASE_CSS[st.textCase];
  if (c) f[c[0]] = c[1];
  return f;
}

function ranges(n) {
  const cso = n.characterStyleOverrides;
  const table = n.styleOverrideTable;
  if (!cso?.length || !table || !Object.keys(table).length) return undefined;
  const chars = n.characters || '';
  const base = n.style || {};
  const out = [];
  const seen = new Set();
  const done = new Set();
  for (let i = 0; i < cso.length; i++) {
    const sid = cso[i];
    if (!sid || done.has(sid) || !table[sid]) continue;
    done.add(sid);
    let j = i;
    while (j < cso.length && cso[j] === sid) j++;
    const ov = table[sid];
    const merged = { ...base, ...ov };
    // Keep the lineHeight unit consistent with whichever style set it.
    if (!('lineHeightUnit' in ov) && ('lineHeightPx' in ov || 'lineHeightPercentFontSize' in ov)) merged.lineHeightUnit = base.lineHeightUnit;
    const r = { font: font(merged), fills: ov.fills ? paints(ov.fills) : paints(n.fills) };
    const key = JSON.stringify(r);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text: chars.slice(i, j).slice(0, 40), ...r });
  }
  return out.length ? out : undefined;
}

// ------------------------------------------------------------ compact

const LEAF = new Set(['VECTOR', 'BOOLEAN_OPERATION']);
function countDescendants(n) {
  let c = 0;
  for (const ch of n.children || []) c += 1 + countDescendants(ch);
  return c;
}

const hasAutoLayout = (n) => !!n.layoutMode && n.layoutMode !== 'NONE';

// Every VARIABLE_ALIAS id under a boundVariables entry (arrays, per-corner objects, …).
function aliasIds(v) {
  const ids = [];
  (function walk(x) {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) return x.forEach(walk);
    if (x.type === 'VARIABLE_ALIAS' && x.id) return ids.push(x.id);
    Object.values(x).forEach(walk);
  })(v);
  return ids;
}

function boundVars(bv) {
  const out = {};
  for (const [k, v] of Object.entries(bv)) {
    const ids = [...new Set(aliasIds(v))];
    if (!ids.length) continue;
    out[k] = varsMap ? ids.map((id) => (varsMap[id]?.name ? { id, name: varsMap[id].name } : { id })) : ids;
  }
  return out;
}

// For a parent without auto-layout: gaps between consecutive children along each axis (only when
// the children don't overlap on that axis) and the layout they seem to follow.
const OVERLAP_TOL = 0.5;
function inferLayout(children) {
  const boxes = children
    .filter((c) => c.visible !== false && c.layoutPositioning !== 'ABSOLUTE' && c.absoluteBoundingBox)
    .map((c) => c.absoluteBoundingBox);
  if (boxes.length < 2) return null;
  const axis = (pos, len) => {
    const s = [...boxes].sort((a, b) => a[pos] - b[pos]);
    const gaps = [];
    for (let i = 1; i < s.length; i++) {
      const g = s[i][pos] - (s[i - 1][pos] + s[i - 1][len]);
      if (g < -OVERLAP_TOL) return null;
      gaps.push(Math.max(0, Math.round(g)));
    }
    return gaps;
  };
  const row = axis('y', 'height'); // vertical gaps (children stacked top → bottom)
  const column = axis('x', 'width'); // horizontal gaps (children side by side)
  const out = {};
  if (row || column) out.gaps = { ...(row ? { row } : {}), ...(column ? { column } : {}) };
  out.inferredLayout = row && !column ? 'column' : column && !row ? 'row' : 'none';
  return out;
}

function compact(n, depth, limit, parent = null) {
  const o = { id: n.id, name: n.name, type: n.type };
  if (n.visible === false) o.hidden = true;
  const bb = n.absoluteBoundingBox;
  if (bb) o.size = `${r2(bb.width)}×${r2(bb.height)}`;
  const pbb = parent?.absoluteBoundingBox;
  if (bb && pbb && (!hasAutoLayout(parent) || n.layoutPositioning === 'ABSOLUTE')) o.pos = { x: r2(bb.x - pbb.x), y: r2(bb.y - pbb.y) };
  if (parent?.layoutMode === 'GRID' && n.gridRowAnchorIndex != null) {
    o.gridPos = { row: n.gridRowAnchorIndex, col: n.gridColumnAnchorIndex };
    if (n.gridRowSpan > 1) o.gridPos.rowSpan = n.gridRowSpan;
    if (n.gridColumnSpan > 1) o.gridPos.colSpan = n.gridColumnSpan;
  }
  if (n.layoutMode && n.layoutMode !== 'NONE') {
    o.layout = { mode: n.layoutMode === 'HORIZONTAL' ? 'row' : n.layoutMode === 'VERTICAL' ? 'column' : n.layoutMode.toLowerCase() };
    if (n.itemSpacing) o.layout.gap = n.itemSpacing;
    const pad = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map((v) => v || 0);
    if (pad.some(Boolean)) o.layout.padding = pad.join(' ');
    if (n.primaryAxisAlignItems) o.layout.justify = n.primaryAxisAlignItems.toLowerCase();
    if (n.counterAxisAlignItems) o.layout.align = n.counterAxisAlignItems.toLowerCase();
    if (n.layoutMode === 'GRID') {
      if (n.gridRowCount != null) o.layout.rows = n.gridRowCount;
      if (n.gridColumnCount != null) o.layout.columns = n.gridColumnCount;
      if (n.gridRowGap != null) o.layout.rowGap = n.gridRowGap;
      if (n.gridColumnGap != null) o.layout.columnGap = n.gridColumnGap;
      if (n.gridRowsSizing) o.layout.rowsSizing = n.gridRowsSizing;
      if (n.gridColumnsSizing) o.layout.columnsSizing = n.gridColumnsSizing;
    }
    if (n.layoutWrap === 'WRAP') {
      o.layout.wrap = true;
      if (n.counterAxisSpacing != null) o.layout.rowGap = n.counterAxisSpacing;
      if (n.counterAxisAlignContent && n.counterAxisAlignContent !== 'AUTO') o.layout.alignContent = n.counterAxisAlignContent.toLowerCase();
    }
  }
  if (n.layoutSizingHorizontal || n.layoutSizingVertical) o.sizing = `${(n.layoutSizingHorizontal || '-').toLowerCase()}/${(n.layoutSizingVertical || '-').toLowerCase()}`;
  if (n.layoutPositioning === 'ABSOLUTE') o.position = 'absolute';
  if (n.clipsContent) o.clips = true;
  if (n.cornerRadius) o.radius = n.cornerRadius;
  else if (n.rectangleCornerRadii) o.radius = n.rectangleCornerRadii.join(' ');
  const f = paints(n.fills);
  if (f.length) o.fills = f;
  const s = paints(n.strokes);
  if (s.length) {
    o.strokes = { colors: s, weight: n.strokeWeight, align: n.strokeAlign?.toLowerCase() };
    const w = n.individualStrokeWeights;
    if (w) o.strokes.sides = { top: w.top, right: w.right, bottom: w.bottom, left: w.left };
    if (n.strokeDashes?.length) o.strokes.dashes = n.strokeDashes;
  }
  const eff = (n.effects || []).filter((e) => e.visible !== false).map(effect);
  if (eff.length) o.effects = eff;
  if (n.opacity != null && n.opacity < 1) o.opacity = r2(n.opacity);
  const bm = blend(n.blendMode);
  if (bm) o.blendMode = bm;
  if (n.type === 'TEXT') {
    o.text = (n.characters || '').slice(0, 80);
    o.font = font(n.style || {});
    const rg = ranges(n);
    if (rg) o.ranges = rg;
  }
  if (n.componentId) o.componentId = n.componentId;
  if (n.componentProperties) o.props = Object.fromEntries(Object.entries(n.componentProperties).map(([k, v]) => [k.split('#')[0], v.value]));
  if (n.boundVariables && Object.keys(n.boundVariables).length) {
    o.vars = boundVars(n.boundVariables);
    o.varProps = Object.keys(n.boundVariables);
  }
  if (n.children?.length && !LEAF.has(n.type)) {
    if (!hasAutoLayout(n)) Object.assign(o, inferLayout(n.children) || {});
    if (depth >= limit) o.truncated = countDescendants(n);
    else o.children = n.children.map((c) => compact(c, depth + 1, limit, n));
  }
  return o;
}

const setId = components[nodeId]?.componentSetId;
const build = (limit) => {
  const out = {
    source: found.source,
    fetched: found.data.fetched,
    file_key: fileKey,
    ...(found.data.version ? { version: found.data.version } : {}),
    ...(found.data.lastModified ? { lastModified: found.data.lastModified } : {}),
    note: setId && !targetIsMeta ? `This node is one variant of component set ${setId} (${componentSets[setId]?.name}); fetch that for all variants.` : undefined,
  };
  if (remote) {
    out.remote = true;
    if (remote.library) out.library = remote.library;
    if (remote.error) {
      out.library_unresolved = true;
      out.library_error = remote.error;
    } else {
      out.library_source = remote.hit.source;
      out.library_fetched = remote.hit.data.fetched;
    }
  }
  if (targetIsMeta) {
    // The requested id is a remote component/set: the library node *is* the answer.
    out.node = remote?.hit ? compact(remote.hit.node, 0, limit) : null;
    if (!remote?.hit) out.component = { id: nodeId, name: remote?.name, key: remote?.key, kind: remote?.kind };
  } else {
    out.node = compact(found.node, 0, limit);
    if (remote?.hit) out.library_node = compact(remote.hit.node, 0, limit);
  }
  return out;
};

let limit = maxDepth;
let text = JSON.stringify(build(limit), null, 1);
while (Buffer.byteLength(text) > maxBytes && limit > 1) {
  limit -= 1;
  text = JSON.stringify(build(limit), null, 1);
}
if (limit < maxDepth || text.includes('"truncated":')) {
  const why = limit < maxDepth ? `output capped at ${Math.round(maxBytes / 1000)}KB, so depth was reduced to ${limit}` : `depth limit ${limit} reached`;
  console.error(
    `Note: ${why}; nodes with "truncated": <n> had n descendants omitted. Run figma-node on a deeper node id (a child's id) for full detail, or raise --depth/--max-bytes.`,
  );
  if (Buffer.byteLength(text) > maxBytes) console.error(`Note: still ${Math.round(Buffer.byteLength(text) / 1000)}KB at depth 1 — pick a smaller node.`);
}
console.log(text);
if (targetIsMeta && !remote?.hit) process.exit(offline ? 3 : 1);
