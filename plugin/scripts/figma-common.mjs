// Shared helpers for the live-qa Figma scripts: URL / node-id parsing, token discovery and a
// single Figma REST client with timeouts and clear exit codes. The token is never printed.
//
// Exit codes used by figmaGet / die():
//   1 = other API / network error   2 = usage   3 = not cached (--offline)
//   4 = rate limited (429)          5 = token expired/invalid (401)   6 = no access to file (403)
//   (scripts also use) 6 = Variables API needs Enterprise (figma-vars), 7 = cache stale (--check-fresh),
//   8 = file URL without node-id: pick a page (figma-inventory)

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

export function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

// ------------------------------------------------------------ args

export function argOpt(args, k) {
  const i = args.indexOf(k);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

export const hasFlag = (args, k) => args.includes(k);

// --max-age <days> → number or null (usage error on junk).
export function maxAgeOpt(args) {
  const v = argOpt(args, '--max-age');
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) die('--max-age needs a number of days', 2);
  return n;
}

// ------------------------------------------------------------ ids & urls

// "4354-1837", "4354:1837", "I3766-12454%3B1037-34209", "I3766-12454;1037-34209" → API form
// "4354:1837" / "I3766:12454;1037:34209". Replaces EVERY hyphen (instance ids have several).
export function normalizeNodeId(raw) {
  if (!raw) return null;
  let s = String(raw);
  try {
    s = decodeURIComponent(s);
  } catch {
    /* already decoded */
  }
  return s.trim().replace(/-/g, ':');
}

// API id → URL / filename form: all ':' → '-', ';' → '%3B'.
export function nodeIdToUrlForm(id) {
  return encodeURIComponent(String(id).replace(/:/g, '-'));
}

// Cache filename stem for a node id (same encoding as the URL form, safe on every FS).
export const cacheStem = (fileKey, id) => `${fileKey}__${id ? nodeIdToUrlForm(id) : 'file'}`;

export const figmaLink = (fileKey, id) => `https://www.figma.com/design/${fileKey}/?node-id=${nodeIdToUrlForm(id)}`;

// Supports /design/, /file/, /proto/, /board/ and branch URLs
// (/design/<key>/branch/<branchKey>/… → the branch key is the file key the API needs).
export function parseFigmaUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/(^|\.)figma\.com$/.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:design|file|proto|board)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/);
  if (!m) return null;
  return {
    fileKey: m[2] || m[1],
    mainFileKey: m[1],
    branchKey: m[2] || null,
    nodeId: normalizeNodeId(u.searchParams.get('node-id')),
  };
}

// ------------------------------------------------------------ token discovery

const ENV_KEYS = ['FIGMA_TOKEN', 'FIGMA_API_KEY', 'FIGMA_ACCESS_TOKEN'];

