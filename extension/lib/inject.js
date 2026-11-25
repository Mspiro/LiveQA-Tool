// Put the engine into a tab and call it. The engine lives in the page and keeps the results,
// the selection and the overlay, so the popup can close and reopen without losing anything.
//
// Storybook: the manager UI (localhost:6006/?path=/story/…) renders each story inside a
// same-origin preview iframe (iframe.html). When the tab is a Storybook manager, the engine runs
// in that preview frame instead of the top page, so scans, overlays, Pick and axe all see the
// component. Opening iframe.html directly works as a normal page.

const frames = new Map(); // tabId -> { target, storybook: { frameId, url } | null }

// Runs in every frame: is this a Storybook manager (holds the preview iframe) or a preview?
function probeFrame() {
  const manager = !!document.getElementById('storybook-preview-iframe');
  const preview =
    /\/iframe\.html$/.test(location.pathname) &&
    !!(window.__STORYBOOK_PREVIEW__ || window.__STORYBOOK_STORY_STORE__ || document.getElementById('storybook-root') || document.getElementById('storybook-docs'));
  return { manager, preview, url: location.href };
}

async function resolveFrame(tabId) {
  let target = { tabId };
  let storybook = null;
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: probeFrame });
    const top = results.find((r) => r.frameId === 0)?.result;
    const preview = results.find((r) => r.frameId !== 0 && r.result?.preview);
    if (top?.manager && preview) {
      target = { tabId, frameIds: [preview.frameId] };
      storybook = { frameId: preview.frameId, url: preview.result.url };
    }
  } catch {
    // Restricted frames or pages: fall back to the top document.
  }
  const entry = { target, storybook };
  frames.set(tabId, entry);
  return entry;
}

// Where the engine runs in this tab: { tabId } or { tabId, frameIds: [previewFrameId] }.
export async function frameTarget(tabId) {
  return (frames.get(tabId) || (await resolveFrame(tabId))).target;
}

// { frameId, url } when the tab is a Storybook manager with a preview iframe, else null.
export async function storybookFrame(tabId) {
  return (frames.get(tabId) || (await resolveFrame(tabId))).storybook;
}

export function forgetFrame(tabId) {
  frames.delete(tabId);
}

// Run in the engine's frame; if that frame is gone (page reload, Storybook restarted), resolve the
// frame again and retry once.
async function run(tabId, opts) {
  try {
    return await chrome.scripting.executeScript({ ...opts, target: await frameTarget(tabId) });
  } catch (e) {
    if (!frames.get(tabId)?.storybook) throw e;
    forgetFrame(tabId);
    return chrome.scripting.executeScript({ ...opts, target: await frameTarget(tabId) });
  }
}

export function execInFrame(tabId, opts) {
  return run(tabId, opts);
}

// A new buildId is written on every install/reload of the extension (background.js onInstalled).
// An engine left in the page by an older build is torn down and replaced.
export async function ensureEngine(tabId) {
  const { buildId = 'dev' } = await chrome.storage.local.get('buildId');
  const [{ result: current }] = await run(tabId, {
    func: (build) => {
      if (window.__liveQA?.build === build) return true;
      try {
        window.__liveQA?.clear();
      } catch {}
      delete window.__liveQA;
      return false;
    },
    args: [buildId],
  });
  if (current) return;
  await run(tabId, { files: ['content/engine.js'] });
  await run(tabId, {
    func: (build) => {
      window.__liveQA.build = build;
    },
    args: [buildId],
  });
}

export async function engine(tabId, method, ...args) {
  const [{ result }] = await run(tabId, {
    func: (m, a) => window.__liveQA[m](...a),
    args: [method, args],
  });
  return result;
}

// ------------------------------------------------------------ Storybook preview width
// Tab-wide width emulation would resize the whole Storybook UI (sidebar + panels), not the story.
// Instead the preview iframe itself is sized, like Storybook's viewport addon; media queries inside
// the story then see exactly `w`. The original inline styles are kept on the elements and restored.

function sizePreview(w) {
  const f = document.getElementById('storybook-preview-iframe');
  if (!f) return false;
  const wrap = f.parentElement;
  for (const el of [f, wrap]) {
    if (el && !el.hasAttribute('data-live-qa-style')) el.setAttribute('data-live-qa-style', el.getAttribute('style') ?? '__live-qa-none__');
  }
  for (const p of ['width', 'min-width', 'max-width']) f.style.setProperty(p, `${w}px`, 'important');
  f.style.setProperty('flex', 'none', 'important');
  if (wrap) wrap.style.setProperty('overflow', 'auto', 'important');
  return true;
}

// Also inlined in background.js (cleanup when the popup closes mid-action) — keep in sync.
export function restorePreviewFunc() {
  for (const el of document.querySelectorAll('[data-live-qa-style]')) {
    const s = el.getAttribute('data-live-qa-style');
    if (s === '__live-qa-none__') el.removeAttribute('style');
    else el.setAttribute('style', s);
    el.removeAttribute('data-live-qa-style');
  }
}

export async function sizeStorybookPreview(tabId, w) {
  const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId }, func: sizePreview, args: [w] });
  return !!result;
}

export async function restoreStorybookPreview(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, func: restorePreviewFunc }).catch(() => {});
}
