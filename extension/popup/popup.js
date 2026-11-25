// live-qa popup: the whole UI. The engine in the page keeps results, selection and highlights,
// so closing the popup (e.g. clicking the page) loses nothing; reopening restores the view.
import {
  getSavedRoot, permission, cacheProjects, writeReport, reportFileName, resolveProjects, readProjectJSON, writeProjectJSON,
  mergeTombstoned, mergeMappings, mappingKey, activeMappingsFor, sitePatternText,
} from '../lib/fs.js';
import { ensureEngine, engine, execInFrame, storybookFrame, sizeStorybookPreview, restoreStorybookPreview } from '../lib/inject.js';
import { withDebugger, explainProperty } from '../lib/cdp.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DETACHED = params.has('window'); // running in the movable pop-out window
if (DETACHED) document.body.classList.add('detached');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = {
  tab: null,
  root: null, // folder handle (may exist without permission)
  granted: false,
  project: null, // { name, sites, breakpoints }
  projectDir: null, // handle, only when granted
  specs: [],
  refs: {},
  report: null,
  selected: null,
  focusKey: null,
  filter: 'all',
  auto: false,
  picking: false,
  view: 'design', // detail tab: 'design' | 'a11y'
  a11yKey: null, // accessibility finding highlighted on the page
  axe: {}, // instance id -> axe-core result
  accepted: [], // issues accepted as intentional (accepted.json in the project folder)
  accepting: null, // "part|prop" of the design check whose accept form is open
  sweep: null, // responsive sweep results
  sweepOpen: null, // "id|width" cell expanded in the sweep grid
  sweepMode: 'issues', // sweep view: 'issues' (grouped by size) | 'grid'
  sizeFilter: 'all', // issues view filter: all | every | mobile | tablet | desktop | wide
  sweepIssueOpen: null, // expanded issue key in the issues view
  states: {}, // instance id -> { running } | { results, at } | { error }
  why: {}, // "id|part|prop" -> { summary } | { running } | { error }
  debugging: false, // a DevTools-protocol action is running (only one at a time)
  storybook: null, // { frameId, url } when this tab is a Storybook manager: the engine runs in the preview iframe
  matches: [], // projects whose sites match this page, most specific first ({ project, pattern, score })
  conflicts: [], // site patterns claimed word-for-word by more than one project
  mappings: [], // manual component mappings (mappings.json, with tombstones)
  mapping: null, // open "Map this element" panel: the unmatched element + form state
};

// Held while a DevTools-protocol action runs (sweep, states, "Why?", view at width). If the popup
// closes mid-action the port drops and background.js detaches the debugger and unfreezes/unmarks
// the page. done() tells background the action cleaned up itself. Reconnects if the service worker
// was restarted meanwhile.
function actionPort(kind = 'debug') {
  let port;
  let finished = false;
  const open = () => {
    port = chrome.runtime.connect({ name: `${kind}:${state.tab.id}` });
    port.onDisconnect.addListener(() => {
      if (!finished) open();
    });
  };
  open();
  return {
    done() {
      if (finished) return;
      finished = true;
      try {
        port.postMessage({ done: true });
        port.disconnect();
      } catch {}
    },
  };
}

const call = async (method, ...args) => {
  await ensureEngine(state.tab.id);
  return engine(state.tab.id, method, ...args);
};

function setStatus(text, error = false) {
  $('status').textContent = text || '';
  $('status').classList.toggle('error', error);
}

function showMessage(html) {
  $('toolbar').hidden = true;
  $('content').innerHTML = `<div class="empty">${html}</div>`;
}

// ------------------------------------------------------------ project + specs

// Read the folder (needs access) and refresh the cache, so the popup also works without access later.
async function readFolder(url) {
  const { projects } = await cacheProjects(state.root);
  const data = await readCache(url);
  if (!data) return null;
  const p = projects.find((pr) => pr.name === data.project.name);
  state.projectDir = p?.dir || null;
  return { ...data, errors: p?.errors || [], fromCache: false };
}

// Several projects can claim a page (e.g. "localhost" and "localhost:3000"): the most specific wins,
// unless the user picked another one in the header switcher (remembered per origin).
const choiceKey = (url) => `projectChoice:${new URL(url).origin}`;

async function chooseProject(url, projects) {
  const { matches, conflicts } = resolveProjects(url, projects);
  state.matches = matches;
  state.conflicts = conflicts;
  if (!matches.length) return null;
  const key = choiceKey(url);
  const chosen = (await chrome.storage.local.get(key))[key];
  return (matches.find((m) => m.project.name === chosen) || matches[0]).project;
}

// Accepted issues live in accepted.json in the project folder (shared, survives spec rebuilds) and
// are cached in extension storage so they still apply without folder access.
// Undo doesn't delete an entry: it writes a tombstone ({ ...entry, removed: true, updated }), so a
// removal made here or by a teammate isn't brought back by merging an older copy. Merge = union by
// key, keeping the entry with the latest `updated` (entries without `updated` are the oldest).
const acceptedKey = (a) => `${a.component}|${a.part}|${a.prop}|${a.breakpoint}`;
const mergeAccepted = (...lists) => mergeTombstoned(acceptedKey, ...lists);

const activeAccepted = () => state.accepted.filter((a) => !a.removed);

// Load a tombstoned list (accepted.json / mappings.json): folder file ∪ extension cache, written back
// to both when they differ.
async function loadTombstoned(file, cacheKey, merge) {
  const cached = (await chrome.storage.local.get(cacheKey))[cacheKey] || [];
  if (!state.projectDir) return merge(cached);
  const onDisk = await readProjectJSON(state.projectDir, file, []);
  const merged = merge(onDisk, cached);
  if (JSON.stringify(merged) !== JSON.stringify(onDisk)) await writeProjectJSON(state.projectDir, file, merged).catch(() => {});
  await chrome.storage.local.set({ [cacheKey]: merged });
  return merged;
}

// Save: re-read the file first so changes a teammate made meanwhile aren't overwritten. Returns
// { list, saved } — saved = written to the project folder (not only the extension cache).
async function saveTombstoned(file, cacheKey, merge, list) {
  let saved = false;
  if (state.projectDir) {
    try {
      list = merge(await readProjectJSON(state.projectDir, file, []), list);
      await writeProjectJSON(state.projectDir, file, list);
      saved = true;
    } catch {}
  }
  await chrome.storage.local.set({ [cacheKey]: list });
  return { list, saved };
}

const loadAccepted = (projectName) => loadTombstoned('accepted.json', `accepted:${projectName}`, mergeAccepted);

async function saveAccepted() {
  const { list, saved } = await saveTombstoned('accepted.json', `accepted:${state.project.name}`, mergeAccepted, state.accepted);
  state.accepted = list;
  return saved;
}

// Manual component mappings (mappings.json): "this selector is that component", for pages where the
// spec fingerprint doesn't find it. Same tombstone merge as accepted.json.
const loadMappings = (projectName) => loadTombstoned('mappings.json', `mappings:${projectName}`, mergeMappings);
const activeMappings = () => activeMappingsFor(state.tab.url, state.mappings);

async function saveMappings() {
  const { list, saved } = await saveTombstoned('mappings.json', `mappings:${state.project.name}`, mergeMappings, state.mappings);
  state.mappings = list;
  return saved;
}

async function acceptCheck(sel, part, prop, scope, reason) {
  const breakpoint = scope === 'all' ? '*' : sel.breakpoint;
  const now = new Date().toISOString();
  const entry = { component: sel.component, part, prop, breakpoint, reason, date: now.slice(0, 10), updated: now };
  state.accepted = [...state.accepted.filter((a) => acceptedKey(a) !== acceptedKey(entry)), entry];
  const saved = await saveAccepted();
  state.accepting = null;
  await scan();
  setStatus(saved ? 'Accepted — saved to accepted.json.' : 'Accepted — saved in the extension (allow folder access to write accepted.json).');
}

async function unaccept(sel, part, prop) {
  const updated = new Date().toISOString();
  const hit = (a) => !a.removed && a.component === sel.component && a.part === part && a.prop === prop && (a.breakpoint === '*' || a.breakpoint === sel.breakpoint);
  state.accepted = state.accepted.map((a) => (hit(a) ? { ...a, removed: true, updated } : a));
  await saveAccepted();
  await scan();
  setStatus('No longer accepted.');
}

// Chrome only shows the folder-permission prompt reliably in a full tab, not in a popup.
function openSetup(grant = false) {
  chrome.tabs.create({ url: chrome.runtime.getURL(`setup/setup.html${grant ? '?grant=1' : ''}`) });
  window.close();
}

async function readCache(url) {
  const { projects = [] } = await chrome.storage.local.get('projects');
  const project = await chooseProject(url, projects);
  if (!project) return null;
  const got = await chrome.storage.local.get([`specs:${project.name}`, `refs:${project.name}`]);
  return { project, specs: got[`specs:${project.name}`] || [], refs: got[`refs:${project.name}`] || {}, errors: [], fromCache: true };
}

function cachedFrom(project = state.project) {
  const at = project?.cachedAt && new Date(project.cachedAt);
  return at && !isNaN(at) ? ` (cached from ${at.toLocaleString()})` : '';
}

function allowAccessBanner(project) {
  $('banner').innerHTML = `Using cached specs${esc(cachedFrom(project))}. <button class="link" id="allow">Allow folder access</button> to reload them.`;
  $('allow').onclick = () => openSetup(true);
}