function tokenFromServer(srv) {
  if (!srv || typeof srv !== 'object') return null;
  const a = Array.isArray(srv.args) ? srv.args.map(String) : [];
  for (let i = 0; i < a.length; i++) {
    const eq = a[i].match(/^--figma-api-key=(.+)$/);
    if (eq) return eq[1];
    if (a[i] === '--figma-api-key' && a[i + 1]) return a[i + 1];
  }
  const env = srv.env || {};
  for (const k of ['FIGMA_API_KEY', 'FIGMA_TOKEN', 'FIGMA_ACCESS_TOKEN']) if (env[k] && !/^\$\{/.test(env[k])) return env[k];
  return null;
}

function tokenFromServers(servers) {
  for (const srv of Object.values(servers || {})) {
    const t = tokenFromServer(srv);
    if (t) return t;
  }
  return null;
}

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

export function findToken({ mcp } = {}) {
  for (const k of ENV_KEYS) if (process.env[k]) return process.env[k];

  let mcpPath = mcp ? resolve(mcp) : null;
  if (!mcpPath) {
    for (let d = process.cwd(); ; d = dirname(d)) {
      if (existsSync(join(d, '.mcp.json'))) {
        mcpPath = join(d, '.mcp.json');
        break;
      }
      if (dirname(d) === d) break;
    }
  }
  if (mcpPath) {
    const j = readJson(mcpPath);
    const t = j && tokenFromServers(j.mcpServers || j.servers);
    if (t) return t;
  }

  const cj = readJson(join(homedir(), '.claude.json'));
  if (cj) {
    const projects = cj.projects || {};
    // Projects containing the cwd first (most specific), then global servers, then any project.
    const cwd = process.cwd();
    const ordered = Object.keys(projects).sort((a, b) => {
      const ia = cwd === a || cwd.startsWith(a + '/') ? a.length : -1;
      const ib = cwd === b || cwd.startsWith(b + '/') ? b.length : -1;
      return ib - ia;
    });
    const near = ordered.filter((p) => cwd === p || cwd.startsWith(p + '/'));
    for (const p of near) {
      const t = tokenFromServers(projects[p]?.mcpServers);
      if (t) return t;
    }
    const t = tokenFromServers(cj.mcpServers);
    if (t) return t;
    for (const p of ordered) {
      const t2 = tokenFromServers(projects[p]?.mcpServers);
      if (t2) return t2;
    }
  }
  die(
    'A Figma personal access token is required (the OAuth Figma MCP can\'t be used by scripts). ' +
      'Set FIGMA_TOKEN, or add --figma-api-key=… to a Figma MCP server in .mcp.json (pass --mcp <path>) or ~/.claude.json.',
    2,
  );
}

// ------------------------------------------------------------ API client

// Low-level request: returns { status, ok, body, errMsg, headers }. Only network errors / timeouts
// exit here; HTTP errors are left to the caller (figmaGet dies, figmaTry returns them).
export async function figmaRequest(path, { token, timeoutMs = 60000 } = {}) {
  const url = `https://api.figma.com/v1${path}`;
  let res;
  try {
    res = await fetch(url, { headers: { 'X-Figma-Token': token }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') die(`Figma API timed out after ${Math.round(timeoutMs / 1000)}s (${path.split('?')[0]}).`, 1);
    die(`Figma API network error: ${e?.message || e}`, 1);
  }
  const text = await res.text().catch(() => '');
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const errMsg = (body && (body.err || body.message)) || (text && !body ? text.slice(0, 200) : '') || res.statusText;
  const ok = res.ok && !!body && !body.err && !(body.status >= 400) && !(body.error === true);
  return { status: res.status, ok, body, errMsg, headers: res.headers };
}

// HTTP failure → { code, msg } using the exit codes above.
export function httpError({ status, errMsg, headers }) {
  if (status === 429) {
    const ra = Number(headers?.get?.('retry-after'));
    const tier = headers?.get?.('x-figma-rate-limit-type') || 'unknown';
    const when = Number.isFinite(ra) && ra > 0 ? (ra >= 3600 ? `~${Math.round((ra / 86400) * 10) / 10} days` : `${ra}s`) : 'an unknown time';
    return { code: 4, msg: `Figma rate limit (${tier} tier): retry in ${when}. Use the cache (--cache/--offline) or seed docs.` };
  }
  if (status === 401 || (status === 403 && /token/i.test(errMsg || ''))) {
    return { code: 5, msg: `Figma token expired/invalid (HTTP ${status}). Create a new personal access token.` };
  }
  if (status === 403) return { code: 6, msg: `No access to this Figma file (HTTP 403): ${errMsg}. The token's account must be able to open it.` };
  return { code: 1, msg: `Figma API ${status}: ${errMsg || 'invalid response'}${status === 404 ? ' (file or node not found)' : ''}` };
}

// Like figmaGet but never exits on HTTP errors: { body } or { error: { code, msg, status } }.
export async function figmaTry(path, opts) {
  const r = await figmaRequest(path, opts);
  if (r.ok) return { body: r.body };
  return { error: { ...httpError(r), status: r.status } };
}

// ------------------------------------------------------------ variables

const hex2 = (c) => Math.round(c * 255).toString(16).padStart(2, '0');
function varValue(v, names) {
  if (v && typeof v === 'object') {
    if (v.type === 'VARIABLE_ALIAS') return { alias: v.id, ...(names[v.id] ? { name: names[v.id] } : {}) };
    if ('r' in v && 'g' in v && 'b' in v) {
      const a = v.a ?? 1;
      return `#${hex2(v.r)}${hex2(v.g)}${hex2(v.b)}${a < 1 ? ` / ${Math.round(a * 100) / 100}` : ''}`;
    }
  }
  return v;
}

// GET /v1/files/:key/variables/local body (or its .meta, or an already-compact map) →
// { variableId: { name, collection, resolvedType, valuesByMode: { modeName: value } } }.
export function compactVariables(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const meta = raw.meta || raw;
  if (!meta.variables) return raw; // already compact
  const cols = meta.variableCollections || {};
  const names = Object.fromEntries(Object.values(meta.variables).map((v) => [v.id, v.name]));
  const out = {};
  for (const v of Object.values(meta.variables)) {
    const col = cols[v.variableCollectionId];
    const modeName = Object.fromEntries((col?.modes || []).map((m) => [m.modeId, m.name]));
    out[v.id] = {
      name: v.name,
      collection: col?.name || v.variableCollectionId,
      resolvedType: v.resolvedType,
      valuesByMode: Object.fromEntries(Object.entries(v.valuesByMode || {}).map(([m, val]) => [modeName[m] || m, varValue(val, names)])),
    };
  }
  return out;
}

export async function figmaGet(path, opts = {}) {
  const r = await figmaRequest(path, opts);
  if (!r.ok) {
    const e = httpError(r);
    die(e.msg, e.code);
  }
  return r.body;
}
