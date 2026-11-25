// live-qa background worker: marks each install/reload with a buildId so that stale engines left
// in open pages get replaced the next time the popup talks to them.

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ buildId: `${Date.now()}` });
});

// Pop-out window closed → remove the highlights from the tab it was checking.
chrome.windows.onRemoved.addListener(async (windowId) => {
  const all = await chrome.storage.session.get(null);
  for (const [key, id] of Object.entries(all)) {
    if (!key.startsWith('popout:') || id !== windowId) continue;
    await chrome.storage.session.remove(key);
    chrome.scripting
      .executeScript({
        target: { tabId: Number(key.slice(7)), allFrames: true }, // Storybook: engine is in the preview iframe
        func: () => {
          try {
            window.__liveQA?.clear();
          } catch {}
        },
      })
      .catch(() => {}); // tab gone or restricted page
  }
});

// Every DevTools-protocol action in the popup (view at width, sweep, check states, "Why?") holds a
// port named emu:<tabId> or debug:<tabId> while it runs. If the popup/window closes mid-action
// (clicking the page closes the toolbar popup), the port disconnects without a "done" message:
// detach the debugger (ends width emulation / forced states) and undo in-page changes (frozen
// motion, target markers) so the page isn't left modified.
const livePorts = new Map(); // tabId -> number of open action ports

chrome.runtime.onConnect.addListener((port) => {
  const m = port.name.match(/^(?:emu|debug):(\d+)$/);
  if (!m) return;
  const tabId = Number(m[1]);
  let done = false;
  livePorts.set(tabId, (livePorts.get(tabId) || 0) + 1);
  port.onMessage.addListener((msg) => {
    if (msg?.done) done = true; // the popup finished and cleaned up itself
  });
  port.onDisconnect.addListener(() => {
    const left = (livePorts.get(tabId) || 1) - 1;
    if (left > 0) livePorts.set(tabId, left);
    else livePorts.delete(tabId);
    // A finished action restores the page itself; don't race a newer action's debugger session.
    if (done || left > 0) return;
    chrome.debugger.detach({ tabId }).catch(() => {});
    chrome.scripting
      .executeScript({
        target: { tabId, allFrames: true }, // Storybook: engine is in the preview iframe
        func: () => {
          try {
            window.__liveQA?.freezeMotion?.(false);
            window.__liveQA?.unmarkTargets?.();
          } catch {}
          // Storybook width actions size the preview iframe (lib/inject.js restorePreviewFunc — keep in sync).
          for (const el of document.querySelectorAll('[data-live-qa-style]')) {
            const s = el.getAttribute('data-live-qa-style');
            if (s === '__live-qa-none__') el.removeAttribute('style');
            else el.setAttribute('style', s);
            el.removeAttribute('data-live-qa-style');
          }
        },
      })
      .catch(() => {}); // tab gone or restricted page
  });
});

// Pick mode: the user clicked an element that isn't a known component. The toolbar popup is usually
// closed by then (clicking the page closes it), so remember the element per tab; the popup offers
// "Map this element" when reopened. (The pop-out window also gets the message live.)
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'liveqa:pick-unmatched' || !sender.tab?.id) return;
  chrome.storage.session.set({ [`unmatched:${sender.tab.id}`]: { msg, url: sender.tab.url, at: Date.now() } }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(`unmatched:${tabId}`).catch(() => {});
});