// Header: project switcher when several projects claim this page; warning when two claim the same pattern.
function renderProjectChoice() {
  const sw = $('projsel');
  if (state.matches.length > 1 && state.project) {
    sw.innerHTML = state.matches
      .map((m) => `<option value="${esc(m.project.name)}"${m.project.name === state.project.name ? ' selected' : ''}>${esc(m.project.name)} (${esc(m.pattern)})</option>`)
      .join('');
    sw.hidden = false;
    sw.onchange = async () => {
      await chrome.storage.local.set({ [choiceKey(state.tab.url)]: sw.value });
      location.reload();
    };
  } else sw.hidden = true;
  const warn = $('projwarn');
  warn.innerHTML = state.conflicts
    .map((c) => `⚠ <code>${esc(c.pattern)}</code> is listed by ${c.projects.map((n) => `<code>${esc(n)}</code>`).join(' and ')} — using <code>${esc(state.project?.name)}</code>. Make the patterns distinct (add a port or path) in project.json.`)
    .join('<br>');
}

// ------------------------------------------------------------ actions

const checkKey = (c) => `${c.part}|${c.prop}`;

async function scan() {
  if (!state.specs.length) return;
  try {
    state.report = await call('scan', state.specs, scanOpts());
    state.stale = false;
    await syncFromEngine(false);
    setStatus(scanStatus());
  } catch (e) {
    setStatus(explain(e), true);
  }
  render();
}

const scanOpts = () => {
  const p = state.project;
  const opts = { breakpoints: p.breakpoints, a11yIgnore: p.a11yIgnore || [], accepted: activeAccepted(), tokensMode: p.tokensMode || p.tokens_mode || 'css-vars', mappings: activeMappings() };
  const desktopMin = p.desktopMin ?? p.desktop_min;
  if (desktopMin != null) opts.desktopMin = desktopMin;
  if (p.deep ?? p.deep_scan) opts.deep = true;
  return opts;
};

// Pull results + selection from the page (they survive the popup closing).
async function syncFromEngine(render_ = true) {
  const snap = await call('snapshot');
  state.report = snap.report;
  state.selected = snap.selectedId;
  state.focusKey = snap.focusKey;
  state.picking = snap.picking;
  state.auto = snap.auto;
  state.stale = !!snap?.stale; // highlighted element was removed from the page
  if (render_) render();
  return snap;
}

function scanStatus() {
  if (state.stale) return 'The page changed — click Scan';
  if (!state.report) return '';
  const n = state.report.instances.length;
  const t = new Date(state.report.scannedAt).toLocaleTimeString();
  const where = state.storybook ? 'Storybook preview' : 'window';
  return `${n} component${n === 1 ? '' : 's'} found · ${where} ${state.report.viewport.width}px · scanned ${t}`;
}

async function select(id) {
  if (emu) await stopEmulation();
  state.selected = id;
  state.a11yKey = null;
  state.accepting = null;
  if (id && state.view === 'sweep') state.view = 'design';
  state.focusKey = null;
  await call('highlight', id);
  render();
}

async function focusCheck(key) {
  const sel = state.report?.instances.find((i) => i.id === state.selected);
  if (!sel) return;
  state.focusKey = state.focusKey === key ? null : key;
  const check = state.focusKey && sel.checks.find((c) => checkKey(c) === key);
  if (check) {
    if (!(await call('focus', sel.id, check))) setStatus(`"${check.part}" isn't rendered in this instance`, true);
  } else {
    await call('highlight', sel.id);
  }
  render();
}

async function pick() {
  if (state.mapping) closeMapping();
  if (!state.report) await scan();
  await call('startPick');
  state.picking = true;
  setStatus(DETACHED ? 'Now click a component on the page. Esc cancels.' : 'Now click a component on the page. Reopen live-qa to see its checks.');
  render();
}

async function setAuto(on) {
  state.auto = on;
  await call('watch', on);
}

async function clearOverlay() {
  await stopEmulation({ rescan: false });
  await call('clear');
  state.report = null;
  state.selected = state.focusKey = null;
  setStatus('Highlights cleared.');
  render();
}

async function exportReport() {
  if (!state.report) return;
  const report = { ...state.report, extension: chrome.runtime.getManifest().version, project: state.project.name, specs: state.specs.map((s) => s.component) };
  // $schema + engine come from the engine's report (newer engines); keep them at the top of the file.
  const ordered = {};
  for (const k of ['$schema', 'engine', 'extension']) if (report[k] !== undefined) ordered[k] = report[k];
  Object.assign(ordered, report);
  if (state.sweep) {
    report.sweep = {
      widths: state.sweep.widths.map((w) => ({ width: w, size: sizeName(w) })),
      at: state.sweep.at,
      issues: sweepIssues().map(({ id, component, label, kind, title, part, prop, tags, every, sizes, perSize }) => ({ instance: id, component, label, kind, title, part, prop, tags, allSizes: every, widths: sizes, perSize })),
    };
  }
  if (state.projectDir) {
    try {
      const path = await writeReport(state.projectDir, ordered);
      return setStatus(`Saved ~/.live-qa/projects/${state.project.name}/${path}`);
    } catch {}
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(ordered, null, 2)], { type: 'application/json' }));
  a.download = reportFileName(ordered, 'live-qa_');
  a.click();
  setStatus(`Downloaded ${a.download}`);
}

function explain(e) {
  const m = e.message || String(e);
  if (/Cannot access|chrome:\/\/|extensions gallery/i.test(m)) return 'Chrome does not allow extensions on this page.';
  return m;
}

// ------------------------------------------------------------ rendering

function countChips(c) {
  return ['fail', 'warn', 'accepted', 'pass'].filter((k) => c[k]).map((k) => `<span class="chip ${k}">${c[k]} ${k}</span>`).join('');
}

function render() {
  $('toolbar').hidden = false;
  // With a project switcher in the header, the <select> shows the name.
  $('proj').textContent = state.project ? `${state.matches.length > 1 ? '' : `${state.project.name} · `}${state.specs.length} spec${state.specs.length === 1 ? '' : 's'}` : '';
  $('export').disabled = !state.report;
  $('clear').disabled = !state.report;
  $('pick').classList.toggle('active', state.picking);
  $('auto').checked = state.auto;
  const content = $('content');
  $('sweep').disabled = !!state.sweeping;
  $('sweep').textContent = state.sweeping ? 'Sweeping…' : 'Sweep';
  if (state.mapping) return renderMapping();
  if (state.sweep && state.view === 'sweep') {
    content.innerHTML = sweepHtml();
    $('sweepback').onclick = async () => {
      state.view = 'design';
      await stopEmulation();
      await call('highlight', null).catch(() => {});
      render();
    };
    content.querySelectorAll('[data-cell]').forEach((td) => (td.onclick = () => ((state.sweepOpen = state.sweepOpen === td.dataset.cell ? null : td.dataset.cell), render())));
    content.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => ((state.sweepMode = b.dataset.mode), render())));
    content.querySelectorAll('[data-size]').forEach((b) => (b.onclick = () => ((state.sizeFilter = b.dataset.size), render())));
    content.querySelectorAll('[data-ikey]').forEach((li) => (li.onclick = (ev) => {
      const row = ev.target.closest('tr[data-iw]');
      if (row) return focusSweepIssue(li.dataset.ikey, Number(row.dataset.iw));
      state.sweepIssueOpen = li.dataset.ikey;
      focusSweepIssue(li.dataset.ikey);
    }));
    return;
  }
  const sel = state.report && state.selected && state.report.instances.find((i) => i.id === state.selected);
  const sum = sel
    ? sel.counts
    : (state.report?.instances || []).reduce((t, i) => ({ fail: t.fail + i.counts.fail, warn: t.warn + i.counts.warn, pass: t.pass + i.counts.pass }), { fail: 0, warn: 0, pass: 0 });
  $('sum').innerHTML = state.report ? countChips(sum) : '';

  if (!state.report) {
    content.innerHTML = `<div class="empty">Click <strong>Scan</strong> to check ${state.specs.map((s) => `<code>${esc(s.component)}</code>`).join(', ')} on this page.</div>`;
    return;
  }
  if (sel) return renderDetail(sel);

  const all = state.report.instances;
  if (!all.length) {
    content.innerHTML = `${blindSpotsHtml(state.report)}<div class="empty">No spec'd components on this page.<br><br>Looking for: ${state.specs.map((s) => `<code>${esc(s.component)}</code> (<code>${esc(s.fingerprint.root)}</code>)`).join(', ')}</div>`;
    return;
  }
  const total = all.reduce((t, i) => ({ fail: t.fail + (i.status === 'fail'), warn: t.warn + (i.status === 'warn'), pass: t.pass + (i.status === 'pass') }), { fail: 0, warn: 0, pass: 0 });
  const shown = all.filter((i) => state.filter === 'all' || i.status !== 'pass');
  const depth = (i) => {
    let d = 0;
    for (let p = i.parentId; p; p = all.find((x) => x.id === p)?.parentId) d++;
    return d;
  };
  content.innerHTML = `
    ${blindSpotsHtml(state.report)}
    ${state.sweep ? `<div class="sweep-link"><button id="opensweep">Sweep results · ${sweepIssues().length} issues by size →</button></div>` : ''}
    <div class="filters">
      <button data-f="all" class="${state.filter === 'all' ? 'active' : ''}">All (${all.length})</button>
      <button data-f="issues" class="${state.filter === 'issues' ? 'active' : ''}">With issues (${total.fail + total.warn})</button>
    </div>
    <ul class="list">
      ${shown
        .map(
          (i) => `<li data-id="${esc(i.id)}" style="padding-left:${12 + depth(i) * 16}px">
            <span class="dot ${i.status}"></span>
            <span><span class="name">${esc(i.label)} #${i.index}</span>${i.mapped ? ' <span class="chip mapped" title="Found through a manual mapping (mappings.json)">mapped</span>' : ''}<br>
            <span class="sub">${esc(i.breakpoint || '—')} layout${i.layout?.width != null ? ` · ${i.layout.width}px wide` : ''}${i.variants.length ? ' · ' + i.variants.map(esc).join(', ') : ''}${i.visible ? '' : ' · hidden'}</span></span>
            <span class="counts">${countChips(i.counts)}${i.a11y?.counts?.fail ? `<span class="chip a11y" title="Accessibility issues">a11y ${i.a11y.counts.fail}</span>` : ''}</span>
          </li>`,
        )
        .join('')}
    </ul>`;
  content.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => ((state.filter = b.dataset.f), render())));
  content.querySelectorAll('li[data-id]').forEach((li) => (li.onclick = () => select(li.dataset.id)));
  $('opensweep')?.addEventListener('click', () => ((state.view = 'sweep'), render()));
}

