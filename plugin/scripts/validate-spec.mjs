#!/usr/bin/env node
// Validates live-qa files against docs/spec-format.md (v1). No dependencies.
// Usage: node validate-spec.mjs [spec.json ...] [--project project.json] [--mappings mappings.json]
// Errors fail the run (exit 1); warnings (missing meta.generator/features, unknown fields) do not.
// Also exports validate(), detectFeatures(), validateProject(), validateMappings() for other scripts.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const EXPECT_KINDS = ['px', 'em', 'color', 'value', 'number', 'family', 'shadow', 'gradient'];
const CONFIDENCE = ['read', 'inferred', 'seeded'];
const LENGTH_RE = /^-?\d+(\.\d+)?(px|rem)$/;
const TOP_LEVEL = ['$schema', 'component', 'label', 'fingerprint', 'breakpoints', 'variants', 'parts', 'checks', 'tolerance', 'refs', 'source', 'meta', 'a11y'];
export const FEATURES = ['states', 'effects', 'gradients', 'text-case', 'per-side-borders', 'mixed-text', 'a11y', 'style-variants', 'container-max', 'fingerprint-match'];
const HEX_RE = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const SIDES = ['top', 'right', 'bottom', 'left'];

// Optional features a spec uses, detected from its content. `mixed-text` can't be detected (it
// lives in the Figma data) — callers keep it when already declared.
export function detectFeatures(spec) {
  const used = new Set();
  const checks = Array.isArray(spec.checks) ? spec.checks : [];
  const borders = new Map(); // part|when → { side: px }
  for (const c of checks) {
    const e = c.expect || {};
    if (c.when && c.when.state) used.add('states');
    if ('shadow' in e || ['box-shadow', 'text-shadow', 'backdrop-filter', 'filter'].includes(c.prop)) used.add('effects');
    if ('gradient' in e) used.add('gradients');
    if (['text-transform', 'font-variant-caps'].includes(c.prop)) used.add('text-case');
    const m = /^border-(top|right|bottom|left)-width$/.exec(c.prop || '');
    if (m) {
      const key = `${c.part}|${JSON.stringify(c.when || {})}`;
      if (!borders.has(key)) borders.set(key, {});
      borders.get(key)[m[1]] = e.px;
    }
  }
  for (const sides of borders.values()) {
    const vals = SIDES.map((s) => sides[s]);
    if (vals.some((v) => v === undefined) || new Set(vals).size > 1) used.add('per-side-borders');
  }
  if (spec.a11y) used.add('a11y');
  if (Object.values(spec.variants || {}).some((v) => v && (v.style || v.anyOf))) used.add('style-variants');
  if (Object.values(spec.breakpoints || {}).some((b) => b && b.container && b.max !== undefined)) used.add('container-max');
  const fp = spec.fingerprint;
  if (fp && typeof fp === 'object' && (fp.anyOf || fp.style)) used.add('fingerprint-match');
  return [...used];
}

function checkStyleMatch(st, at, parts, err) {
  if (!st || typeof st !== 'object') return err(`${at} must be an object {part?, prop, value|in|color}`);
  if (!st.prop || typeof st.prop !== 'string') err(`${at}.prop is required`);
  const kinds = ['value', 'in', 'color'].filter((k) => k in st);
  if (kinds.length !== 1) err(`${at} needs exactly one of value, in or color`);
  if ('in' in st && !(Array.isArray(st.in) && st.in.length)) err(`${at}.in must be a non-empty array`);
  if ('color' in st && !HEX_RE.test(st.color)) err(`${at}.color must be a hex colour`);
  if (st.part !== undefined && parts && !parts[st.part]) err(`${at}.part "${st.part}" is not defined in parts`);
}
const GENERATOR_RE = /^live-qa\/spec@\d+\.\d+\.\d+([-+][\w.]+)?$/;
const toPx = (len) => parseFloat(len) * (String(len).endsWith('rem') ? 16 : 1);

