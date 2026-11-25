// live-qa check engine — injected into the inspected page (isolated world).
// Exposes window.__liveQA with scan / highlight / focus / pick / watch / clear / on(event listener).
// Reads the DOM and computed styles only; never changes the page except for its own overlay.

(() => {
  if (window.__liveQA) return;

  const OVERLAY_ID = 'live-qa-overlay-host';
  const ENGINE_VERSION = '0.9.0';
  // letterSpacing is in em (relative to the element's font size): 0.01em ≈ 0.16px at 16px.
  const DEFAULT_TOL = { px: 1, color: 2.5, letterSpacing: 0.01, angle: 2, stop: 2 };

  const state = {
    instances: new Map(), // id -> { el, spec }
    results: [],
    selectedId: null,
    picking: false,
    watching: false,
    observer: null,
    raf: null,
  };

  // ---------------------------------------------------------------- units

  function rootFontSize() {
    return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  }

  function lengthToPx(len) {
    const m = String(len).trim().match(/^(-?\d*\.?\d+)(px|rem)?$/);
    if (!m) return null;
    const n = parseFloat(m[1]);
    return m[2] === 'rem' ? n * rootFontSize() : n;
  }

  const round = (n) => Math.round(n * 100) / 100;

  // ---------------------------------------------------------------- tokens

  const VOID = new Set(['IMG', 'INPUT', 'BR', 'HR', 'VIDEO', 'IFRAME', 'svg', 'SVG', 'use', 'PICTURE', 'SOURCE', 'TEXTAREA', 'SELECT']);

  // Resolve a custom property in the element's own context (respects locally overridden tokens).
  function resolveToken(el, token, kind) {
    const raw = getComputedStyle(el).getPropertyValue(token).trim();
    if (!raw) return null;
    const host = VOID.has(el.tagName) || VOID.has(el.nodeName) ? el.parentElement : el;
    if (!host) return null;
    const probe = document.createElement('span');
    probe.setAttribute('data-live-qa-probe', '');
    probe.style.cssText = 'display:none !important';
    if (kind === 'color') probe.style.color = `var(${token})`;
    else probe.style.width = `var(${token})`;
    host.appendChild(probe);
    const cs = getComputedStyle(probe);
    const value = kind === 'color' ? cs.color : parseFloat(cs.width);
    probe.remove();
    if (kind !== 'color' && Number.isNaN(value)) return null;
    return { raw, value };
  }

  // ---------------------------------------------------------------- colours

  const canvas = new OffscreenCanvas(1, 1);
  const ctx2d = canvas.getContext('2d', { willReadFrequently: true });

  // Normalise any CSS colour string (rgb, hex, oklch, color-mix result…) to [r,g,b,a].
  function toRGBA(str) {
    if (!str || str === 'transparent') return [0, 0, 0, 0];
    ctx2d.clearRect(0, 0, 1, 1);
    ctx2d.fillStyle = '#010203';
    ctx2d.fillStyle = str;
    if (ctx2d.fillStyle === '#010203' && !/^#010203$/i.test(str)) return null; // unparseable
    ctx2d.fillRect(0, 0, 1, 1);
    const d = ctx2d.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], round(d[3] / 255)];
  }

  function rgbToLab([r, g, b]) {
    const lin = (c) => {
      c /= 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const [R, G, B] = [lin(r), lin(g), lin(b)];
    const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    const y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    const z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const [fx, fy, fz] = [f(x), f(y), f(z)];
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  function deltaE(a, b) {
    const [l1, a1, b1] = rgbToLab(a);
    const [l2, a2, b2] = rgbToLab(b);
    return Math.sqrt((l1 - l2) ** 2 + (a1 - a2) ** 2 + (b1 - b2) ** 2);
  }

  const hex = (rgba) =>
    rgba
      ? '#' + rgba.slice(0, 3).map((c) => c.toString(16).padStart(2, '0')).join('') + (rgba[3] < 1 ? ` / ${rgba[3]}` : '')
      : '?';

  // ---------------------------------------------------------------- fonts

  function fontStatus(family) {
    const fam = family.toLowerCase();
    const faces = [...document.fonts].filter((f) => f.family.replace(/["']/g, '').toLowerCase() === fam);
    if (!faces.length) return 'not-declared';
    return faces.some((f) => f.status === 'loaded') ? 'loaded' : 'not-loaded';
  }

  // ---------------------------------------------------------------- shadow DOM (opt-in)
  // With opts.deep === true, detection, parts, text and the token audit also look inside open
  // shadow roots. Off by default (walking every element is slow on big pages).

  let deepOn = false;
  let shadowCache = null; // open shadow roots on the page (not our overlay), found once per scan
  function shadowRoots() {
    if (shadowCache) return shadowCache;
    const out = [];
    const visit = (scope) => {
      for (const el of scope.querySelectorAll('*')) {
        if (!el.shadowRoot || el.id === OVERLAY_ID) continue;
        out.push(el.shadowRoot);
        visit(el.shadowRoot);
      }
    };
    visit(document);
    shadowCache = out;
    return out;
  }
  // Is `node` inside `scope`, crossing shadow boundaries (node → … → shadow root → host → …)?
  function composedContains(scope, node) {
    for (let n = node; n; n = n.parentNode || n.host) if (n === scope) return true;
    return false;
  }
  const within = (scope, node) => (deepOn ? composedContains(scope, node) : scope.contains(node));
  // querySelectorAll, plus every open shadow root under `scope` when deep mode is on.
  function queryAll(scope, sel) {
    if (!deepOn) return scope.querySelectorAll(sel);
    const list = [...scope.querySelectorAll(sel)];
    for (const sr of shadowRoots()) if (composedContains(scope, sr.host)) list.push(...sr.querySelectorAll(sel));
    return list;
  }
  const hasInside = (el, sel) => (deepOn ? queryAll(el, sel).length > 0 : !!el.querySelector(sel));

  // ---------------------------------------------------------------- detection

  const validSel = (sel) => {
    if (typeof sel !== 'string' || !sel.trim()) return false;
    try {
      document.createDocumentFragment().querySelector(sel);
      return true;
    } catch (e) {
      return false;
    }
  };
  // spec -> selector list that marks "an element of this component" (fingerprint root/anyOf +
  // project mappings); findPart uses it to skip parts that belong to a nested copy.
  const ownerSel = new WeakMap();
  const ownerOf = (spec) => ownerSel.get(spec) || spec.fingerprint?.root;

  // Candidates: fingerprint `root` and/or `anyOf` selectors (e.g. `[class*="Card_root__"]` for
  // hashed CSS Modules, `[data-component="card"]`), filtered by `requires` and `style`; plus
  // elements matching a project mapping for this component (opts.mappings, marked mapped: true —
  // requires/style don't apply to those).
  function findInstances(specs, opts = {}) {
    const found = [];
    for (const spec of specs) {
      const fp = spec.fingerprint || {};
      const fpSels = [fp.root, ...[].concat(fp.anyOf || [])].filter(validSel);
      const mapSels = [].concat(opts.mappings || []).filter((m) => m && m.component === spec.component).map((m) => m.selector).filter(validSel);
      const all = [...fpSels, ...mapSels];
      if (!all.length) continue;
      ownerSel.set(spec, all.join(', '));
      const fpList = fpSels.join(', ');
      const mapList = mapSels.join(', ');
      let nodes;
      try {
        nodes = queryAll(document, all.join(', '));
      } catch (e) {
        continue;
      }
      let index = 0;
      nodes.forEach((el) => {
        if (el.closest(`#${OVERLAY_ID}`)) return;
        const byFp =
          !!fpList &&
          el.matches(fpList) &&
          (fp.requires || []).every((sel) => hasInside(el, sel)) &&
          [].concat(fp.style || []).every((st) => {
            try {
              return styleMatches(el, spec, st);
            } catch (e) {
              return false;
            }
          });
        if (!byFp && !(mapList && el.matches(mapList))) return;
        index += 1;
        // Remember which mapping matched, so the UI can remove just that one.
        const via = byFp ? null : mapSels.find((sel) => el.matches(sel));
        found.push(byFp ? { el, spec, index } : { el, spec, index, mapped: true, mapping: { selector: via } });
      });
    }
    return found;
  }

  // First element matching the part selector that belongs to this root (not to a nested copy).
  function findPart(root, spec, partName) {
    const part = spec.parts[partName];
    if (!part) return null;
    if (part.selector === ':scope') return root;
    let list;
    try {
      list = queryAll(root, part.selector);
    } catch (e) {
      return null;
    }
    const own = ownerOf(spec);
    for (const el of list) {
      let owner = null;
      try {
        owner = el.closest(own);
      } catch (e) {
        /* no usable owner selector */
      }
      if (owner === root || !root.contains(owner)) return el;
    }
    return null;
  }

  // Ask the browser itself whether a container query matches: a hidden probe inside the target
  // picks up a custom property only when `@container (min-width: …)` applies to it. This gives the
  // browser's exact answer (named containers, rem rules, zoom) instead of re-computing widths.
  let cqSheet = null;
  const cqRules = new Map();
  // Frameworks (Lit…) may replace document.adoptedStyleSheets wholesale; put our sheet back if so.
  function ensureAdopted(sheet) {
    if (sheet && !document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }
  function containerQueryMatches(target, min, max) {
    if (!max && lengthToPx(min) <= 0) return true;
    try {
      if (!cqSheet) cqSheet = new CSSStyleSheet();
      ensureAdopted(cqSheet);
      ensureAdopted(freezeSheet);
      const ruleKey = `${min}|${max || ''}`;
      let key = cqRules.get(ruleKey);
      if (!key) {
        key = `c${cqRules.size + 1}`;
        const conds = [];
        if (lengthToPx(min) > 0) conds.push(`(min-width: ${min})`);
        if (max) conds.push(`(max-width: ${max})`);
        cqSheet.insertRule(`@container ${conds.join(' and ')} { [data-live-qa-cq="${key}"] { --live-qa-cq: 1; } }`);
        cqRules.set(ruleKey, key);
      }
      const probe = document.createElement('span');
      probe.setAttribute('data-live-qa-probe', '');
      probe.setAttribute('data-live-qa-cq', key);
      probe.style.cssText = 'display:none !important';
      target.appendChild(probe);
      const hit = getComputedStyle(probe).getPropertyValue('--live-qa-cq').trim() === '1';
      probe.remove();
      return hit;
    } catch (e) {
      // Fallback: measure the content box ourselves.
      const cs = getComputedStyle(target);
      const width = target.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      return width >= (lengthToPx(min) ?? 0) - 0.01 && (!max || width <= lengthToPx(max) + 0.01);
    }
  }

  function containerTarget(root, spec, bp) {
    if (bp.container === 'root') return root;
    return spec.parts[bp.container] ? findPart(root, spec, bp.container) : root.querySelector(bp.container);
  }

  // Breakpoints ordered by their [min, max] width range (min first, then max). Never trust object
  // key order: Chrome re-orders keys alphabetically when specs pass through storage / scripting args.
  function breakpointRange(bp) {
    if (!bp.media) return [lengthToPx(bp.min) ?? 0, bp.max ? lengthToPx(bp.max) ?? Infinity : Infinity];
    const read = (kind) => {
      const m = bp.media.match(new RegExp(`${kind}-width:\\s*([\\d.]+)(px|rem|em)?`));
      return m ? parseFloat(m[1]) * (m[2] === 'rem' || m[2] === 'em' ? 16 : 1) : null; // media-query rem = 16px
    };
    return [read('min') ?? 0, read('max') ?? Infinity];
  }
  const orderedBreakpoints = (spec) =>
    Object.entries(spec.breakpoints).sort(([, a], [, b]) => {
      const [ra, rb] = [breakpointRange(a), breakpointRange(b)];
      return ra[0] - rb[0] || (ra[1] === rb[1] ? 0 : ra[1] < rb[1] ? -1 : 1);
    });

  // The most specific matching breakpoint: greatest min, ties broken by the smallest max
  // (full ties: the later one in order wins, as before).
  function activeBreakpoint(root, spec) {
    let active = null;
    let best = null;
    for (const [name, bp] of orderedBreakpoints(spec)) {
      let match = false;
      if (bp.media) {
        match = window.matchMedia(bp.media).matches;
      } else {
        const target = containerTarget(root, spec, bp);
        if (target) match = containerQueryMatches(target, bp.min, bp.max);
      }
      if (!match) continue;
      const r = breakpointRange(bp);
      if (!best || r[0] > best[0] || (r[0] === best[0] && r[1] <= best[1])) {
        active = name;
        best = r;
      }
    }
    return active;
  }

  // Where "desktop" starts: opts.desktopMin (px number or '64rem' / '1024px'), else the project's
  // lg breakpoint, else 64rem. Media-query rems use the initial font size (16px), not the page's.
  function desktopMinPx(opts) {
    const d = opts?.desktopMin;
    if (typeof d === 'number' && d > 0) return d;
    const m = typeof d === 'string' && d.trim().match(/^(\d*\.?\d+)(px|rem|em)?$/);
    if (m) return parseFloat(m[1]) * (m[2] === 'rem' || m[2] === 'em' ? 16 : 1);
    return parseFloat(opts?.breakpoints?.lg || '64rem') * (/rem$/.test(opts?.breakpoints?.lg || 'rem') ? 16 : 1);
  }

  // Why this layout: the size that decides it, and where the next layout starts.
  function layoutInfo(root, spec, bpName, opts) {
    const entries = orderedBreakpoints(spec);
    const i = entries.findIndex(([n]) => n === bpName);
    const cur = entries[i]?.[1];
    const next = entries[i + 1];
    const desktopMin = desktopMinPx(opts);
    const info = {
      basis: cur?.media ? 'viewport' : 'container',
      viewport: window.innerWidth,
      desktopWindow: window.innerWidth >= desktopMin,
      smallest: i === 0 && entries.length > 1,
      next: next ? next[0] : null,
    };
    if (cur && !cur.media) {
      const target = containerTarget(root, spec, next ? next[1] : cur);
      if (target) {
        const cs = getComputedStyle(target);
        info.width = Math.round(target.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
      }
      if (next) info.nextMin = Math.round(lengthToPx(next[1].min));
    } else if (next) {
      info.nextQuery = next[1].media;
    }
    return info;
  }

  // Text properties are measured on the element that actually renders the text, not the wrapper:
  // rich-text parts often contain editor markup (<p>, <h6>…) with its own font rules.
  const TEXT_PROPS = new Set([
    'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
    'color', 'font-variant-caps', 'text-transform', 'text-align', 'text-decoration-line',
  ]);

  function measureTarget(el, prop) {
    if (!TEXT_PROPS.has(prop)) return el;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
    });
    const text = walker.nextNode();
    if (!text) return el;
    // Climb from inline wrappers (<strong>, <a>, <span>) to the block that owns the text.
    let t = text.parentElement;
    while (t && t !== el && getComputedStyle(t).display.startsWith('inline')) t = t.parentElement;
    return t && el.contains(t) ? t : el;
  }

  const describe = (el) => `<${el.tagName.toLowerCase()}${el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : ''}>`;

  // A variant is active when its selector matches (`match`) and/or its computed style matches
  // (`style`) — style-based detection survives renamed utility classes.
  function styleMatches(root, spec, st) {
    const el = st.part ? findPart(root, spec, st.part) : root;
    if (!el) return false;
    const v = getComputedStyle(el).getPropertyValue(st.prop).trim();
    if ('value' in st) return v === String(st.value);
    if ('in' in st) return st.in.map(String).includes(v);
    if ('color' in st) {
      const a = toRGBA(v);
      const b = toRGBA(st.color);
      return !!(a && b && deltaE(a, b) <= 2.5 && Math.abs(a[3] - b[3]) <= 0.05);
    }
    return false;
  }
  function activeVariants(root, spec) {
    return Object.entries(spec.variants || {})
      .filter(([, v]) => {
        try {
          const one = (alt) => {
            if (alt.match && !root.matches(alt.match)) return false;
            if (alt.style && ![].concat(alt.style).every((st) => styleMatches(root, spec, st))) return false;
            return !!(alt.match || alt.style);
          };
          if (v.anyOf) return v.anyOf.some(one); // alternatives: any one may match
          return one(v);
        } catch (e) {
          return false;
        }
      })
      .map(([name]) => name);
  }

  // A condition this engine doesn't understand must never be ignored (the check would apply everywhere).
  const WHEN_KEYS = new Set(['breakpoint', 'variant', 'not_variant', 'state', 'on']);
  const unknownWhen = (check) => Object.keys(check.when || {}).filter((k) => !WHEN_KEYS.has(k));

  function applies(check, bp, variants, stateCtx) {
    const w = check.when || {};
    if (unknownWhen(check).length) return false;
    if (w.state || stateCtx) {
      if (!w.state || !stateCtx) return false;
      if (w.state !== stateCtx.state || (w.on || check.part) !== stateCtx.on) return false;
    }
    if (w.breakpoint && ![].concat(w.breakpoint).includes(bp)) return false;
    if (w.variant && ![].concat(w.variant).every((v) => variants.includes(v))) return false;
    if (w.not_variant && [].concat(w.not_variant).some((v) => variants.includes(v))) return false;
    return true;
  }

  // ---------------------------------------------------------------- comparison

  function numericActual(el, prop, cs) {
    const raw = cs.getPropertyValue(prop).trim();
    let n = parseFloat(raw);
    if (!Number.isNaN(n)) return { n, raw };
    const rect = el.getBoundingClientRect();
    if (prop === 'width') return { n: rect.width, raw: `${round(rect.width)}px (box)` };
    if (prop === 'height') return { n: rect.height, raw: `${round(rect.height)}px (box)` };
    if (prop === 'letter-spacing' && raw === 'normal') return { n: 0, raw };
    if (prop === 'line-height' && raw === 'normal') {
      n = parseFloat(cs.fontSize) * 1.2;
      return { n, raw: `normal (~${round(n)}px)` };
    }
    if (/gap$/.test(prop) && raw === 'normal') return { n: 0, raw };
    return { n: NaN, raw };
  }

  // ---------------------------------------------------------------- shadows + gradients
  // Computed values look like "rgba(255, 190, 0, 0.15) 0px 4px 16px 0px, …" and
  // "linear-gradient(137deg, rgba(0, 0, 0, 0.06) 14%, rgba(0, 0, 0, 0.03) 92%)".

  const splitTop = (str) => {
    const out = [];
    let depth = 0;
    let cur = '';
    for (const ch of str) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        out.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const COLOR_RE = /(rgba?\([^)]*\)|hsla?\([^)]*\)|oklab\([^)]*\)|oklch\([^)]*\)|lab\([^)]*\)|lch\([^)]*\)|color\([^)]*\)|#[0-9a-fA-F]{3,8}|transparent|currentcolor|black|white)/i;

  function parseShadows(raw) {
    if (!raw || raw === 'none') return [];
    return splitTop(raw).map((layer) => {
      const color = (layer.match(COLOR_RE) || [])[0] || 'rgb(0, 0, 0)';
      const nums = layer.replace(color, '').match(/-?\d*\.?\d+px|-?\d*\.?\d+(?=\s|$)/g) || [];
      const [x = 0, y = 0, blur = 0, spread = 0] = nums.map(parseFloat);
      return { x, y, blur, spread, color, inset: /\binset\b/.test(layer) };
    });
  }
  const shadowText = (s) => `${s.inset ? 'inset ' : ''}${round(s.x)} ${round(s.y)} ${round(s.blur)} ${round(s.spread || 0)} ${hex(toRGBA(s.color))}`;

  function compareShadows(exp, act, tol) {
    if (exp.length !== act.length) return `${act.length} shadow layer(s), design has ${exp.length}`;
    const left = [...act];
    for (const x of exp) {
      const xc = toRGBA(x.color);
      const score = (a) => {
        const ac = toRGBA(a.color);
        return Math.abs(a.x - x.x) + Math.abs(a.y - x.y) + Math.abs(a.blur - x.blur) + Math.abs((a.spread || 0) - (x.spread || 0)) + (xc && ac ? deltaE(xc, ac) / 10 + Math.abs(xc[3] - ac[3]) * 10 : 5);
      };
      left.sort((a, b) => score(a) - score(b));
      const a = left.shift();
      const ac = toRGBA(a.color);
      const geo = ['x', 'y', 'blur', 'spread'].find((k) => Math.abs((a[k] || 0) - (x[k] || 0)) > tol.px);
      if (geo) return `${geo} is ${round(a[geo] || 0)}px, design ${round(x[geo] || 0)}px (layer ${shadowText(x)})`;
      if (!!a.inset !== !!x.inset) return 'inset differs';
      if (xc && ac && (deltaE(xc, ac) > tol.color || Math.abs(xc[3] - ac[3]) > 0.05)) return `colour ${hex(ac)}, design ${hex(xc)}`;
    }
    return null;
  }

  function parseGradient(raw) {
    if (!raw || raw === 'none') return null;
    const layer = splitTop(raw).find((l) => /gradient\(/.test(l));
    if (!layer) return null;
    const type = layer.match(/^(repeating-)?(linear|radial|conic)-gradient/)?.[2] || 'linear';
    const inner = layer.slice(layer.indexOf('(') + 1, layer.lastIndexOf(')'));
    const args = splitTop(inner);
    // Colour interpolation ("in oklab", "to bottom in oklch longer hue" — Tailwind v4) is not a stop.
    if (args.length) {
      const first = args[0].replace(/\s*\bin\s+[a-z-]+(\s+(shorter|longer|increasing|decreasing)\s+hue)?\s*$/i, '').trim();
      if (first) args[0] = first;
      else args.shift();
    }
    let angle = 180;
    if (/^-?\d*\.?\d+(deg|turn|rad)$/.test(args[0])) {
      const v = parseFloat(args[0]);
      angle = args[0].endsWith('turn') ? v * 360 : args[0].endsWith('rad') ? (v * 180) / Math.PI : v;
      args.shift();
    } else if (/^to /.test(args[0])) {
      angle = { 'to top': 0, 'to right': 90, 'to bottom': 180, 'to left': 270 }[args.shift()] ?? 180;
    } else if (type !== 'linear' && !COLOR_RE.test(args[0])) args.shift();
    const stops = args.map((a, i) => {
      const color = (a.match(COLOR_RE) || [])[0];
      const pos = a.replace(color || '', '').match(/-?\d*\.?\d+%/);
      return { color, pos: pos ? parseFloat(pos[0]) : (i / Math.max(1, args.length - 1)) * 100 };
    });
    return { type, angle, stops };
  }
  const gradientText = (g) => `${g.type || 'linear'}(${g.angle ?? 180}°, ${g.stops.map((s) => `${hex(toRGBA(s.color))} ${round(s.pos)}%`).join(', ')})`;

  function compareGradient(exp, act, tol) {
    if ((exp.type || 'linear') !== act.type) return `${act.type} gradient, design is ${exp.type || 'linear'}`;
    const da = Math.abs(((act.angle - (exp.angle ?? 180)) % 360 + 540) % 360 - 180);
    if (da > tol.angle) return `angle ${round(act.angle)}°, design ${exp.angle}°`;
    if (exp.stops.length !== act.stops.length) return `${act.stops.length} colour stops, design has ${exp.stops.length}`;
    for (const [i, x] of exp.stops.entries()) {
      const a = act.stops[i];
      if (Math.abs(a.pos - x.pos) > tol.stop) return `stop ${i + 1} at ${round(a.pos)}%, design ${x.pos}%`;
      const xc = toRGBA(x.color);
      const ac = toRGBA(a.color);
      if (xc && ac && (deltaE(xc, ac) > tol.color || Math.abs(xc[3] - ac[3]) > 0.05)) return `stop ${i + 1} colour ${hex(ac)}, design ${hex(xc)}`;
    }
    return null;
  }

  function runCheck(check, el, spec, opts) {
    const tol = { ...DEFAULT_TOL, ...(spec.tolerance || {}) };
    let e = check.expect || {};
    // tokensMode 'none': the project has no CSS-variable tokens — compare against px/colour only.
    if (opts?.tokensMode === 'none' && e.token) {
      e = { ...e };
      delete e.token;
    }
    const cs = getComputedStyle(el);
    const out = {
      part: check.part,
      prop: check.prop,
      confidence: check.confidence || 'read',
      note: check.note || null,
      token: e.token || null,
      tokenValue: null,
      expected: '',
      actual: '',
      status: 'pass',
      message: null,
    };

    if ('px' in e || 'em' in e) {
      let expectedPx = 'em' in e ? e.em * parseFloat(cs.fontSize) : e.px;
      // A 1px tolerance is far too loose for letter-spacing (0.04em ≈ 0.6px would pass).
      const pxTol = check.prop === 'letter-spacing' ? Math.max(0.1, tol.letterSpacing * parseFloat(cs.fontSize)) : tol.px;
      out.expected = 'em' in e ? `${e.em}em (${round(expectedPx)}px)` : `${round(expectedPx)}px`;
      if (e.token) {
        const t = resolveToken(el, e.token, 'length');
        out.tokenValue = t ? `${round(t.value)}px` : 'undefined';
        if (t && e.prefer === 'token') {
          expectedPx = t.value;
          out.expected = `${round(expectedPx)}px`;
        } else if (t && Math.abs(t.value - expectedPx) > pxTol) {
          out.message = `Token ${e.token} is ${round(t.value)}px but the design says ${round(expectedPx)}px`;
        } else if (!t) {
          out.message = `Token ${e.token} is not defined on this page`;
        }
      }
      const a = numericActual(el, check.prop, cs);
      // A corner is never drawn larger than half the box, so compare the radius actually rendered
      // (e.g. rounded-full 9999px and 24px look identical on a 48px-tall pill).
      if (/radius$/.test(check.prop) && !Number.isNaN(a.n)) {
        const r = el.getBoundingClientRect();
        const cap = Math.min(r.width, r.height) / 2;
        if (a.n > cap || expectedPx > cap) {
          const rawActual = a.n;
          a.n = Math.min(a.n, cap);
          expectedPx = Math.min(expectedPx, cap);
          if (rawActual !== a.n) out.message = `Drawn radius ${round(a.n)}px (CSS ${round(rawActual)}px, capped at half the ${round(Math.min(r.width, r.height))}px box)`;
        }
      }
      out.actual = a.raw;
      if (Number.isNaN(a.n)) {
        out.status = 'fail';
        out.message = `Could not read a length from "${a.raw}"`;
      } else {
        out.actual = `${round(a.n)}px`;
        const diff = a.n - expectedPx;
        if (Math.abs(diff) > pxTol) {
          out.status = 'fail';
          const off = `${diff > 0 ? '+' : ''}${round(diff)}px off`;
          out.message = out.message ? `${off} — ${out.message}` : off;
        }
      }
    } else if ('color' in e) {
      let expected = toRGBA(e.color);
      if (e.token) {
        const t = resolveToken(el, e.token, 'color');
        const tv = t && toRGBA(t.value);
        out.tokenValue = tv ? hex(tv) : 'undefined';
        if (tv && e.prefer === 'token') expected = tv;
        else if (!t) out.message = `Token ${e.token} is not defined on this page`;
      }
      out.expected = hex(expected);
      const actual = toRGBA(cs.getPropertyValue(check.prop));
      out.actual = hex(actual);
      if (!actual) {
        out.status = 'fail';
        out.message = 'Could not parse the rendered colour';
      } else {
        const d = deltaE(expected, actual);
        const alphaDiff = Math.abs(expected[3] - actual[3]);
        if (d > tol.color || alphaDiff > 0.05) {
          out.status = 'fail';
          const diff = `ΔE ${round(d)}${alphaDiff > 0.05 ? `, alpha ${actual[3]} vs ${expected[3]}` : ''}`;
          out.message = out.message ? `${diff} — ${out.message}` : diff;
        } else if (out.message && e.prefer !== 'token') {
          out.message = null; // colour matches the design; a missing token alone isn't worth flagging here
        }
      }
    } else if ('shadow' in e) {
      const raw = cs.getPropertyValue(check.prop).trim();
      const exp = e.shadow === 'none' ? [] : e.shadow;
      const act = parseShadows(raw);
      out.expected = exp.length ? exp.map(shadowText).join(', ') : 'none';
      out.actual = act.length ? act.map(shadowText).join(', ') : 'none';
      const diff = compareShadows(exp, act, tol);
      if (diff) {
        out.status = 'fail';
        out.message = diff;
      }
    } else if ('gradient' in e) {
      const raw = cs.getPropertyValue(check.prop).trim();
      const act = parseGradient(raw);
      out.expected = gradientText(e.gradient);
      out.actual = act ? gradientText(act) : raw || 'none';
      const diff = act ? compareGradient(e.gradient, act, tol) : `No ${e.gradient.type || 'linear'} gradient found (${raw || 'none'})`;
      if (diff) {
        out.status = 'fail';
        out.message = diff;
      }
    } else if ('value' in e) {
      out.expected = e.value;
      out.actual = cs.getPropertyValue(check.prop).trim();
      if (out.actual !== String(e.value)) out.status = 'fail';
    } else if ('number' in e) {
      out.expected = String(e.number);
      out.actual = cs.getPropertyValue(check.prop).trim();
      if (Math.abs(parseFloat(out.actual) - e.number) > 0.01) out.status = 'fail';
    } else if ('family' in e) {
      out.expected = e.family;
      const stack = cs.fontFamily;
      const first = stack.split(',')[0].trim().replace(/["']/g, '');
      out.actual = first;
      if (first.toLowerCase() !== e.family.toLowerCase()) {
        out.status = 'fail';
        out.message = `Font stack is "${stack}"`;
      } else {
        const s = fontStatus(first);
        const fallback = stack.split(',')[1]?.trim().replace(/["']/g, '') || 'a system font';
        if (s === 'not-loaded') {
          out.status = 'fail';
          out.message = `@font-face for "${first}" exists but did not load — rendering in ${fallback}`;
        } else if (s === 'not-declared') {
          out.status = 'warn';
          out.message = `No @font-face for "${first}" — only visitors with it installed see it; others get ${fallback}`;
        }
      }
    } else {
      out.status = 'na';
      out.message = `Unsupported check type (${Object.keys(e).join(', ')}) — update the live-qa extension`;
      out.unsupported = true;
    }

    // Values that came from reasoning or seed docs are reported as warnings, not failures.
    if (out.status === 'fail' && out.confidence === 'inferred') out.status = 'warn';
    return out;
  }

  const ORDER = { fail: 0, warn: 1, accepted: 2, pass: 3, na: 4 };

  // Issues the team accepted as intentional (accepted.json): they stay visible but don't count as
  // failures. Match on component + part + property + layout ('*' = every layout).
  function acceptedFor(list, component, part, prop, bp) {
    return (list || []).find((a) => a.component === component && a.part === part && a.prop === prop && (a.breakpoint === '*' || a.breakpoint === bp));
  }

  function checkInstance(inst, id, opts, stateCtx) {
    const { el: root, spec } = inst;
    const bp = activeBreakpoint(root, spec);
    const variants = activeVariants(root, spec);
    const checks = [];
    const unsupported = [];
    for (const check of spec.checks) {
      const unknown = unknownWhen(check);
      if (unknown.length) {
        const reason = `Unsupported condition (when.${unknown.join(', when.')}) — update the live-qa extension`;
        unsupported.push({ part: check.part, prop: check.prop, reason });
        if (!stateCtx) checks.push({ part: check.part, prop: check.prop, status: 'na', expected: '', actual: '', confidence: check.confidence || 'read', message: reason });
        continue;
      }
      if (!applies(check, bp, variants, stateCtx)) continue;
      const el = findPart(root, spec, check.part);
      if (!el) {
        const optional = spec.parts[check.part]?.optional;
        checks.push({
          part: check.part,
          prop: check.prop,
          status: optional ? 'na' : 'fail',
          expected: '',
          actual: 'missing',
          confidence: check.confidence || 'read',
          message: optional ? 'Optional part not rendered' : `Part "${check.part}" not found (${spec.parts[check.part]?.selector})`,
        });
        continue;
      }
      const target = measureTarget(el, check.prop);
      const result = runCheck(check, target, spec, opts);
      if (result.unsupported) {
        delete result.unsupported;
        unsupported.push({ part: check.part, prop: check.prop, reason: result.message });
      }
      if (target !== el) {
        result.measured = describe(target);
        const where = `Measured on inner ${result.measured}, the element that renders the text`;
        result.message = result.message ? `${result.message} · ${where}` : where;
      }
      if (check.when?.state) result.state = check.when.state;
      checks.push(result);
    }
    for (const c of checks) {
      if (c.status !== 'fail' && c.status !== 'warn') continue;
      if (/radius$/.test(c.prop)) {
        const size = checks.find((x) => x.part === c.part && (x.prop === 'width' || x.prop === 'height') && (x.status === 'fail' || x.status === 'warn'));
        if (size) c.cause = { kind: 'size', ref: `${size.part}|${size.prop}`, text: `follows from the ${size.prop} difference (a round corner scales with the box)` };
      }
      if (!c.cause && c.token && c.tokenValue === 'undefined') c.cause = { kind: 'token', token: c.token, text: `token ${c.token} isn't defined on this page` };
    }
    for (const c of checks) {
      if (c.status !== 'fail' && c.status !== 'warn') continue;
      const a = acceptedFor(opts?.accepted, spec.component, c.part, c.prop, bp);
      if (a) {
        c.acceptedFrom = c.status;
        c.status = 'accepted';
        c.accepted = { reason: a.reason || '', breakpoint: a.breakpoint, date: a.date || '', by: a.by || '' };
      }
    }
    checks.sort((a, b) => ORDER[a.status] - ORDER[b.status]);
    const counts = { pass: 0, warn: 0, fail: 0, na: 0, accepted: 0 };
    checks.forEach((c) => counts[c.status]++);
    const r = root.getBoundingClientRect();
    return {
      id,
      component: spec.component,
      label: spec.label || spec.component,
      index: inst.index,
      ...(inst.mapped ? { mapped: true, mapping: inst.mapping } : {}),
      breakpoint: bp,
      layout: layoutInfo(root, spec, bp, opts),
      variants,
      counts,
      checks,
      unsupported,
      status: counts.fail ? 'fail' : counts.warn ? 'warn' : 'pass',
      visible: r.width > 0 && r.height > 0,
      top: Math.round(r.top + window.scrollY),
      parentId: null,
    };
  }

  function scan(specs, opts = {}) {
    clearOverlay();
    let staleRemoved = 0;
    for (const inst of state.instances.values()) if (!inst.el.isConnected) staleRemoved += 1;
    state.instances.clear();
    state.stale = false;
    pageCanvasRgb = null;
    skippedSheets = [];
    ensureAdopted(freezeSheet);
    a11yEls.clear();
    state.a11yFocus = null;
    a11yIgnore = [...A11Y_IGNORE, ...(opts.a11yIgnore || [])].join(', ');
    state.lastSpecs = specs;
    state.lastOpts = opts;
    state.unmatched = null;
    deepOn = opts.deep === true;
    shadowCache = null;
    listenForResize();
    const found = findInstances(specs, opts);
    const results = found.map((inst) => {
      const id = `${inst.spec.component}#${inst.index}`;
      state.instances.set(id, inst);
      const result = checkInstance(inst, id, opts);
      try {
        result.a11y = a11yInstance(inst.el, id);
      } catch (e) {
        result.a11y = { error: e.message, counts: { fail: 0, warn: 0, manual: 0, pass: 0 }, issues: [] };
      }
      return result;
    });
    // Nesting: parent = closest other instance that contains this one.
    for (const r of results) {
      const el = state.instances.get(r.id).el;
      let best = null;
      for (const o of results) {
        if (o === r) continue;
        const oe = state.instances.get(o.id).el;
        if (oe !== el && within(oe, el) && (!best || within(state.instances.get(best.id).el, oe))) best = o;
      }
      r.parentId = best ? best.id : null;
    }
    results.sort((a, b) => a.top - b.top);
    try {
      tokenAudit(results);
      if (opts.tokensMode !== 'none') linkTokenCauses(results);
    } catch (e) {
      results.forEach((r) => (r.tokens = r.tokens || { error: e.message, issues: [], counts: { missing: 0, conditional: 0 } }));
    }
    state.results = results;
    // Keep the user's selection across re-scans; refresh the focused check with new values.
    const sel = state.selectedId && results.find((r) => r.id === state.selectedId);
    if (!sel) state.selectedId = state.focus = null;
    else if (state.focus) {
      state.focus = sel.checks.find((c) => c.part === state.focus.part && c.prop === state.focus.prop) || null;
    }
    const diagnostics = scanDiagnostics(staleRemoved);
    if (deepOn) diagnostics.shadowSearched = true;
    state.observer?.takeRecords();
    drawOverlay();
    state.report = {
      $schema: 'live-qa/report/v1',
      engine: ENGINE_VERSION,
      url: location.href,
      title: document.title,
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
      scannedAt: new Date().toISOString(),
      instances: results,
      diagnostics,
    };
    return state.report;
  }

  // What this scan could not see: shadow DOM, iframes, cross-origin stylesheets, vanished instances.
  function scanDiagnostics(staleRemoved) {
    let shadowHosts = 0;
    for (const el of document.querySelectorAll('*')) if (el.shadowRoot && el.id !== OVERLAY_ID) shadowHosts += 1;
    const iframes = { total: 0, sameOrigin: 0, crossOrigin: 0 };
    for (const f of document.querySelectorAll('iframe')) {
      iframes.total += 1;
      let doc = null;
      try {
        doc = f.contentDocument;
      } catch (e) {
        /* cross-origin */
      }
      if (doc) iframes.sameOrigin += 1;
      else iframes.crossOrigin += 1;
    }
    return { shadowHosts, closedShadowSuspected: false, iframes, skippedStylesheets: skippedSheets.map((href) => ({ href })), staleRemoved };
  }

  // Re-run the last scan (page changed, or the viewport width changed) and tell an open popup.
  function rescan() {
    if (!state.lastSpecs) return;
    scan(state.lastSpecs, state.lastOpts);
    try {
      chrome.runtime.sendMessage({ type: 'liveqa:rescanned' }).catch(() => {});
    } catch (e) {
      /* extension reloaded — this engine is stale */
    }
    emit('rescanned');
  }

  // A width change can switch layouts, so results would go stale: always re-scan on resize.
  let resizeTimer = null;
  let lastWidth = window.innerWidth;
  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (window.innerWidth !== lastWidth) rescan();
      lastWidth = window.innerWidth;
    }, 200);
  }
  function onEsc(e) {
    if (e.key === 'Escape' && !state.picking && state.report) clear();
  }
  function listenForResize() {
    if (state.listening) return;
    state.listening = true;
    lastWidth = window.innerWidth;
    window.addEventListener('resize', onResize);
    document.addEventListener('keydown', onEsc, true);
  }

  // What the popup needs to restore its view.
  function snapshot() {
    return {
      report: state.report || null,
      selectedId: state.selectedId,
      focusKey: state.focus ? `${state.focus.part}|${state.focus.prop}` : null,
      picking: state.picking,
      auto: !!state.watching,
      stale: !!state.stale,
    };
  }

  // ---------------------------------------------------------------- accessibility (additive)
  // Separate from the design checks: results go to instance.a11y and never change design
  // counts/status. Live checks: text contrast against the real background, target size,
  // image alt text, accessible names, heading order. axe-core runs on demand (runAxe).

  const a11yEls = new Map(); // "<instanceId>|<key>" -> element, for click-to-highlight

  // CMS/admin tooling that only logged-in editors see — not part of the component.
  // (Drupal contextual links + toolbar, generic screen-reader-only helpers.) Projects can add more
  // via opts.a11yIgnore (project.json "a11y_ignore").
  const A11Y_IGNORE = ['.contextual', '[data-contextual-id]', '.contextual-links', '#toolbar-administration', '#toolbar-bar', '.visually-hidden:not(:focus):not(:focus-within)', '.sr-only:not(:focus)', '[data-live-qa-probe]'];
  let a11yIgnore = A11Y_IGNORE.join(', ');
  const ignored = (el) => {
    try {
      return !!el.closest(a11yIgnore);
    } catch (e) {
      return false;
    }
  };

  function srgbLum([r, g, b]) {
    const f = (c) => {
      c /= 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }
  function contrastRatio(a, b) {
    const [hi, lo] = [srgbLum(a), srgbLum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }
  // Source-over: colour `top` (with alpha) over opaque `under`.
  const over = (top, under) => [0, 1, 2].map((i) => Math.round(top[i] * top[3] + under[i] * (1 - top[3])));

  function isHidden(el) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return true;
    const r = el.getBoundingClientRect();
    return r.width === 0 || r.height === 0;
  }

  // The page canvas: <html> then <body> backgrounds composited over the browser's default canvas,
  // which is dark (Chrome: rgb(18,18,18)) when the root's used colour scheme is dark. Cached per scan.
  let pageCanvasRgb = null;
  function pageCanvas() {
    if (pageCanvasRgb) return pageCanvasRgb;
    const root = document.documentElement;
    let scheme = getComputedStyle(root).colorScheme || 'normal';
    if (scheme === 'normal') scheme = document.querySelector('meta[name="color-scheme"]')?.content || 'normal';
    const words = scheme.toLowerCase().split(/\s+/);
    const dark = words.includes('dark') && (!words.includes('light') || window.matchMedia('(prefers-color-scheme: dark)').matches);
    let rgb = dark ? [18, 18, 18] : [255, 255, 255];
    for (const n of [root, document.body]) {
      if (!n) continue;
      const bg = toRGBA(getComputedStyle(n).backgroundColor);
      if (bg && bg[3] > 0) rgb = over(bg, rgb);
    }
    pageCanvasRgb = rgb;
    return rgb;
  }

  // Background behind an element: composite ancestor background colours from the top down.
  // Returns { rgb } or { manual: reason } when an image/gradient/video could be behind the text.
  function backgroundOf(el, stopAt) {
    const layers = [];
    const tr = el.getBoundingClientRect();
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return { manual: `background image/gradient on ${describe(n)}` };
      const bg = toRGBA(cs.backgroundColor);
      // <html>/<body> colours are part of pageCanvas() — don't composite them twice.
      if (bg && bg[3] > 0) {
        if (n !== document.documentElement && n !== document.body) layers.push(bg);
        if (bg[3] >= 0.999) break;
      }
      // Media placed behind the text inside the component (e.g. hero video/image layers).
      if (n === stopAt || n.parentElement === null) {
        for (const m of n.querySelectorAll('img, video, iframe, canvas, picture')) {
          if (m.contains(el) || isHidden(m)) continue;
          const mr = m.getBoundingClientRect();
          const overlaps = mr.left < tr.right && mr.right > tr.left && mr.top < tr.bottom && mr.bottom > tr.top;
          if (overlaps && m.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) {
            const pos = getComputedStyle(m.closest('[class]') || m).position;
            if (pos === 'absolute' || pos === 'fixed' || getComputedStyle(m).position === 'absolute') return { manual: `text sits over ${describe(m)}` };
          }
        }
      }
    }
    let rgb = pageCanvas();
    for (let i = layers.length - 1; i >= 0; i--) rgb = over(layers[i], rgb);
    return { rgb };
  }

  const describeLong = (el) => {
    const t = (el.textContent || '').trim().replace(/\s+/g, ' ');
    return `${describe(el)}${t ? ` “${t.slice(0, 40)}${t.length > 40 ? '…' : ''}”` : ''}`;
  };

  function textElements(root) {
    const out = new Set();
    const scopes = [root, ...(deepOn ? shadowRoots().filter((sr) => composedContains(root, sr.host)) : [])];
    for (const scope of scopes) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
      });
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const el = t.parentElement;
        if (el && !el.closest('script, style, noscript, [aria-hidden="true"]') && !ignored(el) && !isHidden(el)) out.add(el);
      }
    }
    return [...out];
  }

  function accessibleName(el) {
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
      if (t) return t;
    }
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return al.trim();
    const text = (el.innerText || el.textContent || '').trim();
    if (text) return text;
    const img = el.querySelector('img[alt]:not([alt=""])');
    if (img) return img.getAttribute('alt');
    const svgTitle = el.querySelector('svg title');
    if (svgTitle?.textContent.trim()) return svgTitle.textContent.trim();
    return (el.getAttribute('title') || '').trim();
  }

  function a11yInstance(root, id) {
    const issues = [];
    const add = (rule, status, el, message, extra = {}) => {
      const key = `${rule}:${issues.length}`;
      if (el) a11yEls.set(`${id}|${key}`, el);
      issues.push({ key, rule, status, target: el ? describeLong(el) : '', message, ...extra });
    };

    // 1. Text contrast (grouped by colour pair + size, so repeated text isn't listed 20 times)
    const groups = new Map();
    for (const el of textElements(root)) {
      const cs = getComputedStyle(el);
      const fg = toRGBA(cs.color);
      if (!fg) continue;
      const size = parseFloat(cs.fontSize);
      const weight = parseInt(cs.fontWeight, 10) || 400;
      const large = size >= 24 || (size >= 18.66 && weight >= 700);
      const need = large ? 3 : 4.5;
      const bg = backgroundOf(el, root);
      const k = bg.manual ? `manual|${bg.manual}` : `${fg.join()}|${bg.rgb.join()}|${large}`;
      const g = groups.get(k);
      if (g) {
        g.count += 1;
        continue;
      }
      if (bg.manual) {
        groups.set(k, { count: 1, el, status: 'manual', message: `Can't compute contrast: ${bg.manual}. Check readability by eye.` });
        continue;
      }
      const fgOver = over(fg, bg.rgb);
      const ratio = Math.round(contrastRatio(fgOver, bg.rgb) * 100) / 100;
      groups.set(k, {
        count: 1,
        el,
        status: ratio >= need ? 'pass' : 'fail',
        message: `${ratio}:1 (needs ${need}:1 for ${large ? 'large' : 'normal'} text, ${Math.round(size)}px/${weight})`,
        extra: { fg: hex(fg), bg: hex([...bg.rgb, 1]), ratio, need },
      });
    }
    for (const g of groups.values()) add('contrast', g.status, g.el, g.message + (g.count > 1 ? ` · ${g.count} elements` : ''), g.extra);

    // 2. Target size (WCAG 2.2 AA 2.5.8: 24×24px; inline links inside text are exempt)
    for (const el of root.querySelectorAll('a[href], button, [role="button"], input:not([type="hidden"]), select, textarea, summary')) {
      if (ignored(el) || isHidden(el)) continue;
      const cs = getComputedStyle(el);
      if (el.tagName === 'A' && cs.display === 'inline' && (el.parentElement?.textContent || '').trim().length > (el.textContent || '').trim().length) continue;
      const r = el.getBoundingClientRect();
      const w = Math.round(r.width);
      const h = Math.round(r.height);
      if (w < 24 || h < 24) add('target-size', 'fail', el, `${w}×${h}px — clickable area should be at least 24×24px`);
      else if (w < 44 || h < 44) add('target-size', 'warn', el, `${w}×${h}px — meets 24×24 (AA), below 44×44 recommended for touch`);
    }

    // 3. Images need alt (alt="" is fine for decorative images)
    for (const img of root.querySelectorAll('img')) {
      if (ignored(img) || isHidden(img) || img.closest('[aria-hidden="true"]')) continue;
      if (!img.hasAttribute('alt')) add('image-alt', 'fail', img, 'Image has no alt attribute (use alt="" if decorative)');
    }

    // 4. Links and buttons need a name screen readers can announce
    for (const el of root.querySelectorAll('a[href], button, [role="button"]')) {
      if (ignored(el) || isHidden(el) || el.closest('[aria-hidden="true"]')) continue;
      if (!accessibleName(el)) add('name', 'fail', el, `${el.tagName === 'A' ? 'Link' : 'Button'} has no accessible name (text, aria-label or alt)`);
    }

    // 5. Headings inside the component: no empty headings, no skipped levels
    let prev = 0;
    for (const h of root.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
      if (ignored(h) || isHidden(h)) continue;
      const lvl = Number(h.tagName[1]);
      if (!h.textContent.trim()) add('heading', 'fail', h, `Empty <${h.tagName.toLowerCase()}>`);
      else if (prev && lvl > prev + 1) add('heading', 'warn', h, `Heading level jumps from h${prev} to h${lvl}`);
      prev = lvl;
    }

    const order = { fail: 0, warn: 1, manual: 2, pass: 3 };
    issues.sort((a, b) => order[a.status] - order[b.status]);
    const counts = { fail: 0, warn: 0, manual: 0, pass: 0 };
    issues.forEach((i) => counts[i.status]++);
    return { counts, issues };
  }

  // axe-core, scoped to one component (injected on demand as vendor/axe.min.js).
  async function runAxe(id) {
    const inst = state.instances.get(id);
    if (!inst) return { error: 'Component not found — scan again' };
    if (!window.axe) return { error: 'axe-core not loaded' };
    const exclude = [...inst.el.querySelectorAll(a11yIgnore)];
    const res = await window.axe.run(exclude.length ? { include: [inst.el], exclude } : inst.el, {
      elementRef: true,
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
      rules: { 'color-contrast': { enabled: false } }, // live-qa's own contrast check covers this
      resultTypes: ['violations', 'incomplete'],
    });
    // Drop findings caused only by ignored admin tooling (e.g. an editor-only edit button inside an
    // aria-hidden wrapper).
    const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
    const onlyIgnored = (r, n) =>
      /focus|nested-interactive/.test(r.id) && n.element && [...n.element.querySelectorAll(FOCUSABLE)].every(ignored) && !n.element.matches(FOCUSABLE);
    const pack = (list, status) =>
      list.flatMap((r) =>
        r.nodes.filter((n) => !onlyIgnored(r, n)).map((n, i) => {
          const key = `axe-${r.id}:${i}`;
          if (n.element) a11yEls.set(`${id}|${key}`, n.element);
          return { key, rule: `axe: ${r.id}`, status, impact: n.impact || r.impact, target: n.element ? describeLong(n.element) : String(n.target), message: r.help, help: r.helpUrl, detail: (n.failureSummary || '').replace(/\n/g, ' ') };
        }),
      );
    const issues = [...pack(res.violations, 'fail'), ...pack(res.incomplete, 'manual')];
    const counts = { fail: 0, warn: 0, manual: 0, pass: 0 };
    issues.forEach((i) => counts[i.status]++);
    return { counts, issues, ran: new Date().toISOString(), version: window.axe.version };
  }

  // Highlight one accessibility finding on the page.
  function focusA11y(id, key, label) {
    const el = a11yEls.get(`${id}|${key}`);
    state.selectedId = id;
    state.focus = null;
    state.a11yFocus = el ? { el, label } : null;
    if (el) scrollToEl(el);
    drawOverlay();
    return !!el;
  }

  // ---------------------------------------------------------------- missing-token audit (additive)
  // Finds CSS rules that apply to a component and use var(--token) with no fallback, where the
  // token resolves to nothing on that element — the property silently falls back to inherited or
  // initial values (e.g. --text-quote-mobile missing → 16px instead of 20px). Results go to
  // instance.tokens and never change design counts.

  const VAR_NO_FALLBACK = /var\(\s*(--[A-Za-z0-9_-]+)\s*\)/g;
  const DYNAMIC_PSEUDO = /::?(hover|focus-visible|focus-within|focus|active|visited|before|after|placeholder|marker|selection|first-line|first-letter|backdrop)\b(\([^)]*\))?/g;

  let skippedSheets = []; // hrefs of stylesheets the audit couldn't read (reported in diagnostics)
  function collectVarRules() {
    skippedSheets = [];
    const rootCs = getComputedStyle(document.documentElement);
    const undefinedAtRoot = (t) => !rootCs.getPropertyValue(t).trim();
    const rules = [];
    const walk = (list, parentSel, conds, source, scope) => {
      for (const rule of list) {
        if (rule instanceof CSSStyleRule) {
          let sel = rule.selectorText;
          if (parentSel) sel = sel.includes('&') ? sel.replaceAll('&', `:is(${parentSel})`) : `:is(${parentSel}) ${sel}`;
          const decls = [];
          for (const part of rule.style.cssText.split(/;(?![^(]*\))/)) {
            const i = part.indexOf(':');
            if (i < 0) continue;
            const prop = part.slice(0, i).trim();
            const val = part.slice(i + 1);
            VAR_NO_FALLBACK.lastIndex = 0;
            for (let m; (m = VAR_NO_FALLBACK.exec(val)); ) if (undefinedAtRoot(m[1])) decls.push({ prop, token: m[1] });
          }
          if (decls.length) rules.push({ selector: rule.selectorText, sel, decls, conds, source, scope });
          if (rule.cssRules?.length) walk(rule.cssRules, sel, conds, source, scope);
        } else if (rule.cssRules) {
          const name = rule.constructor?.name;
          const c = name === 'CSSMediaRule' ? { type: 'media', text: rule.conditionText } : name === 'CSSContainerRule' ? { type: 'container', text: rule.conditionText } : null;
          walk(rule.cssRules, parentSel, c ? [...conds, c] : conds, source, scope);
        }
      }
    };
    // Rules from a shadow root's own sheets (<style>, <link>, adoptedStyleSheets) only apply inside
    // that shadow root, so they are matched there (deep mode only).
    const sheets = [...document.styleSheets].map((sheet) => ({ sheet, scope: document, where: 'inline <style>' }));
    if (deepOn) {
      for (const sr of shadowRoots()) {
        for (const sheet of sr.styleSheets) sheets.push({ sheet, scope: sr, where: 'shadow <style>' });
        for (const sheet of sr.adoptedStyleSheets || []) sheets.push({ sheet, scope: sr, where: 'shadow adopted sheet' });
      }
    }
    for (const { sheet, scope, where } of sheets) {
      let list;
      try {
        list = sheet.cssRules;
      } catch (e) {
        skippedSheets.push(sheet.href || '(unknown)'); // cross-origin stylesheet: rules unreadable
        continue;
      }
      const source = sheet.href ? sheet.href.split('/').pop().split('?')[0] : where;
      walk(list, null, [], source, scope);
    }
    return rules;
  }

  // A failing check on the same element + property as a missing token → that token is the likely cause
  // (e.g. text-shadow: none because --shadow-hero-text is undefined).
  const SAME_PROP = { 'box-shadow': ['box-shadow', '--tw-shadow'], 'line-height': ['line-height', '--tw-leading'], 'font-weight': ['font-weight', '--tw-font-weight'], 'letter-spacing': ['letter-spacing', '--tw-tracking'] };
  const tokenEls = new Map(); // "<id>|<token key>" -> Set of every element the missing token affects
  function linkTokenCauses(results) {
    for (const r of results) {
      const inst = state.instances.get(r.id);
      if (!inst || !r.tokens?.issues?.length) continue;
      for (const c of r.checks) {
        if ((c.status !== 'fail' && c.status !== 'warn' && c.status !== 'accepted') || c.cause) continue;
        const partEl = findPart(inst.el, inst.spec, c.part);
        const el = partEl && measureTarget(partEl, c.prop);
        if (!el) continue;
        const props = SAME_PROP[c.prop] || [c.prop];
        const t = r.tokens.issues.find((ti) => ti.active && props.includes(ti.prop) && [el, partEl].some((x) => tokenEls.get(`${r.id}|${ti.key}`)?.has(x)));
        if (t) c.cause = { kind: 'token', token: t.token, text: `token ${t.token} isn't defined on this page, so this ${c.prop} never applies (${t.source})` };
      }
    }
  }

  function tokenAudit(results) {
    const insts = results.map((r) => ({ r, el: state.instances.get(r.id).el }));
    const owner = (node) => {
      let best = null; // innermost component containing the node
      for (const i of insts) if (within(i.el, node) && (!best || within(best.el, i.el))) best = i;
      return best;
    };
    const byInst = new Map(results.map((r) => [r.id, new Map()]));
    tokenEls.clear();
    for (const rule of collectVarRules()) {
      let nodes;
      try {
        nodes = (rule.scope || document).querySelectorAll(rule.sel.replace(DYNAMIC_PSEUDO, '') || '*');
      } catch (e) {
        continue;
      }
      for (const node of nodes) {
        const o = owner(node);
        if (!o || ignored(node)) continue;
        const cs = getComputedStyle(node);
        for (const d of rule.decls) {
          if (cs.getPropertyValue(d.token).trim()) continue; // defined locally (e.g. inline custom property)
          const map = byInst.get(o.r.id);
          const k = `${d.token}|${d.prop.startsWith('--') ? '(custom)' : d.prop}`;
          const hit = map.get(k);
          if (hit) {
            hit.count += 1;
            tokenEls.get(`${o.r.id}|${hit.key}`)?.add(node);
            continue;
          }
          const active = rule.conds.every((c) => (c.type === 'media' ? window.matchMedia(c.text).matches : true));
          const key = `tok:${map.size}`;
          a11yEls.set(`${o.r.id}|${key}`, node);
          tokenEls.set(`${o.r.id}|${key}`, new Set([node]));
          map.set(k, {
            key,
            token: d.token,
            prop: d.prop,
            selector: rule.selector,
            source: rule.source,
            conditions: rule.conds.map((c) => `@${c.type} ${c.text}`),
            active,
            target: describeLong(node),
            count: 1,
          });
        }
      }
    }
    for (const r of results) {
      const issues = [...byInst.get(r.id).values()]
        // A custom-property hop (e.g. --tw-leading: var(--x)) duplicates the real property; keep the real one when both exist.
        .filter((i, _, all) => !(i.prop.startsWith('--') && all.some((j) => j.token === i.token && !j.prop.startsWith('--'))))
        .sort((a, b) => Number(b.active) - Number(a.active));
      r.tokens = { issues, counts: { missing: issues.filter((i) => i.active).length, conditional: issues.filter((i) => !i.active).length } };
    }
  }

  // ---------------------------------------------------------------- states + "why" helpers (additive)
  // The popup drives Chrome's DevTools protocol (force :hover/:focus, read matched CSS rules).
  // These helpers mark elements so the protocol can find them, and evaluate state checks.

  function markTargets(id, targets) {
    const inst = state.instances.get(id);
    if (!inst) return [];
    const found = [];
    for (const t of targets) {
      let el = t.part ? findPart(inst.el, inst.spec, t.part) : inst.el;
      if (el && t.prop) el = measureTarget(el, t.prop);
      if (el) {
        // Several checks can point at the same element: keep a space-separated list of keys.
        const keys = new Set((el.getAttribute('data-live-qa-target') || '').split(' ').filter(Boolean));
        keys.add(t.key);
        el.setAttribute('data-live-qa-target', [...keys].join(' '));
        found.push(t.key);
      }
    }
    return found;
  }
  function unmarkTargets() {
    document.querySelectorAll('[data-live-qa-target]').forEach((el) => el.removeAttribute('data-live-qa-target'));
    return true;
  }

  // Freeze transitions/animations so forced states are measured at their final values.
  let freezeSheet = null;
  function freezeMotion(on) {
    if (on) {
      if (!freezeSheet) {
        freezeSheet = new CSSStyleSheet();
        freezeSheet.replaceSync('*, *::before, *::after { transition: none !important; animation: none !important; }');
      }
      ensureAdopted(freezeSheet);
    } else if (freezeSheet) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== freezeSheet);
      freezeSheet = null;
    }
    return true;
  }

  // Distinct { state, on } groups used by a component's state checks.
  function stateGroups(id) {
    const inst = state.instances.get(id);
    if (!inst) return [];
    const seen = new Map();
    for (const c of inst.spec.checks) {
      if (!c.when?.state) continue;
      const on = c.when.on || c.part;
      seen.set(`${c.when.state}|${on}`, { state: c.when.state, on });
    }
    return [...seen.values()];
  }

  // Evaluate the state checks for one group while the popup keeps the pseudo-state forced.
  function runStateChecks(id, stateName, on) {
    const inst = state.instances.get(id);
    if (!inst) return null;
    ensureAdopted(freezeSheet);
    return checkInstance(inst, id, state.lastOpts || {}, { state: stateName, on }).checks;
  }

  // Is a custom property defined on the element marked with this key?
  function tokenDefinedAt(key, token) {
    const el = document.querySelector(`[data-live-qa-target~="${key}"]`);
    return el ? !!getComputedStyle(el).getPropertyValue(token).trim() : null;
  }

  // ---------------------------------------------------------------- overlay

  function host() {
    let h = document.getElementById(OVERLAY_ID);
    if (!h) {
      h = document.createElement('div');
      h.id = OVERLAY_ID;
      h.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
      h.attachShadow({ mode: 'open' });
      h.shadowRoot.innerHTML = `<style>
        .box{position:fixed;box-sizing:border-box;border:2px solid;border-radius:2px;pointer-events:none}
        .pass{border-color:#16a34a}.warn{border-color:#d97706}.fail{border-color:#dc2626}
        .dim{box-shadow:0 0 0 100vmax rgba(15,23,42,.45)}
        .sel{border-width:3px}
        .part{border:2px dashed #dc2626;background:rgba(220,38,38,.08)}
        .part.warn{border-color:#d97706;background:rgba(217,119,6,.08)}
        .tag{position:absolute;left:-2px;top:-20px;font:600 11px/18px system-ui,sans-serif;color:#fff;padding:0 6px;border-radius:3px 3px 0 0;white-space:nowrap}
        .pass .tag{background:#16a34a}.warn .tag{background:#d97706}.fail .tag{background:#dc2626}
        .part .tag{top:auto;bottom:-20px;border-radius:0 0 3px 3px;background:#dc2626;font-weight:500}
        .part.warn .tag{background:#d97706}
        .hover{border:2px solid #2563eb;background:rgba(37,99,235,.08)}
        .hover .tag{background:#2563eb}
        .unmatched{border:2px dashed #7c3aed;background:rgba(124,58,237,.08)}
        .unmatched .tag{background:#7c3aed}
        .focus{border:3px solid #dc2626;background:rgba(220,38,38,.12);box-shadow:0 0 0 3px rgba(255,255,255,.9)}
        .focus.warn{border-color:#d97706;background:rgba(217,119,6,.12)}
        .focus.pass{border-color:#16a34a;background:rgba(22,163,74,.12)}
        .focus .tag{top:auto;bottom:-24px;border-radius:0 0 4px 4px;font-size:12px;line-height:22px;background:#dc2626}
        .focus.warn .tag{background:#d97706}.focus.pass .tag{background:#16a34a}
        .space{border:1px solid rgba(192,38,211,.9);background:repeating-linear-gradient(45deg,rgba(217,70,239,.5) 0 4px,rgba(217,70,239,.18) 4px 8px)}
        .space .tag{top:50%;left:50%;transform:translate(-50%,-50%);border-radius:3px;background:#a21caf;font-size:11px}
        .part .tag,.focus .tag,.part.warn .tag,.focus.warn .tag,.focus.pass .tag{background:#0f172a}
        .part .tag{border-left:3px solid #dc2626}.part.warn .tag,.focus.warn .tag{border-left:3px solid #d97706}
        .focus .tag{border-left:3px solid #dc2626}.focus.pass .tag{border-left:3px solid #16a34a}
        .v-act{color:#f87171;font-weight:700}.v-exp{color:#4ade80;font-weight:700}
      </style><div id="layer"></div>`;
      document.documentElement.appendChild(h);
    }
    return h.shadowRoot.getElementById('layer');
  }

  // label: a string, or an array of [text, className] segments (e.g. actual in red, expected in green).
  function box(layer, rect, cls, label) {
    const d = document.createElement('div');
    d.className = `box ${cls}`;
    d.style.left = `${rect.left}px`;
    d.style.top = `${rect.top}px`;
    d.style.width = `${rect.width}px`;
    d.style.height = `${rect.height}px`;
    if (label) {
      const t = document.createElement('span');
      t.className = 'tag';
      for (const [text, c] of Array.isArray(label) ? label : [[label]]) {
        const s = document.createElement('span');
        if (c) s.className = c;
        s.textContent = text;
        t.appendChild(s);
      }
      d.appendChild(t);
    }
    layer.appendChild(d);
    // Keep labels inside the window.
    const t = d.querySelector('.tag');
    if (t) {
      const tr = t.getBoundingClientRect();
      if (tr.right > window.innerWidth - 4) t.style.left = `${Math.max(-rect.left + 4, -2 - (tr.right - window.innerWidth + 8))}px`;
      if (tr.left < 4) t.style.left = `${-rect.left + 4}px`;
    }
  }

  // "part · prop: " + actual (red, or green when passing) + " ≠ " + expected (green)
  function valueLabel(part, prop, actual, expected, status, suffix = '') {
    const ok = status === 'pass';
    const segs = [[`${part} · ${prop}: `], [actual, ok ? 'v-exp' : 'v-act']];
    if (expected) segs.push([ok ? ' = ' : ' ≠ '], [expected, 'v-exp']);
    if (suffix) segs.push([suffix]);
    return segs;
  }

  // Rectangles for the space a spacing property creates (padding bands, gaps between children).
  function spaceRects(el, prop) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const px = (p) => parseFloat(cs.getPropertyValue(p)) || 0;
    const side = prop.match(/^padding-(top|right|bottom|left)$/)?.[1];
    if (side) {
      const w = px(prop);
      if (!w) return [];
      if (side === 'top') return [{ left: r.left, top: r.top + px('border-top-width'), width: r.width, height: w }];
      if (side === 'bottom') return [{ left: r.left, top: r.bottom - px('border-bottom-width') - w, width: r.width, height: w }];
      if (side === 'left') return [{ left: r.left + px('border-left-width'), top: r.top, width: w, height: r.height }];
      return [{ left: r.right - px('border-right-width') - w, top: r.top, width: w, height: r.height }];
    }
    if (prop !== 'row-gap' && prop !== 'column-gap') return [];
    const kids = [...el.children]
      .filter((c) => !c.hasAttribute('data-live-qa-probe'))
      .filter((c) => !/^(absolute|fixed)$/.test(getComputedStyle(c).position))
      .map((c) => c.getBoundingClientRect())
      .filter((k) => k.width > 0 && k.height > 0);
    const out = [];
    if (prop === 'row-gap') {
      kids.sort((a, b) => a.top - b.top);
      for (let i = 1; i < kids.length; i++) {
        const top = Math.max(...kids.slice(0, i).map((k) => k.bottom));
        const h = kids[i].top - top;
        if (h > 0.5) out.push({ left: r.left, top, width: r.width, height: h });
      }
    } else {
      kids.sort((a, b) => a.left - b.left);
      for (let i = 1; i < kids.length; i++) {
        const left = Math.max(...kids.slice(0, i).map((k) => k.right));
        const w = kids[i].left - left;
        if (w > 0.5) out.push({ left, top: r.top, width: w, height: r.height });
      }
    }
    return out;
  }

  function renderFocus(layer, inst, f) {
    const partEl = findPart(inst.el, inst.spec, f.part);
    if (!partEl) return;
    const el = measureTarget(partEl, f.prop);
    box(layer, el.getBoundingClientRect(), `focus ${f.status}`, valueLabel(f.part, f.prop, f.actual, f.expected, f.status));
    for (const s of spaceRects(el, f.prop)) box(layer, s, 'space', `${Math.round(f.prop.includes('gap') ? (f.prop === 'row-gap' ? s.height : s.width) : Math.min(s.width, s.height))}px`);
  }

  function render(hoverId) {
    const layer = host();
    layer.textContent = '';
    const sel = state.selectedId && state.results.find((r) => r.id === state.selectedId);
    if (sel) {
      const inst = state.instances.get(sel.id);
      // The page replaced this element (re-render, navigation): draw nothing, let the UI offer a rescan.
      if (!inst || !inst.el.isConnected) {
        state.stale = true;
        return;
      }
      state.stale = false;
      box(layer, inst.el.getBoundingClientRect(), `${sel.status} sel dim`, `${sel.label} #${sel.index} · ${sel.breakpoint}`);
      if (state.a11yFocus?.el?.isConnected) {
        const f = state.a11yFocus;
        box(layer, f.el.getBoundingClientRect(), `focus ${f.label.status === 'pass' ? 'pass' : f.label.status === 'warn' || f.label.status === 'manual' ? 'warn' : ''}`, [[`${f.label.rule}: `], [f.label.text, f.label.status === 'pass' ? 'v-exp' : 'v-act']]);
        return;
      }
      if (state.focus) {
        renderFocus(layer, inst, state.focus);
        return;
      }
      // Outline failing parts with the first issue as label.
      const byPart = new Map();
      sel.checks.filter((c) => c.status === 'fail' || c.status === 'warn').forEach((c) => {
        if (!byPart.has(c.part)) byPart.set(c.part, []);
        byPart.get(c.part).push(c);
      });
      for (const [part, issues] of byPart) {
        const el = findPart(inst.el, inst.spec, part);
        if (!el) continue;
        const worst = issues.some((c) => c.status === 'fail') ? '' : 'warn';
        const first = issues[0];
        const more = issues.length > 1 ? ` +${issues.length - 1}` : '';
        box(layer, el.getBoundingClientRect(), `part ${worst}`, valueLabel(part, first.prop, first.actual, first.expected, first.status, more));
      }
    } else {
      for (const r of state.results) {
        const inst = state.instances.get(r.id);
        if (!inst || !inst.el.isConnected || !r.visible) continue;
        const issues = r.counts.fail + r.counts.warn;
        box(layer, inst.el.getBoundingClientRect(), r.status, `${r.label} #${r.index}${issues ? ` · ${issues} issue${issues > 1 ? 's' : ''}` : ' · ✓'}`);
      }
    }
    if (hoverId) {
      const inst = state.instances.get(hoverId);
      if (inst) box(layer, inst.el.getBoundingClientRect(), 'hover', `${inst.spec.label || inst.spec.component} #${inst.index} — click to inspect`);
    } else if (hoverEl?.isConnected) {
      box(layer, hoverEl.getBoundingClientRect(), 'unmatched', 'not a known component — click to map');
    } else if (state.unmatched?.isConnected) {
      box(layer, state.unmatched.getBoundingClientRect(), 'unmatched', `${describe(state.unmatched)} — not a known component`);
    }
  }

  let hoverId = null;
  let hoverEl = null; // pick mode: element under the mouse that isn't part of any detected instance
  function loop() {
    render(hoverId);
    state.raf = requestAnimationFrame(loop);
  }

  function drawOverlay() {
    if (!state.raf) loop();
  }

  function clearOverlay() {
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = null;
    document.getElementById(OVERLAY_ID)?.remove();
  }

  // Space covered by the panel (e.g. docked at the bottom on narrow screens); scrolling keeps
  // highlighted elements in the visible area above it.
  const insets = { top: 0, bottom: 0 };
  function setInsets(v) {
    Object.assign(insets, v);
    return true;
  }
  function scrollToEl(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const visible = window.innerHeight - insets.top - insets.bottom;
    const offset = r.height < visible ? (visible - r.height) / 2 : 12;
    window.scrollTo({ top: window.scrollY + r.top - insets.top - offset, behavior: 'smooth' });
  }

  function highlight(id) {
    state.unmatched = null;
    state.selectedId = id;
    state.focus = null;
    state.a11yFocus = null;
    const inst = id && state.instances.get(id);
    if (inst) scrollToEl(inst.el);
    drawOverlay();
    return true;
  }

  // Focus one check: outline the exact element it measured (and the space, for padding/gap).
  function focus(id, check) {
    state.selectedId = id;
    state.focus = check || null;
    state.a11yFocus = null;
    const inst = id && state.instances.get(id);
    const partEl = inst && check && findPart(inst.el, inst.spec, check.part);
    const el = partEl && measureTarget(partEl, check.prop);
    scrollToEl(el || inst?.el);
    drawOverlay();
    return !!el;
  }

  // ---------------------------------------------------------------- events (to the in-page panel)

  let listener = null;
  function emit(type, data = {}) {
    try {
      listener?.({ type, ...data });
    } catch (e) {
      /* panel gone */
    }
  }
  function on(fn) {
    listener = fn;
    return true;
  }

  // ---------------------------------------------------------------- selector suggestions (mapping)
  // A stable selector for "this kind of component", for mapping an element no spec detects.
  // Preference: [data-component] → [data-testid] → BEM block class (not a utility) → custom-element
  // tag → hashed CSS-Module class as [class*="Name_local__"] → BEM element class → tag + role /
  // aria-label (anchored to the nearest stable ancestor). Never nth-child chains or generated ids.

  const UTILITY_RE = new RegExp(
    '^-?(?:p[xytrblse]?|m[xytrblse]?|w|h|size|min-w|min-h|max-w|max-h|gap(?:-[xy])?|space-[xy]|text|bg|border|rounded|shadow|font|leading|tracking|items|justify|content|self|place|order|col|cols|row|rows|grid|flex|basis|grow|shrink|z|top|right|bottom|left|inset|opacity|overflow|object|aspect|ring|outline|fill|stroke|transition|duration|ease|delay|animate|transform|translate|scale|rotate|skew|origin|cursor|select|pointer-events|decoration|underline|no-underline|line-clamp|truncate|whitespace|break|align|list|divide|backdrop|blur|brightness|filter|sr-only|not-sr-only|container|columns|float|clear|box|table|visible|invisible|hidden|block|inline|contents|static|fixed|absolute|relative|sticky|italic|not-italic|uppercase|lowercase|capitalize|normal-case|antialiased|isolate|d|u|is|has|js)(?:-|$)',
  );
  const GENERIC_CLASSES = new Set(['clearfix', 'contextual-region', 'active', 'selected', 'open', 'show', 'visually-hidden', 'wrapper', 'inner', 'content', 'group', 'peer', 'dark', 'light']);
  const isUtility = (c) => /[:[\]/().!@#%]/.test(c) || UTILITY_RE.test(c) || /^-?(start|end)-\d/.test(c) || /-\d+(\.\d+)?$/.test(c);
  // css-in-js / scoped-style hashes: css-1a2b3c, sc-bdVaJa, jsx-123456, svelte-xyz12, bdVaJa, x7f3a
  const isGenerated = (c) =>
    /^(css|sc|jsx|svelte|emotion|astro|styled)-[\w-]{4,}$/i.test(c) ||
    /\d{5,}/.test(c) ||
    (c.length >= 5 && c.length <= 8 && /^[A-Za-z0-9]+$/.test(c) && ((c.slice(1).match(/[A-Z]/g) || []).length >= 2 || (/\d/.test(c) && /[a-z]/i.test(c))));
  const hashLike = (h) => /\d/.test(h) || (/[a-z]/.test(h) && /[A-Z]/.test(h));
  // CSS Modules: Next/CRA "Card_root__x7Yz1", css-loader "Card-module__root--3xT1a" / "…___3xT1a".
  function moduleSelector(c) {
    let m = c.match(/^([A-Za-z][\w-]*?_[A-Za-z][\w-]*?__)([\w-]{4,})$/);
    if (m && hashLike(m[2]) && !m[1].includes('--')) return `[class*="${m[1]}"]`;
    m = c.match(/^([A-Za-z][\w-]*?__[A-Za-z][\w-]*?(?:--|___))([\w-]{5,})$/);
    if (m && hashLike(m[2])) return `[class*="${m[1]}"]`;
    return null;
  }
  const attrSel = (name, v) => `[${name}="${String(v).replace(/["\\]/g, '\\$&')}"]`;
  const stableId = (id) => id && /^[A-Za-z][\w-]*$/.test(id) && !/\d{3,}/.test(id) && !/^(ember|react|radix|headlessui|mui|:r)/i.test(id);

  // Selectors that name the element's own component type (no ancestors), best first.
  function ownSelectors(el) {
    const out = [];
    const tag = el.tagName.toLowerCase();
    const dc = el.getAttribute('data-component');
    if (dc) out.push(attrSel('data-component', dc));
    const tid = el.getAttribute('data-testid');
    if (tid) out.push(attrSel('data-testid', tid));
    const classes = [...el.classList];
    const blocks = classes
      .filter((c) => !c.includes('__') && !c.includes('--') && !isUtility(c) && !isGenerated(c) && !GENERIC_CLASSES.has(c) && !moduleSelector(c))
      .map((c, i) => {
        let score = -i / 100; // keep source order among equals
        if (classes.some((x) => x.startsWith(`${c}--`))) score += 2; // has BEM modifiers: card card--wide
        try {
          if (el.querySelector(`[class*="${c}__"]`)) score += 2; // owns BEM elements: .card__title inside
        } catch (e) {
          /* odd class name */
        }
        return { c, score };
      })
      .sort((a, b) => b.score - a.score);
    for (const { c } of blocks) out.push(`.${CSS.escape(c)}`);
    if (tag.includes('-')) out.push(tag); // custom element
    for (const c of classes) {
      const m = moduleSelector(c);
      if (m) out.push(m);
    }
    for (const c of classes) if (c.includes('__') && !moduleSelector(c) && !isUtility(c) && !isGenerated(c)) out.push(`.${CSS.escape(c)}`);
    return out;
  }

  function selectorCandidates(el) {
    if (!el || el.nodeType !== 1) return [];
    const tag = el.tagName.toLowerCase();
    const list = ownSelectors(el);
    // tag + distinctive attribute, anchored to the nearest ancestor with a stable selector.
    let anchor = null;
    for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const own = ownSelectors(a)[0] || (stableId(a.id) ? `#${CSS.escape(a.id)}` : null);
      if (own) {
        anchor = own;
        break;
      }
    }
    const attrs = [];
    const role = el.getAttribute('role');
    if (role) attrs.push(`${tag}${attrSel('role', role)}`);
    const label = el.getAttribute('aria-label');
    if (label && label.length <= 60) attrs.push(`${tag}${attrSel('aria-label', label)}`);
    for (const t of attrs) list.push(anchor ? `${anchor} ${t}` : t);
    for (const t of attrs) if (anchor) list.push(t);
    if (anchor) list.push(`${anchor} ${tag}`);
    // Last resort: the tag with its first classes (even utilities), so the popup has something to edit.
    const cls = [...el.classList].filter((c) => !isGenerated(c)).slice(0, 2);
    list.push(tag + cls.map((c) => `.${CSS.escape(c)}`).join(''));
    const seen = new Set();
    return list.filter((sel) => {
      if (seen.has(sel)) return false;
      seen.add(sel);
      try {
        if (!el.matches(sel)) return false;
        return document.querySelectorAll(sel).length <= 200; // too broad to name one component type
      } catch (e) {
        return false;
      }
    });
  }

  const suggestSelector = (el) => selectorCandidates(el)[0] || (el?.tagName ? el.tagName.toLowerCase() : null);

  // How many elements a (mapping) selector matches on this page, and what the first one looks like.
  function testSelector(sel) {
    try {
      const list = [...queryAll(document, sel)].filter((el) => !el.closest(`#${OVERLAY_ID}`));
      return { count: list.length, sample: list[0] ? describe(list[0]) : null };
    } catch (e) {
      return { count: 0, sample: null, error: `Invalid selector: ${e.message}` };
    }
  }

  // ---------------------------------------------------------------- pick mode

  function instanceAt(target) {
    let best = null;
    for (const [id, inst] of state.instances) {
      if (inst.el.contains(target) && (!best || best.el.contains(inst.el))) best = { id, el: inst.el };
    }
    return best ? best.id : null;
  }

  // Anything but the page itself can be offered for mapping.
  const pickable = (t) => (t && t.nodeType === 1 && t !== document.documentElement && t !== document.body && !t.closest(`#${OVERLAY_ID}`) ? t : null);

  // What the popup needs to offer "map this element to a component".
  function unmatchedInfo(el) {
    const all = selectorCandidates(el);
    const r = el.getBoundingClientRect();
    return {
      selector: all[0] || el.tagName.toLowerCase(),
      candidates: all.slice(1, 5),
      tag: el.tagName.toLowerCase(),
      classes: [...el.classList],
      text: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60),
      rect: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), pageTop: Math.round(r.top + window.scrollY) },
    };
  }

  function onMove(e) {
    hoverId = instanceAt(e.target);
    hoverEl = hoverId ? null : pickable(e.target);
  }
  function onClick(e) {
    const id = instanceAt(e.target);
    if (!id) {
      const el = pickable(e.target);
      if (!el) return;
      e.preventDefault();
      e.stopPropagation();
      stopPick();
      state.unmatched = el;
      const info = unmatchedInfo(el);
      emit('pick-unmatched', info);
      try {
        chrome.runtime.sendMessage({ type: 'liveqa:pick-unmatched', ...info }).catch(() => {});
      } catch (err) {}
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    stopPick();
    highlight(id);
    emit('picked', { id });
    try {
      chrome.runtime.sendMessage({ type: 'liveqa:picked', id }).catch(() => {});
    } catch (e) {}
  }
  function onKey(e) {
    if (e.key === 'Escape') {
      stopPick();
      emit('pick-cancelled');
    }
  }
  function startPick() {
    if (state.picking) return true;
    state.picking = true;
    state.unmatched = null;
    state.selectedId = null;
    state.focus = null;
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    drawOverlay();
    return true;
  }
  function stopPick() {
    state.picking = false;
    hoverId = null;
    hoverEl = null;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    return true;
  }

  // ---------------------------------------------------------------- watch (auto re-scan)

  let changeTimer = null;
  function notifyChanged() {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      emit('changed');
      rescan();
    }, 700);
  }
  function watch(on) {
    state.watching = on;
    if (on && !state.observer) {
      // Ignore our own token probes so a scan never triggers another scan.
      const isProbe = (n) => n.nodeType === 1 && n.hasAttribute('data-live-qa-probe');
      state.observer = new MutationObserver((muts) => {
        const real = muts.some(
          (m) => m.type !== 'childList' || ![...m.addedNodes, ...m.removedNodes].every(isProbe),
        );
        if (real) notifyChanged();
      });
      state.observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
    } else if (!on && state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    return true;
  }

  function clear() {
    stopPick();
    watch(false);
    state.selectedId = null;
    state.focus = null;
    state.instances.clear();
    state.results = [];
    state.report = null;
    state.lastSpecs = null;
    state.listening = false;
    window.removeEventListener('resize', onResize);
    document.removeEventListener('keydown', onEsc, true);
    clearOverlay();
    // Leave the page exactly as we found it.
    freezeMotion(false);
    unmarkTargets();
    if (cqSheet) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== cqSheet);
      cqSheet = null;
      cqRules.clear();
    }
    state.stale = false;
    state.unmatched = null;
    deepOn = false;
    shadowCache = null;
    return true;
  }

  window.__liveQA = { scan, rescan, snapshot, highlight, focus, startPick, stopPick, watch, clear, on, setInsets, runAxe, focusA11y, markTargets, unmarkTargets, freezeMotion, stateGroups, runStateChecks, tokenDefinedAt, suggestSelector, selectorCandidates, testSelector };
})();