// What the scan couldn't look at (shadow DOM, iframes, cross-origin stylesheets). Engines without
// report.diagnostics show nothing.
function blindSpotsHtml(report) {
  const d = report?.diagnostics;
  if (!d || typeof d !== 'object') return '';
  const parts = [];
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const fr = d.iframes || {};
  if (fr.total > 0) parts.push(`${plural(fr.total, 'iframe')}${fr.crossOrigin > 0 ? ` (${fr.crossOrigin} cross-origin)` : ''}`);
  const sheets = Array.isArray(d.skippedStylesheets) ? d.skippedStylesheets : [];
  if (sheets.length) parts.push(`<span title="${esc(sheets.map((x) => x?.href || '').filter(Boolean).join('\n'))}">${plural(sheets.length, 'stylesheet')} from other domains (token audit incomplete)</span>`);
  if (d.shadowHosts > 0) parts.push(`components inside shadow DOM are not detected yet (${plural(d.shadowHosts, 'shadow root')})`);
  if (!parts.length) return '';
  return `<div class="blind"><strong>Not checked:</strong> ${parts.join(' · ')}</div>`;
}

// Checks this extension version can't run (spec uses a newer check type).
const isUnsupported = (c) => c.status === 'na' && /^Unsupported/i.test(c.message || '');
function unsupportedCount(sel) {
  const fromChecks = (sel.checks || []).filter(isUnsupported).length;
  return Math.max(fromChecks, Array.isArray(sel.unsupported) ? sel.unsupported.length : 0);
}

// Which layout is being checked and why (component width vs window width).
function layoutNote(sel) {
  const l = sel.layout;
  if (!l) return '';
  const bp = esc(sel.breakpoint || '—');
  let why;
  if (l.basis === 'container' && l.width != null) {
    why = l.next
      ? `This component switches layout on <strong>its own width</strong>, not the window's. It is <strong>${l.width}px</strong> wide here; its ${esc(l.next)} layout starts at ${l.nextMin}px. Window: ${l.viewport}px.`
      : `Checking the <strong>${bp}</strong> layout (its largest): the component is ${l.width}px wide. Window: ${l.viewport}px.`;
  } else {
    why = `Layout follows the window width (${l.viewport}px)${l.next ? `; ${esc(l.next)} starts at <code>${esc(l.nextQuery)}</code>` : ''}.`;
  }
  const mismatch =
    l.basis === 'container' && l.smallest && l.desktopWindow
      ? `<div class="notice">The window is desktop-sized, but this component only gets ${l.width}px here, so the browser renders its <strong>${bp}</strong> layout, and the checks follow that. If this spot should show the desktop design, that's a page-layout issue to raise.</div>`
      : '';
  return `<div class="why">${why}</div>${mismatch}`;
}

