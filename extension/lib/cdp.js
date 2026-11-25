// Chrome DevTools Protocol helpers for the popup: force :hover/:focus states and explain which
// CSS rule set a property. Chrome shows a "started debugging this browser" bar while attached.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function withDebugger(tabId, fn) {
  const target = { tabId };
  const sheets = new Map(); // styleSheetId -> header (sourceURL, origin…)
  const onEvent = (src, method, params) => {
    if (src.tabId === tabId && method === 'CSS.styleSheetAdded') sheets.set(params.header.styleSheetId, params.header);
  };
  chrome.debugger.onEvent.addListener(onEvent);
  await chrome.debugger.attach(target, '1.3');
  const send = (method, params = {}) => chrome.debugger.sendCommand(target, method, params);
  try {
    await send('DOM.enable');
    await send('CSS.enable');
    await sleep(80); // let styleSheetAdded events arrive
    let { root } = await send('DOM.getDocument', { depth: 0 });
    let frameDocs = null; // nodeIds of same-origin iframe documents (Storybook preview), loaded on demand
    const find = async (nodeId, selector) => (await send('DOM.querySelector', { nodeId, selector }).catch(() => ({}))).nodeId || null;
    const nodeFor = async (key) => {
      const selector = `[data-live-qa-target~="${key}"]`;
      const hit = await find(root.nodeId, selector);
      if (hit) return hit;
      if (!frameDocs) {
        // A pierced document also returns the content documents of same-process iframes. It
        // replaces the earlier root, so the top document is searched again from the new tree.
        ({ root } = await send('DOM.getDocument', { depth: -1, pierce: true }));
        frameDocs = [];
        (function walk(n) {
          if (n.contentDocument) {
            frameDocs.push(n.contentDocument.nodeId);
            walk(n.contentDocument);
          }
          for (const c of n.children || []) walk(c);
          for (const s of n.shadowRoots || []) walk(s);
        })(root);
      }
      for (const nodeId of [root.nodeId, ...frameDocs]) {
        const id = await find(nodeId, selector);
        if (id) return id;
      }
      return null;
    };
    return await fn({ send, nodeFor, sheets, sleep });
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    await send('CSS.disable').catch(() => {});
    await send('DOM.disable').catch(() => {});
    await chrome.debugger.detach(target).catch(() => {});
  }
}

// ------------------------------------------------------------ "why": winning declaration

