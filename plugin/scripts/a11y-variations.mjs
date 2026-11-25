#!/usr/bin/env node
// Contrast table for a spec's a11y.variations (WCAG 2.x, AA).
// Usage: node a11y-variations.mjs <spec.json> [--fails]
import { readFileSync } from 'node:fs';

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node a11y-variations.mjs <spec.json> [--fails]');
  process.exit(2);
}
const spec = JSON.parse(readFileSync(file, 'utf8'));
const rgb = (h) => {
  h = h.replace('#', '');
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
};
const lum = (c) => {
  const f = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = c.map(f);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const ratio = (a, b) => {
  const [hi, lo] = [lum(rgb(a)), lum(rgb(b))].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const rows = (spec.a11y?.variations || []).map((v) => {
  const large = v.size >= 24 || (v.size >= 18.66 && v.weight >= 700);
  const need = large ? 3 : 4.5;
  const r = Math.round(ratio(v.fg, v.bg) * 100) / 100;
  return { ...v, ratio: r, need, status: r >= need ? 'pass' : r >= 3 ? 'large-only' : 'fail' };
});
const shown = flag === '--fails' ? rows.filter((r) => r.status !== 'pass') : rows;
const fails = rows.filter((r) => r.status !== 'pass').length;
console.log(`${spec.component}: ${rows.length} variations, ${fails} below AA`);
for (const r of shown) console.log(`  ${r.status.toUpperCase().padEnd(10)} ${String(r.ratio).padStart(5)}:1 (need ${r.need})  ${r.fg} on ${r.bg}  ${r.size}px/${r.weight}  ${r.label}`);