function renderDetail(sel) {
  const spec = state.specs.find((s) => s.component === sel.component);
  const refKey = [...sel.variants.map((v) => `${sel.breakpoint}:${v}`), sel.breakpoint].find((k) => spec?.refs?.[k]);
  const refSrc = refKey && state.refs[spec.refs[refKey]];
  const filtered = sel.checks.filter((c) => state.filter === 'all' || c.status === 'fail' || c.status === 'warn');
  // Put checks that only follow from another failure (e.g. radius from a size difference) under it.
  const derivedOf = (c) => (c.cause?.kind === 'size' ? c.cause.ref : null);
  const visible = [];
  for (const c of filtered) {
    if (derivedOf(c) && filtered.some((p) => checkKey(p) === derivedOf(c))) continue;
    visible.push(c);
    visible.push(...filtered.filter((d) => derivedOf(d) === checkKey(c)).map((d) => ({ ...d, derived: true })));
  }
  const rootCount = sel.checks.filter((c) => (c.status === 'fail' || c.status === 'warn') && !derivedOf(c)).length;

  $('content').innerHTML = `
    <div class="head">
      <div class="row"><button id="back">← All</button><h2>${esc(sel.label)} #${sel.index}</h2></div>
      <div class="meta"><span class="chip">${esc(sel.breakpoint || '—')} layout</span>${sel.variants.map((v) => `<span class="chip">${esc(v)}</span>`).join('')}${sel.mapped ? `<span class="chip mapped" title="${esc(mappingsFor(sel).map((m) => m.selector).join('\n') || 'Found through a manual mapping')}">mapped</span><button class="link" id="unmap" title="Stop treating this element as ${esc(sel.component)} (kept as a tombstone in mappings.json)">Remove mapping</button>` : ''}</div>
      ${layoutNote(sel)}
      ${unsupportedCount(sel) ? `<div class="notice">${unsupportedCount(sel)} ${unsupportedCount(sel) === 1 ? 'check in this spec uses' : 'checks in this spec use'} a check type this version of the extension can't run — update the live-qa extension (reload it in chrome://extensions) to check ${unsupportedCount(sel) === 1 ? 'it' : 'them'}.</div>` : ''}
    </div>
    ${refSrc ? `<details class="ref"><summary>Figma reference (${esc(refKey)})</summary><img src="${refSrc}" alt="Figma reference for ${esc(sel.label)}"></details>` : ''}
    ${tabsHtml(sel, spec)}
    ${state.view === 'a11y' ? a11yHtml(sel, spec) : state.view === 'tokens' ? tokensHtml(sel) : `
    <div class="filters" style="padding-top:8px">
      <button data-f="all" class="${state.filter === 'all' ? 'active' : ''}">All checks (${sel.checks.length})</button>
      <button data-f="issues" class="${state.filter === 'issues' ? 'active' : ''}" title="${rootCount} root cause(s)">Issues only (${sel.counts.fail + sel.counts.warn}${rootCount < sel.counts.fail + sel.counts.warn ? ` · ${rootCount} root` : ''})</button>
      ${sel.counts.fail + sel.counts.warn ? `<button id="whyall" title="Find the CSS rule behind every failing check" ${state.debugging ? 'disabled' : ''}>Why? (all)</button>` : ''}
    </div>
    <ul class="checks">
      ${visible
        .map(
          (c) => `<li class="${c.status}${c.derived ? ' derived' : ''}${state.focusKey === checkKey(c) ? ' focused' : ''}" data-key="${esc(checkKey(c))}" title="Click to highlight on the page">
            <div class="line">
              ${isUnsupported(c) ? `<span class="badge update" title="${esc(c.message)}">needs update</span>` : `<span class="badge ${c.status}">${c.status}</span>`}
              <span class="prop">${esc(c.prop)}</span><span class="part">· ${esc(c.part)}</span>
              <span class="vals"><span class="act">${esc(c.actual)}</span>${c.expected ? ` / <span class="exp">${esc(c.expected)}</span>` : ''}</span>
            </div>
            ${c.token ? `<div class="tok">${esc(c.token)}${c.tokenValue ? ' = ' + esc(c.tokenValue) : ''}${c.confidence && c.confidence !== 'read' ? ' · ' + esc(c.confidence) : ''}</div>` : c.confidence && c.confidence !== 'read' ? `<div class="tok">${esc(c.confidence)}</div>` : ''}
            ${c.message ? `<div class="msg">${esc(c.message)}</div>` : ''}
            ${c.note ? `<div class="msg">Note: ${esc(c.note)}</div>` : ''}
            ${c.status === 'accepted' ? `<div class="msg accepted-note">Accepted${c.accepted.breakpoint === '*' ? ' (all layouts)' : ` (${esc(c.accepted.breakpoint)} layout)`}${c.accepted.reason ? ': ' + esc(c.accepted.reason) : ''} · <button class="link" data-unaccept="${esc(checkKey(c))}">Undo</button></div>` : ''}
            ${c.cause && (c.status === 'fail' || c.status === 'warn' || c.status === 'accepted') ? `<div class="msg cause">${c.derived ? '↳ Follows from above: ' : 'Likely cause: '}${esc(c.cause.text)}</div>` : ''}
            ${(c.status === 'fail' || c.status === 'warn') && state.sweep ? `<div class="tags">${sizeTagsFor(sel, c)}</div>` : ''}
            ${whyBox(sel, c)}
            ${(c.status === 'fail' || c.status === 'warn') && state.accepting !== checkKey(c) ? `<div class="msg row-actions"><button class="link" data-why="${esc(checkKey(c))}">Why?</button> · <button class="link" data-accept="${esc(checkKey(c))}">Accept as intentional…</button></div>` : ''}
            ${state.accepting === checkKey(c) ? `<div class="accept-form" data-form="${esc(checkKey(c))}">
              <input type="text" placeholder="Why is this OK? (e.g. deliberate: bounce animation needs room)" maxlength="200">
              <div class="row"><button data-scope="bp">Accept for ${esc(sel.breakpoint || 'this')} layout</button><button data-scope="all">All layouts</button><button class="link" data-cancel>Cancel</button></div>
            </div>` : ''}
          </li>`,
        )
        .join('')}
    </ul>
    ${statesHtml(sel, spec)}`}`;
  $('back').onclick = () => select(null);
  $('unmap')?.addEventListener('click', () => removeMapping(sel));
  $('content').querySelectorAll('[data-v]').forEach((b) => (b.onclick = () => ((state.view = b.dataset.v), render())));
  $('content').querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => ((state.filter = b.dataset.f), render())));
  $('content').querySelectorAll('.checks li[data-key]').forEach((li) => (li.onclick = (e) => !e.target.closest('button, input, .accept-form') && focusCheck(li.dataset.key)));
  $('content').querySelectorAll('.a11y-list li[data-akey]').forEach((li) => (li.onclick = () => focusA11yItem(sel, li.dataset.akey)));
  $('content').querySelectorAll('.tok-list li[data-tkey]').forEach((li) => (li.onclick = () => focusTokenItem(sel, li.dataset.tkey)));
  $('content').querySelectorAll('[data-why]').forEach((b) => (b.onclick = () => explainChecks(sel, [b.dataset.why])));
  $('whyall')?.addEventListener('click', () => explainChecks(sel, sel.checks.filter((c) => c.status === 'fail' || c.status === 'warn').map(checkKey)));
  $('runstates')?.addEventListener('click', () => runStates(sel));
  $('content').querySelectorAll('.state-list li[data-skey]').forEach((li) => (li.onclick = () => focusCheck(li.dataset.skey)));
  $('content').querySelectorAll('[data-accept]').forEach((b) => (b.onclick = () => ((state.accepting = b.dataset.accept), render(), $('content').querySelector('.accept-form input')?.focus())));
  $('content').querySelectorAll('[data-unaccept]').forEach((b) => (b.onclick = () => unaccept(sel, ...b.dataset.unaccept.split('|'))));
  $('content').querySelectorAll('.accept-form').forEach((f) => {
    const [part, prop] = f.dataset.form.split('|');
    f.querySelectorAll('[data-scope]').forEach((b) => (b.onclick = () => acceptCheck(sel, part, prop, b.dataset.scope, f.querySelector('input').value.trim())));
    f.querySelector('[data-cancel]').onclick = () => ((state.accepting = null), render());
  });
  $('runaxe')?.addEventListener('click', () => runAxeFor(sel));
  $('content').querySelectorAll('a[data-help]').forEach((a) => (a.onclick = (e) => (e.stopPropagation(), chrome.tabs.create({ url: a.dataset.help }))));
}

// ------------------------------------------------------------ manual mapping ("Map this element")

// msg: liveqa:pick-unmatched { selector, candidates, tag, classes, text, rect }
function openMapping(msg) {
  const candidates = [...new Set([msg.selector, ...(Array.isArray(msg.candidates) ? msg.candidates : [])].filter((c) => typeof c === 'string' && c.trim()))];
  state.picking = false;
  state.mapping = {
    el: { tag: msg.tag || '', classes: Array.isArray(msg.classes) ? msg.classes : String(msg.classes || '').split(/\s+/).filter(Boolean), text: msg.text || '', rect: msg.rect || null },
    selector: candidates[0] || '',
    candidates,
    component: '',
    siteOnly: false,
    test: null, // { count, sample } | { error } | { running }
  };
  setStatus('This element isn\'t a known component — map it to one of your specs.');
  render();
  runSelectorTest();
}

async function closeMapping() {
  state.mapping = null;
  await chrome.storage.session.remove(`unmatched:${state.tab.id}`).catch(() => {});
}

// Engines with testSelector() answer directly; older ones: count with querySelectorAll here.
async function testSelector(sel) {
  await ensureEngine(state.tab.id);
  const [{ result } = {}] = await execInFrame(state.tab.id, {
    func: (s) => {
      try {
        if (typeof window.__liveQA?.testSelector === 'function') return window.__liveQA.testSelector(s);
        const els = document.querySelectorAll(s);
        return { count: els.length, sample: els[0] ? els[0].outerHTML.slice(0, 120) : '' };
      } catch (e) {
        return { error: 'Not a valid CSS selector' };
      }
    },
    args: [sel],
  });
  return result || { error: 'Not a valid CSS selector' };
}

let testTimer = null;
let testSeq = 0;
function runSelectorTest(delay = 0) {
  clearTimeout(testTimer);
  testTimer = setTimeout(async () => {
    const m = state.mapping;
    if (!m) return;
    const sel = m.selector.trim();
    const seq = ++testSeq;
    if (!sel) m.test = { error: 'Enter a selector' };
    else {
      try {
        m.test = await testSelector(sel);
      } catch (e) {
        m.test = { error: explain(e) };
      }
    }
    if (seq !== testSeq || state.mapping !== m) return;
    updateMappingStatus();
  }, delay);
}

function mappingCountHtml(t) {
  if (!t) return 'Testing selector…';
  if (t.error) return `<span class="error">${esc(t.error)}</span>`;
  const n = Number(t.count) || 0;
  const sample = Array.isArray(t.sample) ? t.sample[0] : t.sample;
  return `<span class="${n ? '' : 'error'}">Matches <strong>${n}</strong> element${n === 1 ? '' : 's'} on this page</span>${n > 1 ? ' — every match will be checked as this component' : ''}${sample && typeof sample === 'string' ? `<div class="map-sample"><code>${esc(sample)}</code></div>` : ''}`;
}

// Update the count + Save button without re-rendering (keeps the caret in the selector field).
function updateMappingStatus() {
  const m = state.mapping;
  if (!m || !$('mapcount')) return;
  $('mapcount').innerHTML = mappingCountHtml(m.test);
  $('mapsave').disabled = !m.component || !m.selector.trim() || !(m.test?.count > 0);
  $('content').querySelectorAll('[data-cand]').forEach((b) => b.classList.toggle('active', b.dataset.cand === m.selector.trim()));
}

function renderMapping() {
  const m = state.mapping;
  const el = m.el;
  const tag = esc(`<${el.tag || 'element'}${el.classes.length ? ` class="${el.classes.join(' ')}"` : ''}>`);
  const size = el.rect && el.rect.width != null ? ` · ${Math.round(el.rect.width)}×${Math.round(el.rect.height)}px` : '';
  const host = new URL(state.tab.url).host;
  $('content').innerHTML = `
    <div class="map-panel">
      <div class="head"><div class="row"><button id="mapback">← All</button><h2>Map this element</h2></div>
        <div class="why">Not recognised as a spec'd component: <code>${tag}</code>${size}${el.text ? `<br>“${esc(el.text.slice(0, 80))}”` : ''}</div>
      </div>
      <div class="map-form">
        <label for="mapsel">Selector</label>
        <input type="text" id="mapsel" spellcheck="false" autocomplete="off" value="${esc(m.selector)}">
        ${m.candidates.length > 1 ? `<div class="map-cands">${m.candidates.map((c) => `<button class="cand" data-cand="${esc(c)}" title="Use this selector">${esc(c)}</button>`).join('')}</div>` : ''}
        <div class="sub" id="mapcount">${mappingCountHtml(m.test)}</div>
        <label for="mapcomp">Component</label>
        <select id="mapcomp">
          <option value="">Choose a component…</option>
          ${state.specs.map((s) => `<option value="${esc(s.component)}"${m.component === s.component ? ' selected' : ''}>${esc(s.component)}</option>`).join('')}
        </select>
        <label class="toggle"><input type="checkbox" id="mapsite"${m.siteOnly ? ' checked' : ''}> Only on <code>${esc(host)}</code></label>
        <div class="row"><button class="primary" id="mapsave" disabled>Save mapping</button><button id="mapcancel">Cancel</button></div>
        <p class="sub">Saved to <code>mappings.json</code> in the project folder (outside your repo). Remove it any time from the component's details.</p>
      </div>
    </div>`;
  const input = $('mapsel');
  input.oninput = () => {
    m.selector = input.value;
    m.test = null;
    updateMappingStatus();
    runSelectorTest(150);
  };
  input.onkeydown = (e) => e.key === 'Enter' && !$('mapsave').disabled && saveMapping();
  $('content').querySelectorAll('[data-cand]').forEach((b) => (b.onclick = () => {
    m.selector = input.value = b.dataset.cand;
    m.test = null;
    updateMappingStatus();
    runSelectorTest();
  }));
  $('mapcomp').onchange = (e) => ((m.component = e.target.value), updateMappingStatus());
  $('mapsite').onchange = (e) => (m.siteOnly = e.target.checked);
  $('mapsave').onclick = saveMapping;
  $('mapcancel').onclick = $('mapback').onclick = async () => {
    await closeMapping();
    setStatus(scanStatus());
    render();
  };
  updateMappingStatus();
}

async function saveMapping() {
  const m = state.mapping;
  if (!m?.component || !m.selector.trim()) return;
  const now = new Date().toISOString();
  const entry = { component: m.component, selector: m.selector.trim() };
  if (m.siteOnly) entry.site = new URL(state.tab.url).host;
  const prev = state.mappings.find((x) => mappingKey(x) === mappingKey(entry));
  Object.assign(entry, { created: prev?.created || now, updated: now });
  state.mappings = [...state.mappings.filter((x) => mappingKey(x) !== mappingKey(entry)), entry];
  const saved = await saveMappings();
  await closeMapping();
  await scan();
  const n = (state.report?.instances || []).filter((i) => i.component === entry.component && i.mapped).length;
  setStatus(`Mapped ${entry.selector} → ${entry.component}${saved ? ' — saved to mappings.json' : ' — saved in the extension (allow folder access to write mappings.json)'}${state.report ? ` · ${n} mapped instance${n === 1 ? '' : 's'} found` : ''}.`);
}

// Mappings that could have produced this instance: the one it names, else all for its component here.
function mappingsFor(sel) {
  const here = state.mappings.filter((m) => !m.removed && m.component === sel.component && activeMappingsFor(state.tab.url, [m]).length);
  const named = sel.mapping?.selector || (typeof sel.mapping === 'string' ? sel.mapping : null) || sel.selector;
  const exact = named && here.filter((m) => m.selector === named);
  return exact?.length ? exact : here;
}

async function removeMapping(sel) {
  const drop = new Set(mappingsFor(sel).map(mappingKey));
  if (!drop.size) return setStatus('No saved mapping found for this component.', true);
  const updated = new Date().toISOString();
  state.mappings = state.mappings.map((m) => (drop.has(mappingKey(m)) && !m.removed ? { ...m, removed: true, updated } : m));
  await saveMappings();
  state.selected = null;
  await call('highlight', null).catch(() => {});
  await scan();
  setStatus(`Mapping removed (${[...drop].map((k) => k.split('|')[1]).join(', ')}).`);
}

// ------------------------------------------------------------ states + "why"

const whyKey = (sel, key) => `${sel.id}|${key}`;

function whyBox(sel, c) {
  const w = state.why[whyKey(sel, checkKey(c))];
  if (!w) return '';
  if (w.running) return `<div class="why-box">Looking up the CSS rule…</div>`;
  if (w.error) return `<div class="why-box error">${esc(w.error)}</div>`;
  return `<div class="why-box"><strong>Why:</strong> ${esc(w.summary)}</div>`;
}

async function explainChecks(sel, keys) {
  if (state.debugging || !keys.length) return;
  if (emu) await stopEmulation({ rescan: false });
  state.debugging = true;
  keys.forEach((k) => (state.why[whyKey(sel, k)] = { running: true }));
  render();
  const targets = keys.map((k, i) => {
    const [part, prop] = k.split('|');
    return { key: `why${i}`, part, prop };
  });
  const port = actionPort();
  try {
    await ensureEngine(state.tab.id);
    await engine(state.tab.id, 'unmarkTargets');
    await engine(state.tab.id, 'markTargets', sel.id, targets);
    await withDebugger(state.tab.id, async (ctx) => {
      for (const t of targets) {
        const k = `${t.part}|${t.prop}`;
        try {
          const nodeId = await ctx.nodeFor(t.key);
          if (!nodeId) {
            state.why[whyKey(sel, k)] = { error: `"${t.part}" isn't rendered here.` };
            continue;
          }
          state.why[whyKey(sel, k)] = await explainProperty(ctx, nodeId, t.prop, (token) => engine(state.tab.id, 'tokenDefinedAt', t.key, token));
        } catch (e) {
          state.why[whyKey(sel, k)] = { error: explain(e) };
        }
      }
    });
  } catch (e) {
    keys.forEach((k) => (state.why[whyKey(sel, k)] = { error: `Couldn't inspect the page: ${explain(e)}` }));
  } finally {
    await engine(state.tab.id, 'unmarkTargets').catch(() => {});
    port.done();
    state.debugging = false;
  }
  render();
}