export function validate(spec) {
  const errors = [];
  const warnings = [];
  const err = (msg) => errors.push(msg);
  const warn = (msg) => warnings.push(msg);

  for (const k of Object.keys(spec)) if (!TOP_LEVEL.includes(k)) warn(`unknown top-level field "${k}" (ignored by older engines)`);

  if (spec.$schema !== 'live-qa/spec/v1') err('$schema must be "live-qa/spec/v1"');
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(spec.component || '')) err('component must be a kebab/snake-case id');

  const fp = spec.fingerprint;
  const isSel = (x) => typeof x === 'string' && x.trim() !== '';
  if (!fp || typeof fp !== 'object') err('fingerprint is required ({ root } and/or { anyOf })');
  else {
    if (fp.root !== undefined && !isSel(fp.root)) err('fingerprint.root must be a non-empty selector');
    if (fp.anyOf !== undefined && !(Array.isArray(fp.anyOf) && fp.anyOf.length && fp.anyOf.every(isSel))) err('fingerprint.anyOf must be a non-empty array of selectors');
    if (fp.root === undefined && fp.anyOf === undefined) err('fingerprint needs "root" and/or "anyOf"');
    if (fp.requires !== undefined && !(Array.isArray(fp.requires) && fp.requires.every(isSel))) err('fingerprint.requires must be an array of selectors');
    if (fp.style !== undefined) {
      if (!Array.isArray(fp.style) || !fp.style.length) err('fingerprint.style must be a non-empty array of {part?, prop, value|in|color}');
      else fp.style.forEach((st, i) => checkStyleMatch(st, `fingerprint.style[${i}]`, spec.parts || {}, err));
    }
    for (const k of Object.keys(fp)) if (!['root', 'anyOf', 'requires', 'style'].includes(k)) warn(`fingerprint: unknown field "${k}"`);
  }

  const bps = spec.breakpoints || {};
  const bpNames = Object.keys(bps);
  if (!bpNames.length) err('breakpoints must define at least one breakpoint');
  for (const [name, bp] of Object.entries(bps)) {
    const hasMedia = typeof bp.media === 'string';
    const hasContainer = typeof bp.container === 'string';
    if (hasMedia === hasContainer) err(`breakpoints.${name}: set exactly one of "media" or "container"`);
    if (hasContainer && !LENGTH_RE.test(bp.min || '')) err(`breakpoints.${name}.min must be a px/rem length`);
    if (hasContainer && bp.max !== undefined) {
      if (!LENGTH_RE.test(bp.max)) err(`breakpoints.${name}.max must be a px/rem length`);
      else if (LENGTH_RE.test(bp.min || '') && toPx(bp.max) <= toPx(bp.min)) err(`breakpoints.${name}.max must be larger than min`);
    }
    if (hasMedia && (bp.min !== undefined || bp.max !== undefined)) err(`breakpoints.${name}: min/max are for container breakpoints; put min-width/max-width in "media"`);
    if (hasMedia && !(bp.media === 'all' || /\((min|max)-width:\s*[\d.]+(px|rem|em)\)/.test(bp.media) || /^\(.+\)$/.test(bp.media.trim()))) err(`breakpoints.${name}.media must be "all" or a media query like "(min-width: 48rem)" / "(max-width: 47.99rem)"`);
  }

  const variants = spec.variants || {};
  for (const [name, v] of Object.entries(variants)) {
    if (v.match === undefined && v.style === undefined && !Array.isArray(v.anyOf)) err(`variants.${name} needs "match" (selector), "style", or "anyOf"`);
    if (v.match !== undefined && typeof v.match !== 'string') err(`variants.${name}.match must be a selector string`);
    for (const st of [].concat(v.style || [])) {
      if (!st.prop) err(`variants.${name}.style.prop is required`);
      if (!['value', 'in', 'color'].some((k) => k in st)) err(`variants.${name}.style needs value, in or color`);
    }
    if (v.anyOf !== undefined && !(Array.isArray(v.anyOf) && v.anyOf.length)) err(`variants.${name}.anyOf must be a non-empty array`);
  }

  const parts = spec.parts || {};
  if (!Object.keys(parts).length) err('parts must define at least one part');
  for (const [name, p] of Object.entries(parts)) {
    if (typeof p.selector !== 'string' || !p.selector) err(`parts.${name}.selector is required`);
  }

  if (!Array.isArray(spec.checks) || !spec.checks.length) err('checks must be a non-empty array');
  (spec.checks || []).forEach((c, i) => {
    const at = `checks[${i}]`;
    if (!parts[c.part]) err(`${at}.part "${c.part}" is not defined in parts`);
    if (typeof c.prop !== 'string' || c.prop !== c.prop.toLowerCase()) err(`${at}.prop must be a kebab-case CSS property`);
    const e = c.expect || {};
    const kinds = EXPECT_KINDS.filter((k) => k in e);
    if (kinds.length !== 1) err(`${at}.expect must have exactly one of ${EXPECT_KINDS.join(', ')} (token is optional extra)`);
    if ('token' in e && !String(e.token).startsWith('--')) err(`${at}.expect.token must start with --`);
    if ('prefer' in e && (e.prefer !== 'token' || !e.token)) err(`${at}.expect.prefer must be "token" and requires expect.token`);
    if ('shadow' in e && !(e.shadow === 'none' || (Array.isArray(e.shadow) && e.shadow.every((l) => typeof l.x === 'number' && typeof l.y === 'number' && typeof l.blur === 'number' && typeof l.color === 'string')))) err(`${at}.expect.shadow must be "none" or [{x, y, blur, spread?, color, inset?}]`);
    if ('gradient' in e && !(e.gradient && Array.isArray(e.gradient.stops) && e.gradient.stops.every((st) => typeof st.color === 'string' && typeof st.pos === 'number'))) err(`${at}.expect.gradient must be {type?, angle?, stops: [{color, pos}]}`);
    if ('color' in e && !HEX_RE.test(e.color)) err(`${at}.expect.color must be a hex colour`);
    const w = c.when || {};
    for (const bp of [].concat(w.breakpoint || [])) if (!bps[bp]) err(`${at}.when.breakpoint "${bp}" is not defined`);
    for (const v of [].concat(w.variant || [], w.not_variant || [])) if (!variants[v]) err(`${at}.when variant "${v}" is not defined`);
    if (w.state && !['hover', 'focus', 'focus-visible', 'focus-within', 'active'].includes(w.state)) err(`${at}.when.state must be hover, focus, focus-visible, focus-within or active`);
    if (w.on && !parts[w.on]) err(`${at}.when.on "${w.on}" is not defined in parts`);
    if (w.on && !w.state) err(`${at}.when.on needs when.state`);
    if (c.confidence && !CONFIDENCE.includes(c.confidence)) err(`${at}.confidence must be one of ${CONFIDENCE.join(', ')}`);
  });

  if (spec.a11y !== undefined) {
    const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
    if (spec.a11y.variations && !Array.isArray(spec.a11y.variations)) err('a11y.variations must be an array');
    (spec.a11y.variations || []).forEach((v, i) => {
      const at = `a11y.variations[${i}]`;
      if (!v.label) err(`${at}.label is required`);
      if (!HEX.test(v.fg || '')) err(`${at}.fg must be an opaque hex colour`);
      if (!HEX.test(v.bg || '')) err(`${at}.bg must be an opaque hex colour`);
      if (!(v.size > 0)) err(`${at}.size must be a number (px)`);
      if (!(v.weight > 0)) err(`${at}.weight must be a number`);
      if (v.part && !parts[v.part]) err(`${at}.part "${v.part}" is not defined in parts`);
    });
  }

  const meta = spec.meta || {};
  if (!meta.generated) err('meta.generated is required');
  if (meta.generator === undefined) warn('meta.generator missing — expected "live-qa/spec@<plugin version>"');
  else if (typeof meta.generator !== 'string') err('meta.generator must be a string');
  else if (!GENERATOR_RE.test(meta.generator)) warn(`meta.generator "${meta.generator}" has no version — expected "live-qa/spec@<plugin version>"`);
  if (meta.features === undefined) warn('meta.features missing — list the features this spec uses, e.g. ["states", "effects"]');
  else if (!Array.isArray(meta.features) || !meta.features.every((f) => typeof f === 'string')) err('meta.features must be an array of strings');
  else {
    for (const f of meta.features) if (!FEATURES.includes(f)) warn(`meta.features: unknown feature "${f}" (known: ${FEATURES.join(', ')})`);
    for (const f of detectFeatures(spec)) if (!meta.features.includes(f)) warn(`meta.features should include "${f}" (the spec uses it)`);
  }
  return { errors, warnings };
}


