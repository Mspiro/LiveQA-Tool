// Folder access for ~/.live-qa via the File System Access API.
// The chosen directory handle is kept in IndexedDB so it survives panel reloads;
// Chrome may ask to re-allow access after a browser restart (one click).

const DB = 'live-qa';
const STORE = 'handles';

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getSavedRoot() {
  return idbGet('root');
}

export async function pickRoot() {
  const handle = await window.showDirectoryPicker({ id: 'live-qa', mode: 'readwrite' });
  await idbSet('root', handle);
  return handle;
}

export async function permission(handle, request = false) {
  const opts = { mode: 'readwrite' };
  let p = await handle.queryPermission(opts);
  if (p !== 'granted' && request) p = await handle.requestPermission(opts);
  return p;
}

async function readJSON(dir, name) {
  const fh = await dir.getFileHandle(name);
  const file = await fh.getFile();
  return JSON.parse(await file.text());
}

async function tryDir(dir, name) {
  try {
    return await dir.getDirectoryHandle(name);
  } catch {
    return null;
  }
}

// Accepts either ~/.live-qa (contains projects/) or a single project folder (contains project.json).
export async function listProjects(root) {
  const projects = [];
  const errors = [];
  const projectsDir = await tryDir(root, 'projects');
  const dirs = [];
  if (projectsDir) {
    for await (const entry of projectsDir.values()) if (entry.kind === 'directory') dirs.push(entry);
  } else {
    dirs.push(root);
  }
  for (const dir of dirs) {
    try {
      const config = await readJSON(dir, 'project.json');
      projects.push({ name: config.name || dir.name, dir, config });
    } catch (e) {
      if (projectsDir) errors.push(`${dir.name}: no readable project.json`);
    }
  }
  return { projects, errors, isProjectsRoot: !!projectsDir };
}

export async function loadSpecs(projectDir) {
  const specs = [];
  const errors = [];
  const dir = await tryDir(projectDir, 'specs');
  if (!dir) return { specs, errors: ['No specs/ folder yet — run /live-qa:spec <component> in Claude'] };
  for await (const entry of dir.values()) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue;
    try {
      const spec = JSON.parse(await (await entry.getFile()).text());
      if (!spec.fingerprint?.root || !Array.isArray(spec.checks)) throw new Error('missing fingerprint or checks');
      specs.push(spec);
    } catch (e) {
      errors.push(`${entry.name}: ${e.message}`);
    }
  }
  specs.sort((a, b) => a.component.localeCompare(b.component));
  return { specs, errors };
}

// Resolve a path like "refs/quotes--desktop.png" inside the project folder to an object URL.
export async function fileURL(projectDir, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  let dir = projectDir;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
  const file = await (await dir.getFileHandle(parts.at(-1))).getFile();
  return URL.createObjectURL(file);
}

// Short, stable hash (FNV-1a, 6 hex chars) — keeps report names for ?page=1 and ?page=2 apart.
export function shortHash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

// "<stamp>_<host-path>[_<query hash>].json"
export function reportFileName(report, prefix = '') {
  const u = new URL(report.url);
  const slug = (u.host + u.pathname).replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80);
  const stamp = String(report.scannedAt || new Date().toISOString()).replace(/[:.]/g, '-').slice(0, 19);
  const q = u.search && u.search !== '?' ? `_${shortHash(u.search)}` : '';
  return `${prefix}${stamp}_${slug}${q}.json`;
}

export async function writeReport(projectDir, report) {
  const dir = await projectDir.getDirectoryHandle('reports', { create: true });
  const name = reportFileName(report);
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify(report, null, 2));
  await w.close();
  return `reports/${name}`;
}

// ------------------------------------------------------------ site patterns
//
// A site pattern is host[:port][/path-prefix]:
//   "undco.ddev.site"  "*.unct.ddev.site"  "localhost:3000"  "127.0.0.1:8080"  "example.org/de/*"
// - `*` in the host matches one or more whole DNS labels (never crosses into the path);
// - no port in the pattern → any port; localhost, 127.0.0.1 and [::1] are the same host;
// - a path matches as a prefix on segment boundaries ("/de/*" and "/de" match /de and /de/…).
// A scheme ("https://") in the pattern is ignored.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const normHost = (h) => {
  const x = String(h || '').toLowerCase().replace(/\.$/, '');
  return LOOPBACK.has(x) ? 'localhost' : x;
};
const DEFAULT_PORT = { 'http:': '80', 'https:': '443' };

export function sitePatternText(s) {
  return typeof s === 'string' ? s : s?.pattern || s?.host || '';
}