function statesHtml(sel, spec) {
  const has = (spec?.checks || []).some((c) => c.when?.state);
  const st = state.states[sel.id];
  const head = `<h3 class="sec">States <span class="sub">hover / focus, forced by the extension and checked against Figma</span></h3>`;
  if (!has) return `${head}<p class="empty">No state checks in this spec. <code>/qa ${esc(sel.component)}</code> adds them when Figma has hover/focus variants.</p>`;
  if (!st) return `${head}<p class="empty"><button id="runstates" ${state.debugging ? 'disabled' : ''}>Check states</button></p>`;
  if (st.running) return `${head}<p class="empty">Forcing states and measuring…</p>`;
  if (st.error) return `${head}<p class="empty error">${esc(st.error)} <button id="runstates">Try again</button></p>`;
  const rows = st.results.filter((c) => state.filter === 'all' || c.status === 'fail' || c.status === 'warn');
  return `${head}<ul class="checks state-list">${rows
    .map((c) => `<li class="${c.status}" data-skey="${esc(checkKey(c))}" title="Click to highlight the element">
      <div class="line"><span class="badge ${c.status}">${c.status}</span><span class="chip">:${esc(c.state)}</span><span class="prop">${esc(c.prop)}</span><span class="part">· ${esc(c.part)}</span>
      <span class="vals"><span class="act">${esc(c.actual)}</span>${c.expected ? ` / <span class="exp">${esc(c.expected)}</span>` : ''}</span></div>
      ${c.message ? `<div class="msg">${esc(c.message)}</div>` : ''}${c.note ? `<div class="msg">Note: ${esc(c.note)}</div>` : ''}</li>`)
    .join('') || `<li class="pass"><div class="msg">All state checks pass.</div></li>`}</ul>
    <p class="empty"><button id="runstates" ${state.debugging ? 'disabled' : ''}>Check again</button></p>`;
}

async function runStates(sel) {
  if (state.debugging) return;
  if (emu) await stopEmulation({ rescan: false });
  state.debugging = true;
  state.states[sel.id] = { running: true };
  render();
  const results = [];
  const port = actionPort();
  try {
    await ensureEngine(state.tab.id);
    const groups = await engine(state.tab.id, 'stateGroups', sel.id);
    await engine(state.tab.id, 'freezeMotion', true);
    await withDebugger(state.tab.id, async ({ send, nodeFor, sleep }) => {
      for (const g of groups) {
        await engine(state.tab.id, 'unmarkTargets');
        await engine(state.tab.id, 'markTargets', sel.id, [{ key: 'state', part: g.on }]);
        const nodeId = await nodeFor('state');
        if (!nodeId) continue; // part not rendered (e.g. no CTA on this quote)
        await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [g.state] });
        await sleep(120);
        const checks = (await engine(state.tab.id, 'runStateChecks', sel.id, g.state, g.on)) || [];
        results.push(...checks);
        await send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
      }
    });
    const order = { fail: 0, warn: 1, accepted: 2, pass: 3, na: 4 };
    results.sort((a, b) => order[a.status] - order[b.status]);
    state.states[sel.id] = { results, at: new Date() };
  } catch (e) {
    state.states[sel.id] = { error: `Couldn't force states: ${explain(e)}` };
  } finally {
    await engine(state.tab.id, 'unmarkTargets').catch(() => {});
    await engine(state.tab.id, 'freezeMotion', false).catch(() => {});
    port.done();
    state.debugging = false;
  }
  render();
}

// ------------------------------------------------------------ view an issue at another width
// Emulates the width (same as the sweep) and keeps it while the issue is highlighted. Restored by
// Back / Clear / Scan / opening another component, or by background.js if the popup closes.

let emu = null; // { width, height, port }

async function emulateWidth(w) {
  const target = { tabId: state.tab.id };
  if (state.storybook) {
    // Size the Storybook preview iframe, not the whole tab (see inject.js).
    if (!emu) emu = { width: null, height: null, port: actionPort('emu'), storybook: true };
    if (!(await sizeStorybookPreview(state.tab.id, w))) throw new Error('Storybook preview iframe not found');
    emu.width = w;
    await new Promise((r) => setTimeout(r, 600));
    return;
  }
  if (!emu) {
    const [{ result: dims }] = await chrome.scripting.executeScript({ target, func: () => ({ h: window.innerHeight }) });
    const port = actionPort('emu'); // lets background detach if the popup closes
    try {
      await chrome.debugger.attach(target, '1.3');
    } catch (e) {
      port.done();
      throw e;
    }
    emu = { width: null, height: dims.h, port };
  }
  await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', { width: w, height: emu.height, deviceScaleFactor: 0, mobile: w < 768 });
  emu.width = w;
  await new Promise((r) => setTimeout(r, 600));
}

async function stopEmulation({ rescan = true } = {}) {
  if (!emu) return;
  const target = { tabId: state.tab.id };
  if (emu.storybook) await restoreStorybookPreview(state.tab.id);
  else {
    await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
    await chrome.debugger.detach(target).catch(() => {});
  }
  emu.port.done();
  emu = null;
  state.sweepFocus = null;
  if (rescan) {
    await new Promise((r) => setTimeout(r, 400));
    await scan();
  }
}

// Does this sweep issue also occur in a (live) report?
function issueIn(report, e) {
  const inst = report?.instances.find((i) => i.id === e.id);
  if (!inst) return false;
  const [kind, x, y] = e.key.split('|').slice(1);
  if (kind === 'design') return inst.checks.some((c) => c.part === x && c.prop === y && (c.status === 'fail' || c.status === 'warn'));
  if (kind === 'token') return (inst.tokens?.issues || []).some((t) => t.active && t.token === x && t.prop === y);
  if (kind === 'a11y') return (inst.a11y?.issues || []).some((a) => a.status === 'fail' && `a11y|${a.rule}|${a.target}` === e.key.split('|').slice(1).join('|'));
  return false;
}

// Highlight a sweep issue on the page, at a width where it happens.
async function focusSweepIssue(key, width) {
  const e = sweepIssues().find((x) => x.key === key);
  if (!e || state.debugging) return;
  const realWidth = emu ? null : state.report?.viewport?.width;
  const currentWidth = emu ? emu.width : realWidth;
  // Where to show it: the requested width, else right here if it fails in the live results, else the first failing size.
  const failsHere = issueIn(state.report, e);
  const w = width || (failsHere ? currentWidth : e.sizes[0]);
  try {
    if (w === currentWidth && (failsHere || !width)) {
      /* already at a width where it happens */
    } else if (!emu && w === realWidth) {
      /* already at that width */
    } else {
      await emulateWidth(w);
      state.report = await call('scan', state.specs, scanOpts());
    }
    const inst = state.report.instances.find((i) => i.id === e.id);
    if (!inst) {
      setStatus(`${e.label} isn't on the page at ${w}px.`, true);
      return render();
    }
    let ok = false;
    let label = '';
    if (e.kind === 'design') {
      const c = inst.checks.find((x) => x.part === e.part && x.prop === e.prop);
      if (c) {
        ok = await call('focus', inst.id, c);
        label = `${c.actual} vs ${c.expected}`;
      }
    } else if (e.kind === 'token') {
      const [, token, prop] = e.key.split('|').slice(1);
      const t = inst.tokens?.issues.find((x) => x.token === token && x.prop === prop);
      if (t) ok = await call('focusA11y', inst.id, t.key, { rule: 'Missing token', text: `${t.token} (${t.prop})`, status: 'fail' });
    } else if (e.kind === 'a11y') {
      const a = inst.a11y?.issues.find((x) => `a11y|${x.rule}|${x.target}` === e.key.split('|').slice(1).join('|'));
      if (a) ok = await call('focusA11y', inst.id, a.key, { rule: a.rule === 'contrast' ? 'Contrast' : a.rule, text: a.ratio ? `${a.ratio}:1 (needs ${a.need}:1)` : a.message.slice(0, 60), status: 'fail' });
    }
    state.sweepFocus = `${key}|${w}`;
    const where = emu ? `${sizeName(w)} (${w}px) — the page is emulating this width; Back or Clear restores it` : `${sizeName(w)} (${w}px)`;
    setStatus(ok ? `Showing at ${where}.${label ? ' ' + label : ''}` : `Couldn't find that element at ${w}px (it may be hidden at this size).`, !ok);
  } catch (err) {
    setStatus(`Couldn't switch width: ${explain(err)}`, true);
  }
  render();
}