// ------------------------------------------------------------------ project.json / mappings.json

export const SITE_RE = /^(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+(:\d{1,5})?(\/[^\s?#]*)?$/i;
const PROJECT_FIELDS = ['$schema', 'name', 'root', 'repo', 'repo_path', 'framework', 'components', 'tokens', 'tokens_mode', 'token_map',
  'breakpoints', 'containers', 'desktop_min', 'deep_scan', 'sites', 'figma', 'sources', 'a11y_ignore', 'created', 'updated'];
const SOURCE_KEYS = ['components_dir', 'registry', 'spec_docs', 'screenshots'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

export function validateProject(p) {
  const errors = [];
  const warnings = [];
  const err = (m) => errors.push(m);
  const warn = (m) => warnings.push(m);
  const strArr = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x);
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { errors: ['project.json must be an object'], warnings };
  for (const k of Object.keys(p)) if (!PROJECT_FIELDS.includes(k)) warn(`unknown field "${k}" (kept, ignored)`);
  if (p.$schema !== 'live-qa/project/v1') err('$schema must be "live-qa/project/v1"');
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(p.name || '')) err('name is required (folder-safe id)');
  if (p.root !== undefined && typeof p.root !== 'string') err('root must be a path string (per-machine hint)');
  if (p.repo !== undefined && (typeof p.repo !== 'string' || !p.repo)) err('repo must be a git remote URL string');
  if (p.repo_path !== undefined && typeof p.repo_path !== 'string') err('repo_path must be a path relative to the repo root');
  if (p.root === undefined && p.repo === undefined) warn('neither root nor repo set — find-project cannot match this project automatically');
  if (p.components !== undefined && !strArr(p.components)) err('components must be an array of relative dirs');
  if (p.tokens !== undefined && !(Array.isArray(p.tokens) && p.tokens.every((x) => typeof x === 'string'))) err('tokens must be an array of relative file paths');
  if (p.tokens_mode === undefined) warn('tokens_mode missing — re-run /live-qa:init ("css-vars" or "none")');
  else if (!['css-vars', 'none'].includes(p.tokens_mode)) err('tokens_mode must be "css-vars" or "none"');
  if (p.token_map !== undefined) {
    if (!p.token_map || typeof p.token_map !== 'object' || Array.isArray(p.token_map)) err('token_map must be an object { "<figma variable name>": "--css-var" }');
    else for (const [k, v] of Object.entries(p.token_map)) if (typeof v !== 'string' || !v.startsWith('--')) err(`token_map["${k}"] must be a CSS custom property name starting with --`);
    if (p.tokens_mode === 'none') warn('token_map is ignored with tokens_mode "none"');
  }
  for (const key of ['breakpoints', 'containers']) {
    if (p[key] === undefined) continue;
    if (!p[key] || typeof p[key] !== 'object' || Array.isArray(p[key])) { err(`${key} must be an object { name: length }`); continue; }
    for (const [n, v] of Object.entries(p[key])) if (!LENGTH_RE.test(v)) err(`${key}.${n} must be a px/rem length`);
  }
  if (p.desktop_min !== undefined && !LENGTH_RE.test(p.desktop_min)) err('desktop_min must be a px/rem length (e.g. "64rem")');
  if (p.deep_scan !== undefined && typeof p.deep_scan !== 'boolean') err('deep_scan must be true or false');
  if (!Array.isArray(p.sites) || !p.sites.length) err('sites must be a non-empty array of host patterns');
  else p.sites.forEach((s, i) => {
    if (typeof s !== 'string') return err(`sites[${i}] must be a string`);
    if (/^[a-z]+:\/\//i.test(s)) err(`sites[${i}] "${s}": drop the scheme (host[:port][/path] only)`);
    else if (!SITE_RE.test(s)) err(`sites[${i}] "${s}" must look like host, *.host, host:port or host/path/*`);
  });
  if (p.figma !== undefined && p.figma.file_keys !== undefined && !strArr(p.figma.file_keys)) err('figma.file_keys must be an array of strings');
  if (p.sources !== undefined && p.sources !== null) {
    const list = Array.isArray(p.sources) ? p.sources : [p.sources];
    if (Array.isArray(p.sources) && !p.sources.length) err('sources array must not be empty (omit it instead)');
    list.forEach((src, i) => {
      const at = Array.isArray(p.sources) ? `sources[${i}]` : 'sources';
      if (!src || typeof src !== 'object' || Array.isArray(src)) return err(`${at} must be an object {components_dir?, registry?, spec_docs?, screenshots?}`);
      for (const [k, v] of Object.entries(src)) {
        if (!SOURCE_KEYS.includes(k)) warn(`${at}: unknown key "${k}"`);
        else if (v !== null && typeof v !== 'string') err(`${at}.${k} must be a relative path or null`);
      }
      if (Array.isArray(p.sources) && p.sources.length > 1 && !src.components_dir) err(`${at}.components_dir is required when there are several sources`);
    });
  }
  if (p.a11y_ignore !== undefined && !strArr(p.a11y_ignore)) err('a11y_ignore must be an array of selectors');
  if (p.created !== undefined && !DATE_RE.test(p.created)) err('created must be a date (YYYY-MM-DD)');
  return { errors, warnings };
}

export function validateMappings(list, specNames) {
  const errors = [];
  const warnings = [];
  const err = (m) => errors.push(m);
  const warn = (m) => warnings.push(m);
  if (!Array.isArray(list)) return { errors: ['mappings.json must be an array'], warnings };
  const seen = new Set();
  list.forEach((m, i) => {
    const at = `[${i}]`;
    if (!m || typeof m !== 'object') return err(`${at} must be an object {component, selector, site?, created, updated, removed?}`);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(m.component || '')) err(`${at}.component must be a spec component id`);
    if (typeof m.selector !== 'string' || !m.selector.trim()) err(`${at}.selector is required`);
    if (m.site !== undefined && m.site !== null && (typeof m.site !== 'string' || !SITE_RE.test(m.site))) err(`${at}.site must be a host pattern like the project's sites`);
    for (const k of ['created', 'updated']) if (!DATE_RE.test(m[k] || '')) err(`${at}.${k} must be an ISO date/time`);
    if (m.removed !== undefined && typeof m.removed !== 'boolean' && !DATE_RE.test(String(m.removed))) err(`${at}.removed must be true/false or an ISO date/time`);
    for (const k of Object.keys(m)) if (!['component', 'selector', 'site', 'created', 'updated', 'removed'].includes(k)) warn(`${at}: unknown field "${k}"`);
    const key = `${m.component}|${m.selector}|${m.site || ''}`;
    if (seen.has(key)) warn(`${at}: duplicate mapping ${key}`);
    seen.add(key);
    if (specNames && m.component && !m.removed && !specNames.has(m.component)) warn(`${at}: no spec "${m.component}" among the specs passed`);
  });
  return { errors, warnings };
}

// ------------------------------------------------------------------ CLI

function main(argv) {
  const specs = [];
  const projects = [];
  const mappings = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--project') projects.push(argv[++i]);
    else if (argv[i] === '--mappings') mappings.push(argv[++i]);
    else specs.push(argv[i]);
  }
  if ((!specs.length && !projects.length && !mappings.length) || [...projects, ...mappings].some((f) => !f)) {
    console.error('Usage: node validate-spec.mjs [spec.json ...] [--project project.json] [--mappings mappings.json]');
    return 2;
  }
  let failed = false;
  const load = (file) => {
    try {
      return { data: JSON.parse(readFileSync(file, 'utf8')) };
    } catch (e) {
      console.log(`FAIL ${file}\n  - cannot parse JSON: ${e.message}`);
      failed = true;
      return null;
    }
  };
  const report = (file, { errors, warnings }, okText) => {
    if (errors.length) {
      failed = true;
      console.log(`FAIL ${file}`);
      errors.forEach((m) => console.log(`  - ${m}`));
    } else {
      console.log(`OK   ${file}${okText ? ` (${okText()}${warnings.length ? `, ${warnings.length} warning${warnings.length > 1 ? 's' : ''}` : ''})` : warnings.length ? ` (${warnings.length} warning${warnings.length > 1 ? 's' : ''})` : ''}`);
    }
    warnings.forEach((m) => console.log(`  ! ${m}`));
  };
  const specNames = new Set();
  for (const file of specs) {
    const r = load(file);
    if (!r) continue;
    const spec = r.data;
    if (spec && spec.component) specNames.add(spec.component);
    report(file, validate(spec), () => `${spec.checks.length} checks, ${Object.keys(spec.parts).length} parts`);
  }
  for (const file of projects) {
    const r = load(file);
    if (r) report(file, validateProject(r.data));
  }
  for (const file of mappings) {
    const r = load(file);
    if (r) report(file, validateMappings(r.data, specs.length ? specNames : null), () => `${Array.isArray(r.data) ? r.data.length : 0} mappings`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