export function parseSitePattern(raw) {
  let s = sitePatternText(raw).trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  let host;
  let rest;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    host = s.slice(0, end + 1);
    rest = s.slice(end + 1);
  } else {
    const m = s.match(/^[^:/]*/);
    host = m[0];
    rest = s.slice(host.length);
  }
  let port = '';
  const pm = rest.match(/^:(\d+|\*)/);
  if (pm) {
    port = pm[1] === '*' ? '' : pm[1];
    rest = rest.slice(pm[0].length);
  }
  let path = rest.split(/[?#]/)[0].replace(/\*+$/, '').replace(/\/+$/, '');
  if (path && !path.startsWith('/')) path = `/${path}`;
  host = normHost(host);
  return { host, port, path, wildcard: host.includes('*'), text: `${host}${port ? `:${port}` : ''}${path}` };
}

// url: a URL, a URL string, or (old callers) a bare hostname.
function toLocation(url) {
  if (url instanceof URL) return url;
  const s = String(url || '');
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`);
  } catch {
    return null;
  }
}

function hostMatches(host, patternHost) {
  if (!patternHost.includes('*')) return host === patternHost;
  const LABEL = '[^.]+';
  const re = new RegExp(
    '^' + patternHost.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join(`${LABEL}(?:\\.${LABEL})*`) + '$',
    'i',
  );
  return re.test(host);
}

// Higher = more specific: port + path > port > path > exact host > wildcard host.
export function siteSpecificity(pattern) {
  const p = typeof pattern === 'object' && pattern?.text !== undefined ? pattern : parseSitePattern(pattern);
  const literal = p.host.replace(/\*/g, '').length;
  return (p.port ? 1e7 : 0) + (p.path ? 1e6 : 0) + (p.wildcard ? 0 : 1e5) + Math.min(p.path.length, 999) * 100 + Math.min(literal, 99);
}

// Returns the specificity score (> 0) when the URL matches the pattern, otherwise 0.
export function siteScore(url, pattern) {
  const u = toLocation(url);
  const p = parseSitePattern(pattern);
  if (!u || !p.host) return 0;
  if (!hostMatches(normHost(u.hostname), p.host)) return 0;
  if (p.port && p.port !== (u.port || DEFAULT_PORT[u.protocol] || '')) return 0;
  if (p.path) {
    const path = u.pathname || '/';
    if (path !== p.path && !path.startsWith(`${p.path}/`)) return 0;
  }
  return siteSpecificity(p);
}

export function matchesSite(url, pattern) {
  return siteScore(url, pattern) > 0;
}

// Projects whose sites match the URL, most specific first. Each: { project, pattern, score }.
// conflicts: patterns claimed word-for-word by more than one of the matching projects.
export function resolveProjects(url, projects) {
  const matches = [];
  for (const project of projects || []) {
    let best = null;
    for (const s of project?.sites || []) {
      const score = siteScore(url, s);
      if (score && (!best || score > best.score)) best = { project, pattern: sitePatternText(s), score };
    }
    if (best) matches.push(best);
  }
  matches.sort((a, b) => b.score - a.score || a.project.name.localeCompare(b.project.name));
  const owners = new Map();
  for (const m of matches) {
    for (const s of m.project.sites || []) {
      if (!siteScore(url, s)) continue;
      const t = parseSitePattern(s).text;
      owners.set(t, new Set([...(owners.get(t) || []), m.project.name]));
    }
  }
  const conflicts = [...owners].filter(([, names]) => names.size > 1).map(([pattern, names]) => ({ pattern, projects: [...names] }));
  return { matches, conflicts };
}

// A URL that the pattern certainly matches (wildcards filled in) — used to detect overlaps.
function sampleURL(pattern) {
  const p = parseSitePattern(pattern);
  const host = p.host.replace(/\*/g, 'sample') || 'x';
  return `http://${host}${p.port ? `:${p.port}` : ''}${p.path || '/'}`;
}

// Pairs of site patterns in different projects that can match the same page (for the setup page).
// kind: 'same' (identical pattern) | 'overlap' (one covers the other).
export function siteOverlaps(projects) {
  const out = [];
  const list = (projects || []).flatMap((pr) => (pr.sites || []).map((s) => ({ project: pr.name, pattern: sitePatternText(s) })));
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (a.project === b.project) continue;
      const same = parseSitePattern(a.pattern).text === parseSitePattern(b.pattern).text;
      if (same || matchesSite(sampleURL(a.pattern), b.pattern) || matchesSite(sampleURL(b.pattern), a.pattern)) {
        out.push({ kind: same ? 'same' : 'overlap', a, b });
      }
    }
  }
  return out;
}