// ------------------------------------------------------------ tokens tab

function tokensHtml(sel) {
  const t = sel.tokens;
  if (!t) return `<p class="empty">Scan again to run the token audit.</p>`;
  if (t.error) return `<p class="empty error">${esc(t.error)}</p>`;
  const li = (i) => `<li class="${i.active ? 'fail' : 'warn'}${state.a11yKey === i.key ? ' focused' : ''}" data-tkey="${esc(i.key)}" title="Click to highlight on the page">
      <div class="line"><span class="badge ${i.active ? 'fail' : 'warn'}">${i.active ? 'missing' : 'latent'}</span><span class="prop">${esc(i.token)}</span><span class="part">· ${esc(i.prop)}</span></div>
      <div class="msg">${i.active ? `<code>${esc(i.prop)}</code> uses <code>var(${esc(i.token)})</code>, which isn't defined here, so it falls back to the inherited/default value.` : `Used under ${esc(i.conditions.join(' '))}, which doesn't apply right now — it will be missing when it does.`}</div>
      <div class="tok"><code>${esc(i.selector)}</code> · ${esc(i.source)}${i.conditions.length ? ' · ' + esc(i.conditions.join(' ')) : ''} · ${esc(i.target)}${i.count > 1 ? ` · ${i.count} elements` : ''}</div>
    </li>`;
  return `
    <div class="why" style="padding:8px 12px 0">CSS rules on this component that use <code>var(--token)</code> with no fallback, where the token isn't defined on the page. The property then silently falls back, e.g. 16px text instead of 20px.</div>
    ${t.issues.length ? `<ul class="checks tok-list">${t.issues.map(li).join('')}</ul>` : `<p class="empty">No missing tokens. ✓</p>`}`;
}

async function focusTokenItem(sel, key) {
  state.a11yKey = state.a11yKey === key ? null : key;
  const item = sel.tokens?.issues.find((i) => i.key === key);
  if (state.a11yKey && item) {
    if (!(await call('focusA11y', sel.id, key, { rule: 'Missing token', text: `${item.token} (${item.prop})`, status: 'fail' }))) setStatus('That element is gone — scan again.', true);
  } else {
    await call('highlight', sel.id);
  }
  render();
}

// ------------------------------------------------------------ responsive sweep
// Checks every component at several widths using Chrome's device emulation (the page shows a
// "live-qa started debugging this browser" bar for a few seconds), then restores the page.

const SWEEP_WIDTHS = [375, 768, 1024, 1440];

async function sweep() {
  if (!state.specs.length || state.sweeping || state.debugging) return;
  if (emu) await stopEmulation({ rescan: false });
  state.sweeping = true;
  state.debugging = true;
  render();
  const target = { tabId: state.tab.id };
  const results = {};
  let attached = false;
  const port = actionPort();
  try {
    await ensureEngine(state.tab.id);
    if (state.storybook) {
      // Storybook: size the preview iframe per width (no debugger needed).
      for (const w of SWEEP_WIDTHS) {
        setStatus(`Sweep: checking the Storybook preview at ${w}px…`);
        if (!(await sizeStorybookPreview(state.tab.id, w))) throw new Error('Storybook preview iframe not found');
        await new Promise((r) => setTimeout(r, 700));
        results[w] = await engine(state.tab.id, 'scan', state.specs, scanOpts());
      }
    } else {
      const [{ result: dims }] = await chrome.scripting.executeScript({ target, func: () => ({ h: window.innerHeight }) });
      await chrome.debugger.attach(target, '1.3');
      attached = true;
      for (const w of SWEEP_WIDTHS) {
        setStatus(`Sweep: checking at ${w}px…`);
        await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', { width: w, height: dims.h, deviceScaleFactor: 0, mobile: w < 768 });
        await new Promise((r) => setTimeout(r, 700));
        results[w] = await engine(state.tab.id, 'scan', state.specs, scanOpts());
      }
    }
  } catch (e) {
    setStatus(`Sweep failed: ${explain(e)}${/attach|debugger/i.test(e.message || '') ? ' (close other debugging tools on this tab and try again)' : ''}`, true);
  } finally {
    if (state.storybook) await restoreStorybookPreview(state.tab.id);
    if (attached) {
      await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
      await chrome.debugger.detach(target).catch(() => {});
    }
    port.done();
    state.sweeping = false;
    state.debugging = false;
  }
  await new Promise((r) => setTimeout(r, 500));
  if (Object.keys(results).length) {
    state.sweep = { widths: Object.keys(results).map(Number), results, at: new Date() };
    state.selected = null;
    state.sweepOpen = null;
    await scan(); // back to the real width
    setStatus(`Sweep done: ${state.sweep.widths.join(' / ')}px · ${state.sweep.at.toLocaleTimeString()}`);
  }
  render();
}

// Size tags for the sweep widths. "All sizes" = fails at every width where the component rendered.
const SIZE_TAGS = { 375: 'Mobile', 768: 'Tablet', 1024: 'Desktop', 1440: 'Wide' };
const sizeName = (w) => SIZE_TAGS[w] || `${w}px`;
const sizeSlug = (w) => (SIZE_TAGS[w] || `${w}px`).toLowerCase();

// One entry per distinct issue per component instance, with the widths where it happens.
function sweepIssues() {
  if (!state.sweep) return [];
  const { widths, results } = state.sweep;
  const map = new Map();
  const add = (inst, w, key, fields, perSize) => {
    const k = `${inst.id}|${key}`;
    if (!map.has(k)) map.set(k, { key: k, id: inst.id, component: inst.component, label: `${inst.label} #${inst.index}`, sizes: [], perSize: {}, ...fields });
    const e = map.get(k);
    e.sizes.push(w);
    e.perSize[w] = { ...perSize, layout: inst.breakpoint };
  };
  for (const w of widths) {
    for (const inst of results[w].instances) {
      for (const c of inst.checks) {
        if (c.status !== 'fail' && c.status !== 'warn') continue;
        add(inst, w, `design|${c.part}|${c.prop}`, { kind: 'design', title: `${c.prop} · ${c.part}`, part: c.part, prop: c.prop }, { status: c.status, actual: c.actual, expected: c.expected, message: c.message || '' });
      }
      for (const t of inst.tokens?.issues || []) {
        if (!t.active) continue;
        add(inst, w, `token|${t.token}|${t.prop}`, { kind: 'token', title: `${t.token} missing · ${t.prop}` }, { status: 'fail', actual: 'undefined', expected: '', message: `${t.selector} (${t.source})` });
      }
      for (const a of inst.a11y?.issues || []) {
        if (a.status !== 'fail') continue;
        add(inst, w, `a11y|${a.rule}|${a.target}`, { kind: 'a11y', title: `${a.rule === 'contrast' ? 'Contrast' : a.rule} · ${a.target.slice(0, 40)}` }, { status: 'fail', actual: a.ratio ? `${a.ratio}:1` : '', expected: a.need ? `${a.need}:1` : '', message: a.message });
      }
    }
  }
  const renderedAt = (id) => widths.filter((w) => results[w].instances.some((i) => i.id === id));
  return [...map.values()].map((e) => {
    const where = renderedAt(e.id);
    const every = e.sizes.length === where.length && where.length > 1;
    return { ...e, every, tags: every ? ['All sizes'] : e.sizes.map(sizeName) };
  });
}

// Size tags for one design check of the selected instance (shown in the Design tab after a sweep).
function sizeTagsFor(sel, c) {
  if (!state.sweep) return '';
  const e = sweepIssues().find((x) => x.key === `${sel.id}|design|${c.part}|${c.prop}`);
  if (!e) return state.sweep.widths.length ? `<span class="size-tag ok" title="Passed at every sweep width">passes at all sizes</span>` : '';
  return e.tags.map((t) => `<span class="size-tag ${e.every ? 'every' : ''}">${esc(t)}</span>`).join('');
}

