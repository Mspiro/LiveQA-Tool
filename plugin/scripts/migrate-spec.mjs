#!/usr/bin/env node
// Upgrades live-qa specs in place without touching their design values: stamps meta.generator with
// the installed plugin version, sets meta.features from the spec content (same detection as
// validate-spec), and converts legacy shapes. Dry run by default — prints what would change.
// Usage: node migrate-spec.mjs <spec.json ...> [--write] [--backup-dir <dir>]
//   --write       save changes; the original is first copied to <project>/specs-backup/
//                 (i.e. <spec dir>/../specs-backup/, or --backup-dir)
// Exit: 0 ok (changed or not), 1 a spec is invalid after migration (not written), 2 usage.

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, detectFeatures } from './validate-spec.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(readFileSync(join(here, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version;
const GENERATOR = `live-qa/spec@${version}`;

const args = process.argv.slice(2);
const write = args.includes('--write');
const bi = args.indexOf('--backup-dir');
const backupDirArg = bi >= 0 ? args[bi + 1] : null;
const files = args.filter((a, i) => !a.startsWith('--') && (bi < 0 || i !== bi + 1));
if (!files.length || (bi >= 0 && !backupDirArg)) {
  console.error('Usage: node migrate-spec.mjs <spec.json ...> [--write] [--backup-dir <dir>]');
  process.exit(2);
}

const today = () => new Date().toISOString().slice(0, 10);
const cmpVer = (a, b) => {
  const pa = a.split(/[.+-]/).map(Number);
  const pb = b.split(/[.+-]/).map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
};

// Legacy shapes → current v1 shapes. Returns human-readable change lines.
function convertLegacy(spec) {
  const changes = [];
  if (typeof spec.fingerprint === 'string') {
    spec.fingerprint = { root: spec.fingerprint };
    changes.push('fingerprint "<selector>" → { root }');
  }
  if (spec.fingerprint && typeof spec.fingerprint.requires === 'string') {
    spec.fingerprint.requires = [spec.fingerprint.requires];
    changes.push('fingerprint.requires string → array');
  }
  if (spec.fingerprint && Array.isArray(spec.fingerprint.style) === false && spec.fingerprint.style && typeof spec.fingerprint.style === 'object') {
    spec.fingerprint.style = [spec.fingerprint.style];
    changes.push('fingerprint.style object → array');
  }
  if (!spec.$schema) {
    spec.$schema = 'live-qa/spec/v1';
    changes.push('$schema added');
  }
  let renamed = 0;
  for (const c of Array.isArray(spec.checks) ? spec.checks : []) {
    const w = c.when;
    if (!w) continue;
    for (const [from, to] of [['breakpoints', 'breakpoint'], ['variants', 'variant'], ['not_variants', 'not_variant']]) {
      if (w[from] !== undefined && w[to] === undefined) {
        w[to] = w[from];
        delete w[from];
        renamed += 1;
      }
    }
  }
  if (renamed) changes.push(`${renamed} when.<plural> key(s) → singular (breakpoint/variant/not_variant)`);
  if (!spec.meta || typeof spec.meta !== 'object') {
    spec.meta = { generated: today() };
    changes.push('meta added');
  }
  return changes;
}

let failed = false;
for (const file of files) {
  let raw;
  let spec;
  try {
    raw = readFileSync(file, 'utf8');
    spec = JSON.parse(raw);
  } catch (e) {
    console.log(`FAIL ${file}\n  - cannot read JSON: ${e.message}`);
    failed = true;
    continue;
  }
  const changes = convertLegacy(spec);
  const legacy = changes.length;
  const meta = spec.meta;
  if (!meta.generated) {
    meta.generated = today();
    changes.push(`meta.generated missing → ${meta.generated}`);
  }

  const old = meta.generator;
  const oldVer = /@(\d+\.\d+\.\d+)/.exec(old || '')?.[1];
  if (!oldVer || cmpVer(oldVer, version) < 0) {
    meta.generator = GENERATOR;
    meta.migrated = { from: old ?? null, date: today() };
    changes.push(`meta.generator ${old === undefined ? '(missing)' : JSON.stringify(old)} → "${GENERATOR}" (meta.migrated records the original)`);
  } else if (cmpVer(oldVer, version) > 0) {
    changes.push(`note: spec written by a newer plugin (${oldVer} > ${version}) — generator left as is`);
  }

  const declared = Array.isArray(meta.features) ? meta.features : [];
  const detected = detectFeatures(spec);
  const features = [...new Set([...declared, ...detected])].sort();
  const added = features.filter((f) => !declared.includes(f));
  if (!Array.isArray(meta.features) || added.length) {
    meta.features = features;
    changes.push(declared.length ? `meta.features + ${added.join(', ')}` : `meta.features = [${features.join(', ')}]`);
  }
  const undetected = declared.filter((f) => !detected.includes(f) && f !== 'mixed-text');
  if (undetected.length) changes.push(`note: declared but not found in content (kept): ${undetected.join(', ')}`);

  const { errors } = validate(spec);
  const real = changes.filter((c) => !c.startsWith('note:'));
  if (errors.length) {
    failed = true;
    console.log(`FAIL ${file} — invalid after migration, not written:`);
    errors.forEach((m) => console.log(`  - ${m}`));
    continue;
  }
  if (!real.length) {
    console.log(`SAME ${file} (already ${meta.generator})`);
    changes.forEach((c) => console.log(`  ${c}`));
    continue;
  }
  console.log(`${write ? 'SAVE' : 'DIFF'} ${file}`);
  changes.forEach((c) => console.log(`  ${c.startsWith('note:') ? '' : '~ '}${c}`));
  console.log(legacy ? '  design values unchanged; shapes converted as listed' : `  checks, parts, variants, breakpoints: unchanged (${spec.checks.length} checks)`);
  if (write) {
    const backupDir = resolve(backupDirArg || join(dirname(resolve(file)), '..', 'specs-backup'));
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    let target = join(backupDir, `${basename(file, '.json')}.${stamp}.json`);
    for (let n = 1; existsSync(target); n++) target = join(backupDir, `${basename(file, '.json')}.${stamp}-${n}.json`);
    copyFileSync(file, target);
    writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`);
    console.log(`  backup: ${target}`);
  }
}
if (!write && !failed) console.log('Dry run — add --write to save (originals go to specs-backup/).');
process.exit(failed ? 1 : 0);