const SHORTHANDS = {
  'padding-top': ['padding', 'padding-block', 'padding-block-start'],
  'padding-bottom': ['padding', 'padding-block', 'padding-block-end'],
  'padding-left': ['padding', 'padding-inline', 'padding-inline-start'],
  'padding-right': ['padding', 'padding-inline', 'padding-inline-end'],
  'margin-top': ['margin', 'margin-block', 'margin-block-start'],
  'margin-bottom': ['margin', 'margin-block', 'margin-block-end'],
  'margin-left': ['margin', 'margin-inline', 'margin-inline-start'],
  'margin-right': ['margin', 'margin-inline', 'margin-inline-end'],
  'row-gap': ['gap', 'grid-row-gap', 'grid-gap'],
  'column-gap': ['gap', 'grid-column-gap', 'grid-gap'],
  'border-top-left-radius': ['border-radius', 'border-start-start-radius'],
  'border-top-right-radius': ['border-radius', 'border-start-end-radius'],
  'border-bottom-left-radius': ['border-radius', 'border-end-start-radius'],
  'border-bottom-right-radius': ['border-radius', 'border-end-end-radius'],
  'border-top-color': ['border-color', 'border-top', 'border', 'border-block-start-color', 'border-block-color'],
  'border-top-width': ['border-width', 'border-top', 'border', 'border-block-start-width', 'border-block-width'],
  'font-size': ['font'],
  'font-family': ['font'],
  'font-weight': ['font'],
  'font-style': ['font'],
  'line-height': ['font'],
  'font-variant-caps': ['font-variant', 'font'],
  'background-color': ['background'],
  'flex-direction': ['flex-flow'],
  'overflow-x': ['overflow'],
  'overflow-y': ['overflow'],
};
const INHERITED = new Set(['color', 'font-size', 'font-family', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-align', 'font-variant-caps', 'text-transform', 'visibility', 'white-space', 'word-spacing', 'cursor']);

const base = (url) => (url ? url.split('/').pop().split('?')[0] || url : '');

// Last applicable declaration of `names` in a style (!important first).
function declIn(style, names) {
  if (!style) return null;
  let win = null;
  let winImportant = null;
  for (const p of style.cssProperties || []) {
    // Longhands expanded from a shorthand that uses var() come back with an empty value — skip them
    // so the shorthand (e.g. gap: var(--x)) is reported instead.
    if (!names.includes(p.name) || p.disabled || p.parsedOk === false || p.value === undefined || p.value.trim() === '') continue;
    if (p.important) winImportant = p;
    else win = p;
  }
  return winImportant ? { decl: winImportant, important: true } : win ? { decl: win, important: false } : null;
}

// Winner among an element's matched rules + inline style (CDP lists rules in cascade order).
function winnerAmong(entry, names, sheets) {
  const cands = [];
  for (const m of entry.matchedCSSRules || []) {
    const hit = declIn(m.rule.style, names);
    if (hit) cands.push({ ...hit, rule: m.rule, where: m.rule.origin === 'user-agent' ? 'browser default' : base(sheets.get(m.rule.styleSheetId)?.sourceURL) || 'stylesheet' });
  }
  const inline = declIn(entry.inlineStyle, names);
  if (inline) cands.push({ ...inline, rule: null, where: 'style="" attribute' });
  if (!cands.length) return null;
  const important = cands.filter((c) => c.important);
  return (important.length ? important : cands).at(-1);
}

const describeWin = (w) => ({
  selector: w.rule ? w.rule.selectorList?.text || '(rule)' : 'inline style',
  where: w.where,
  line: w.rule?.style?.range ? w.rule.style.range.startLine + 1 : null,
  value: w.decl.value,
  property: w.decl.name,
  important: w.important,
});

/**
 * Explain which declaration sets `prop` on node `nodeId`.
 * tokenDefined(token) → Promise<boolean|null> tells whether a custom property resolves on the element.
 * Returns { steps: [...], summary }.
 */
export async function explainProperty({ send, sheets }, nodeId, prop, tokenDefined) {
  const res = await send('CSS.getMatchedStylesForNode', { nodeId });
  const names = [prop, ...(SHORTHANDS[prop] || [])];
  const steps = [];
  const unresolved = async (value) => {
    const re = /var\(\s*(--[A-Za-z0-9_-]+)\s*\)/g; // no fallback
    for (let m; (m = re.exec(value)); ) if ((await tokenDefined(m[1])) === false) return m[1];
    return null;
  };
  // 1. The element's own rules.
  const own = winnerAmong(res, names, sheets);
  if (own) {
    const d = describeWin(own);
    const missing = await unresolved(d.value);
    if (!missing) {
      steps.push({ kind: 'set', ...d });
      return { steps, summary: `Set by ${d.selector} in ${d.where}${d.line ? `:${d.line}` : ''} → ${d.property}: ${d.value}${d.important ? ' !important' : ''}` };
    }
    steps.push({ kind: 'invalid', ...d, token: missing });
    if (!INHERITED.has(prop)) {
      return { steps, summary: `${d.selector} (${d.where}) sets ${d.property}: ${d.value}, but ${missing} isn't defined, so the declaration is ignored and ${prop} falls back to its initial value.` };
    }
  }
  // 2. Inherited properties: nearest ancestor that sets it.
  if (INHERITED.has(prop)) {
    for (const [i, entry] of (res.inherited || []).entries()) {
      const w = winnerAmong(entry, names, sheets);
      if (!w) continue;
      const d = describeWin(w);
      const lead = steps.length ? `${steps[0].selector} (${steps[0].where}) sets ${steps[0].property}: ${steps[0].value}, but ${steps[0].token} isn't defined, so it's ignored. ` : '';
      steps.push({ kind: 'inherited', ...d, depth: i + 1 });
      return { steps, summary: `${lead}${prop} is inherited from an ancestor ${i === 0 ? '(parent)' : `(${i + 1} levels up)`}: ${d.selector} in ${d.where}${d.line ? `:${d.line}` : ''} → ${d.property}: ${d.value}` };
    }
  }
  const lead = steps.length ? `${steps[0].selector} (${steps[0].where}) uses ${steps[0].token}, which isn't defined. ` : '';
  if (/^(width|height|min-|max-)/.test(prop)) {
    return { steps, summary: `${lead}No stylesheet sets ${prop} — the size comes from the content (padding, text, children). To match the design, set it explicitly or adjust padding/line-height.` };
  }
  return { steps, summary: `${lead}No stylesheet sets ${prop} here — it uses the browser's initial value.` };
}