function sweepIssuesHtml() {
  const all = sweepIssues();
  const { widths } = state.sweep;
  const count = (f) => all.filter(f).length;
  const f = state.sizeFilter;
  const shown = all.filter((e) => f === 'all' || (f === 'every' ? e.every : !e.every && e.sizes.some((w) => sizeSlug(w) === f)));
  const chip = (id, label, n) => `<button data-size="${id}" class="${f === id ? 'active' : ''}">${label} <span class="cnt">${n}</span></button>`;
  const byComp = new Map();
  shown.forEach((e) => (byComp.has(e.label) ? byComp.get(e.label).push(e) : byComp.set(e.label, [e])));
  const kindLabel = { design: 'design', token: 'token', a11y: 'a11y' };
  return `
    <div class="size-filters">
      ${chip('all', 'All', all.length)}
      ${chip('every', 'All sizes', count((e) => e.every))}
      ${widths.map((w) => chip(sizeSlug(w), `${sizeName(w)} only`, count((e) => !e.every && e.sizes.includes(w)))).join('')}
    </div>
    <div class="why" style="padding:0 12px 6px">"All sizes" = fix once, it's in the shared styles. A size tag = the problem is in that breakpoint's styles only. Click an issue for the values at each width.</div>
    ${shown.length ? [...byComp].map(([label, list]) => `
      <h3 class="sec">${esc(label)} <span class="sub">${list.length} issue${list.length > 1 ? 's' : ''}</span></h3>
      <ul class="checks size-list">${list.map((e) => `
        <li class="${e.perSize[e.sizes[0]].status}${state.sweepFocus?.startsWith(e.key + '|') ? ' focused' : ''}" data-ikey="${esc(e.key)}" title="Click to highlight on the page">
          <div class="line"><span class="badge ${e.perSize[e.sizes[0]].status}">${kindLabel[e.kind]}</span><span class="prop">${esc(e.title)}</span></div>
          <div class="tags">${e.tags.map((t) => `<span class="size-tag ${e.every ? 'every' : ''}">${esc(t)}</span>`).join('')}</div>
          ${state.sweepIssueOpen === e.key ? `<table class="per-size">${widths.map((w) => {
            const v = e.perSize[w];
            const here = state.sweepFocus === `${e.key}|${w}`;
            return `<tr class="${v ? 'bad' : ''}${here ? ' here' : ''}" ${v ? `data-iw="${w}" title="Show at ${w}px"` : ''}><td>${sizeName(w)} <span class="sub">${w}px</span></td>${v ? `<td><span class="act">${esc(v.actual)}</span>${v.expected ? ` / <span class="exp">${esc(v.expected)}</span>` : ''}</td><td class="sub">${esc(v.layout || '')} layout${here ? ' · shown' : ''}</td>` : `<td class="ok" colspan="2">✓ fine</td>`}</tr>`;
          }).join('')}</table>${e.perSize[e.sizes[0]].message ? `<div class="msg">${esc(e.perSize[e.sizes[0]].message)}</div>` : ''}` : ''}
        </li>`).join('')}</ul>`).join('') : `<p class="empty">No issues${f === 'all' ? '' : ' for this filter'}.</p>`}`;
}