// ------------------------------------------------------------ tombstoned JSON lists
//
// accepted.json and mappings.json: removal writes a tombstone ({ ...entry, removed: true, updated })
// so merging an older copy doesn't bring the entry back. Merge = union by key, keeping the entry
// with the latest `updated` (entries without `updated` are the oldest).
const newer = (a, b) => (a.updated || '') >= (b.updated || '');

export function mergeTombstoned(keyOf, ...lists) {
  const map = new Map();
  for (const list of lists) {
    for (const a of Array.isArray(list) ? list : []) {
      if (!a || typeof a !== 'object') continue;
      const k = keyOf(a);
      const prev = map.get(k);
      if (!prev || newer(a, prev)) map.set(k, a);
    }
  }
  return [...map.values()];
}

export const mappingKey = (m) => `${m.component}|${m.selector}|${m.site || ''}`;
export const mergeMappings = (...lists) => mergeTombstoned(mappingKey, ...lists);

// Mappings that apply on this URL: not removed, and (if the mapping names a site) that site matches.
export function activeMappingsFor(url, mappings) {
  return (mappings || [])
    .filter((m) => m && !m.removed && m.component && m.selector && (!m.site || matchesSite(url, m.site)))
    .map(({ component, selector }) => ({ component, selector }));
}

// The project fields the popup needs, also when running from the cache (no folder access).
export function projectPayload(name, config = {}) {
  const p = {
    name,
    sites: config.sites || [],
    breakpoints: config.breakpoints || {},
    a11yIgnore: config.a11y_ignore || [],
    tokensMode: config.tokens_mode || 'css-vars',
  };
  if (config.desktop_min != null) p.desktopMin = config.desktop_min;
  if (config.deep_scan != null) p.deep = !!config.deep_scan;
  if (config.repo) p.repo = config.repo;
  if (config.token_map) p.tokenMap = config.token_map;
  return p;
}

// Read a file inside the project folder as a data: URL (used to hand Figma refs to the in-page panel).
export async function fileDataURL(projectDir, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  let dir = projectDir;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p);
  const file = await (await dir.getFileHandle(parts.at(-1))).getFile();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

// Read every project's specs + reference images and cache them in extension storage, so the popup
// works even when Chrome has dropped folder access (after a restart).
export async function cacheProjects(root) {
  const { projects, errors } = await listProjects(root);
  const summary = [];
  const cachedAt = new Date().toISOString();
  for (const p of projects) {
    const { specs, errors: specErrors } = await loadSpecs(p.dir);
    const refs = {};
    for (const spec of specs) {
      for (const path of Object.values(spec.refs || {})) {
        if (refs[path]) continue;
        try {
          refs[path] = await fileDataURL(p.dir, path);
        } catch {}
      }
    }
    // Manual component mappings: merge the folder's mappings.json with the cached copy (tombstones win
    // by `updated`), so they apply without folder access too. The popup writes the file back.
    const mKey = `mappings:${p.name}`;
    const cachedMappings = (await chrome.storage.local.get(mKey))[mKey] || [];
    const mappings = mergeMappings(await readProjectJSON(p.dir, 'mappings.json', []), cachedMappings);
    await chrome.storage.local.set({ [`specs:${p.name}`]: specs, [`refs:${p.name}`]: refs, [mKey]: mappings });
    summary.push({ name: p.name, sites: p.config.sites || [], specs: specs.length, errors: specErrors, dir: p.dir, config: p.config });
  }
  await chrome.storage.local.set({ projects: projects.map((p) => ({ ...projectPayload(p.name, p.config), cachedAt })) });
  await removeStaleCache(projects.map((p) => p.name));
  return { projects: summary, errors };
}

// Drop cached specs / refs / accepted / mappings of projects that are no longer in the folder.
const CACHE_PREFIXES = ['specs:', 'refs:', 'accepted:', 'mappings:'];
export async function removeStaleCache(keepNames) {
  const keep = new Set(keepNames);
  const keys = chrome.storage.local.getKeys ? await chrome.storage.local.getKeys() : Object.keys(await chrome.storage.local.get(null));
  const stale = keys.filter((k) => {
    const prefix = CACHE_PREFIXES.find((pre) => k.startsWith(pre));
    return prefix && !keep.has(k.slice(prefix.length));
  });
  if (stale.length) await chrome.storage.local.remove(stale);
  return stale;
}

// Small JSON files in the project folder (e.g. accepted.json). Missing file → fallback.
export async function readProjectJSON(projectDir, name, fallback) {
  try {
    const file = await (await projectDir.getFileHandle(name)).getFile();
    return JSON.parse(await file.text());
  } catch {
    return fallback;
  }
}

export async function writeProjectJSON(projectDir, name, data) {
  const fh = await projectDir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify(data, null, 2));
  await w.close();
}