function sweepHtml() {
  const { widths, results } = state.sweep;
  const ids = [...new Set(widths.flatMap((w) => results[w].instances.map((i) => i.id)))];
  const cell = (id, w) => {
    const i = results[w].instances.find((x) => x.id === id);
    if (!i) return `<td class="na">—</td>`;
    const issues = i.counts.fail + i.counts.warn;
    const open = state.sweepOpen === `${id}|${w}`;
    return `<td class="${i.status}${open ? ' open' : ''}" data-cell="${esc(id)}|${w}" title="${esc(i.breakpoint || '')} layout — click for details">
      <span class="dot ${i.status}"></span>${issues ? issues : '✓'}<div class="sub">${esc(i.breakpoint || '')}</div></td>`;
  };
  const open = state.sweepOpen && (() => {
    const [id, w] = state.sweepOpen.split('|');
    const i = results[w]?.instances.find((x) => x.id === id);
    if (!i) return '';
    const bad = i.checks.filter((c) => c.status === 'fail' || c.status === 'warn');
    return `<div class="sweep-detail"><strong>${esc(i.label)} #${i.index} at ${w}px</strong> <span class="sub">(${esc(i.breakpoint || '')} layout)</span>
      ${bad.length ? `<ul>${bad.map((c) => `<li><span class="badge ${c.status}">${c.status}</span> <b>${esc(c.prop)}</b> · ${esc(c.part)}: <span class="act">${esc(c.actual)}</span> / <span class="exp">${esc(c.expected)}</span></li>`).join('')}</ul>` : '<p class="sub">No design issues at this width.</p>'}
      ${i.tokens?.counts?.missing ? `<p class="sub">+ ${i.tokens.counts.missing} missing token(s)</p>` : ''}${i.a11y?.counts?.fail ? `<p class="sub">+ ${i.a11y.counts.fail} accessibility issue(s)</p>` : ''}</div>`;
  })();
  const modeTabs = `<div class="tabs"><button data-mode="issues" class="${state.sweepMode === 'issues' ? 'active' : ''}">Issues by size</button><button data-mode="grid" class="${state.sweepMode === 'grid' ? 'active' : ''}">Grid</button></div>`;
  const head = `<div class="head"><div class="row"><button id="sweepback">← Back</button><h2>Responsive sweep</h2></div>
      <div class="why">${widths.map((w) => `${sizeName(w)} ${w}px`).join(' · ')}. Accepted issues are excluded.</div></div>${modeTabs}`;
  if (state.sweepMode === 'issues') return head + sweepIssuesHtml();
  return `
    ${head}
    <div class="why" style="padding:6px 12px 0">Design issues per component at each width. Click a cell for details.</div>
    <table class="sweep"><thead><tr><th>Component</th>${widths.map((w) => `<th>${w}px</th>`).join('')}</tr></thead>
      <tbody>${ids.map((id) => {
        const any = widths.map((w) => results[w].instances.find((x) => x.id === id)).find(Boolean);
        return `<tr><td class="comp">${esc(any.label)} #${any.index}</td>${widths.map((w) => cell(id, w)).join('')}</tr>`;
      }).join('')}</tbody></table>
    ${open || ''}`;
}

// ------------------------------------------------------------ accessibility tab

function tabsHtml(sel, spec) {
  const designIssues = sel.counts.fail + sel.counts.warn;
  const vFails = variations(spec).filter((v) => v.status !== 'pass').length;
  const a11yIssues = (sel.a11y?.counts?.fail || 0) + (sel.a11y?.counts?.warn || 0) + (state.axe[sel.id]?.counts?.fail || 0) + vFails;
  const n = (x) => (x ? ` <span class="n">${x}</span>` : '');
  return `<div class="tabs">
    <button data-v="design" class="${state.view === 'design' ? 'active' : ''}">Design${n(designIssues)}</button>
    <button data-v="a11y" class="${state.view === 'a11y' ? 'active' : ''}">Accessibility${n(a11yIssues)}</button>
    <button data-v="tokens" class="${state.view === 'tokens' ? 'active' : ''}">Tokens${n(sel.tokens?.counts?.missing || 0)}</button>
  </div>`;
}

const lumOf = (h) => {
  const c = h.replace('#', '').match(/../g).map((x) => parseInt(x, 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratioOf = (a, b) => {
  const [hi, lo] = [lumOf(a), lumOf(b)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
};
function variations(spec) {
  return (spec?.a11y?.variations || [])
    .map((v) => {
      const large = v.size >= 24 || (v.size >= 18.66 && v.weight >= 700);
      const need = large ? 3 : 4.5;
      const ratio = ratioOf(v.fg, v.bg);
      return { ...v, ratio, need, status: ratio >= need ? 'pass' : 'fail' };
    })
    .sort((a, b) => (a.status === b.status ? a.ratio - b.ratio : a.status === 'fail' ? -1 : 1));
}

const RULE_NAMES = { contrast: 'Contrast', 'target-size': 'Target size', 'image-alt': 'Image alt', name: 'Accessible name', heading: 'Heading' };

function issueLi(it) {
  const st = it.status === 'manual' ? 'warn' : it.status;
  return `<li class="${st}${state.a11yKey === it.key ? ' focused' : ''}" data-akey="${esc(it.key)}" title="Click to highlight on the page">
    <div class="line"><span class="badge ${st}">${it.status === 'manual' ? 'check' : it.status}</span>
      <span class="prop">${esc(RULE_NAMES[it.rule] || it.rule)}</span>${it.impact ? `<span class="part">· ${esc(it.impact)}</span>` : ''}
      ${it.ratio ? `<span class="vals"><span class="swatch" style="color:${esc(it.fg)};background:${esc(it.bg)}">Aa</span> <span class="act">${it.ratio}:1</span> / <span class="exp">${it.need}:1</span></span>` : ''}</div>
    <div class="msg">${esc(it.message)}</div>
    ${it.target ? `<div class="tok">${esc(it.target)}</div>` : ''}
    ${it.detail ? `<div class="tok">${esc(it.detail.slice(0, 220))}</div>` : ''}
    ${it.help ? `<div class="tok"><a href="#" data-help="${esc(it.help)}">How to fix</a></div>` : ''}
  </li>`;
}

function a11yHtml(sel, spec) {
  const live = sel.a11y?.issues || [];
  const onlyIssues = state.filter === 'issues';
  const liveShown = live.filter((i) => !onlyIssues || i.status !== 'pass');
  const ax = state.axe[sel.id];
  const vars = variations(spec);
  const varsShown = vars.filter((v) => !onlyIssues || v.status !== 'pass');
  return `
    <div class="filters" style="padding-top:8px">
      <button data-f="all" class="${!onlyIssues ? 'active' : ''}">Everything</button>
      <button data-f="issues" class="${onlyIssues ? 'active' : ''}">Issues only</button>
    </div>
    <h3 class="sec">On this page <span class="sub">contrast against the real background, target size, alt text, names, headings</span></h3>
    ${sel.a11y?.error ? `<p class="empty error">${esc(sel.a11y.error)}</p>` : liveShown.length ? `<ul class="checks a11y-list">${liveShown.map(issueLi).join('')}</ul>` : `<p class="empty">${live.length ? 'No issues found.' : 'Nothing to check in this component.'}</p>`}
    <h3 class="sec">axe-core <span class="sub">standard WCAG A/AA rules, scoped to this component</span></h3>
    ${!ax ? `<p class="empty"><button id="runaxe">Run axe-core checks</button></p>`
      : ax.running ? `<p class="empty">Running axe-core…</p>`
      : ax.error ? `<p class="empty error">${esc(ax.error)} <button id="runaxe">Try again</button></p>`
      : `${ax.issues.length ? `<ul class="checks a11y-list">${ax.issues.map(issueLi).join('')}</ul>` : `<p class="empty">No axe-core violations. <span class="sub">(axe ${esc(ax.version)})</span></p>`}<p class="empty"><button id="runaxe">Run again</button></p>`}
    <h3 class="sec">Possible variations <span class="sub">colour combinations this component can produce, from Figma and the code's options</span></h3>
    ${vars.length ? `<ul class="checks">${varsShown
      .map((v) => `<li class="${v.status}"><div class="line"><span class="badge ${v.status}">${v.status}</span><span class="prop">${esc(v.label)}</span>
        <span class="vals"><span class="swatch" style="color:${esc(v.fg)};background:${esc(v.bg)}">Aa</span> <span class="act">${v.ratio}:1</span> / <span class="exp">${v.need}:1</span></span></div>
        <div class="tok">${esc(v.fg)} on ${esc(v.bg)} · ${v.size}px/${v.weight}${v.source ? ' · ' + esc(v.source) : ''}${v.context ? ' · ' + esc(v.context) : ''}</div></li>`)
      .join('')}</ul>${spec.a11y.notes?.length ? `<div class="why" style="padding:0 12px 8px">${spec.a11y.notes.map(esc).join('<br>')}</div>` : ''}`
      : `<p class="empty">No variations in this spec yet. Re-run <code>/qa ${esc(sel.component)}</code> to add them.</p>`}
    <h3 class="sec">Check by hand <span class="sub">can't be automated</span></h3>
    <ul class="manual">
      <li>Keyboard: Tab through the component — every link/button reachable, visible focus, logical order.</li>
      <li>Screen reader: wording makes sense out of context (e.g. "Learn more" → more of what?).</li>
      <li>Text over images/video: readable on every frame and image an editor might use.</li>
      <li>Zoom to 200% and 320px width: nothing overlaps or gets cut off.</li>
    </ul>`;
}

async function focusA11yItem(sel, key) {
  state.a11yKey = state.a11yKey === key ? null : key;
  const item = [...(sel.a11y?.issues || []), ...(state.axe[sel.id]?.issues || [])].find((i) => i.key === key);
  if (state.a11yKey && item) {
    const label = { rule: RULE_NAMES[item.rule] || item.rule, text: item.ratio ? `${item.ratio}:1 (needs ${item.need}:1)` : item.message.slice(0, 70), status: item.status };
    if (!(await call('focusA11y', sel.id, key, label))) setStatus('That element is gone — scan again (or re-run axe).', true);
  } else {
    await call('highlight', sel.id);
  }
  render();
}

async function runAxeFor(sel) {
  state.axe[sel.id] = { running: true };
  render();
  try {
    await ensureEngine(state.tab.id);
    const [{ result: has }] = await execInFrame(state.tab.id, { func: () => !!window.axe });
    if (!has) await execInFrame(state.tab.id, { files: ['vendor/axe.min.js'] });
    state.axe[sel.id] = await engine(state.tab.id, 'runAxe', sel.id);
  } catch (e) {
    state.axe[sel.id] = { error: explain(e) };
  }
  render();
}

// ------------------------------------------------------------ start

$('scan').onclick = async () => {
  if (emu) await stopEmulation({ rescan: false });
  scan();
};
$('pick').onclick = pick;
$('auto').onchange = (e) => setAuto(e.target.checked);
$('clear').onclick = clearOverlay;
$('export').onclick = exportReport;
$('sweep').onclick = async () => {
  await sweep();
  if (state.sweep) {
    state.view = 'sweep';
    render();
  }
};
$('popout').onclick = popOut;
$('projsel').onclick = (e) => e.stopPropagation();

// Movable window bound to this tab; stays open while you click and scroll the page.
async function popOut() {
  const url = chrome.runtime.getURL(`popup/popup.html?tab=${state.tab.id}&window=1`);
  const width = 420;
  const height = Math.max(360, Math.min(680, screen.availHeight - 120));
  let win;
  try {
    // Top-right of the browser window the tab is in.
    const b = await chrome.windows.get(state.tab.windowId);
    const left = Math.max(screen.availLeft, Math.min(b.left + b.width - width - 24, screen.availLeft + screen.availWidth - width));
    const top = Math.max(screen.availTop, Math.min(b.top + 90, screen.availTop + screen.availHeight - height));
    win = await chrome.windows.create({ url, type: 'popup', width, height, left, top });
  } catch {
    win = await chrome.windows.create({ url, type: 'popup', width, height }); // let Chrome place it
  }
  await chrome.storage.session.set({ [`popout:${state.tab.id}`]: win.id });
  window.close();
}

if (DETACHED) {
  document.title = 'live-qa';
  // Page reloaded/navigated → start over; tab closed → close the window.
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (tabId === state.tab?.id && info.status === 'complete') location.reload();
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId === state.tab?.id) window.close();
  });
  // Closing this window clears the overlay: handled in background.js (windows.onRemoved).
}

// The page re-scanned by itself (viewport change / Auto) or a component was picked while open.
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (sender.tab?.id !== state.tab?.id) return;
  if (msg.type === 'liveqa:rescanned' || msg.type === 'liveqa:picked') {
    syncFromEngine().then(() => setStatus(scanStatus()));
  }
  if (msg.type === 'liveqa:pick-unmatched' && state.project) openMapping(msg);
});

async function main() {
  // ?tab=<id>: the pop-out window (and tests) point the UI at a specific tab.
  const forced = Number(params.get('tab'));
  const [tab] = forced ? [await chrome.tabs.get(forced)] : await chrome.tabs.query({ active: true, currentWindow: true });
  state.tab = tab;

  // Toolbar click while a pop-out window exists for this tab → bring that window forward instead.
  if (!DETACHED) {
    const key = `popout:${tab.id}`;
    const winId = (await chrome.storage.session.get(key))[key];
    if (winId) {
      try {
        await chrome.windows.update(winId, { focused: true });
        return window.close();
      } catch {
        await chrome.storage.session.remove(key);
      }
    }
  }
  $('popout').hidden = DETACHED;
  if (!/^https?:/.test(tab?.url || '')) return showMessage(`<p>live-qa can't run on this page. Open a page on one of your project's sites.</p>`);
  const host = new URL(tab.url).host;
  // Storybook manager tab → the engine runs in the story's preview iframe (see inject.js).
  state.storybook = await storybookFrame(tab.id).catch(() => null);

  state.root = await getSavedRoot();
  state.granted = !!state.root && (await permission(state.root)) === 'granted';

  let data = null;
  if (state.granted) data = await readFolder(tab.url);
  else {
    data = await readCache(tab.url);
    if (!state.root) {
      if (!data) {
        showMessage(`<p>Connect your <code>~/.live-qa</code> folder first (one time).</p><button id="setup" class="primary">Set up live-qa</button>`);
        return ($('setup').onclick = () => openSetup());
      }
      $('banner').innerHTML = `Using cached specs${esc(cachedFrom(data.project))}. <button class="link" id="allow">Set up live-qa</button> to connect the folder.`;
      $('allow').onclick = () => openSetup();
    } else if (data) allowAccessBanner(data.project);
    else {
      showMessage(`<p>Chrome needs you to re-allow access to <code>${esc(state.root.name)}</code> (after a browser restart).</p>
        <p>This opens a tab where you click <strong>Allow</strong> once; after that live-qa keeps a copy of your specs.</p>
        <button id="grant" class="primary">Allow access</button>`);
      return ($('grant').onclick = () => openSetup(true));
    }
  }

  if (!data) {
    const { projects = [] } = await chrome.storage.local.get('projects');
    return showMessage(`<p><code>${esc(host)}</code> isn't mapped to a live-qa project.</p>
      <p>Add it to <code>sites</code> in the project's <code>project.json</code>, or run <code>/live-qa:init</code> in Claude.</p>
      ${projects.map((p) => `<p class="sub"><code>${esc(p.name)}</code>: ${esc((p.sites || []).map(sitePatternText).join(', '))}</p>`).join('')}`);
  }
  Object.assign(state, { project: data.project, specs: data.specs, refs: data.refs });
  renderProjectChoice();
  state.accepted = await loadAccepted(state.project.name).catch(() => []);
  state.mappings = await loadMappings(state.project.name).catch(() => []);
  if (data.errors?.length) setStatus(data.errors.join(' · '), true);
  if (!state.specs.length) {
    return showMessage(`<p>No specs for <code>${esc(state.project.name)}</code> yet.</p><p>Run <code>/live-qa:spec &lt;component&gt;</code> in Claude.</p>`);
  }

  // Restore the previous view if this page already has results; otherwise scan now.
  try {
    const snap = await syncFromEngine(false);
    if (snap.report && snap.report.url === tab.url) {
      if (snap.picking) setStatus('Pick mode is on: click a component on the page. Esc cancels.');
      else setStatus(scanStatus());
      render();
    } else {
      await scan();
    }
    // An element clicked in Pick mode that isn't a known component (recorded by background.js while
    // the toolbar popup was closed) → offer to map it.
    const key = `unmatched:${tab.id}`;
    const pending = (await chrome.storage.session.get(key))[key];
    if (pending && pending.url === tab.url && Date.now() - pending.at < 10 * 60 * 1000 && !snap.picking) openMapping(pending.msg);
  } catch (e) {
    showMessage(`<p class="error">${esc(explain(e))}</p>`);
  }
}

main().catch((e) => showMessage(`<p class="error">${esc(e.message)}</p>`));
