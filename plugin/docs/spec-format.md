# live-qa spec format (v1)

A spec is the "answer key" for one component. The live-qa Chrome extension reads it,
finds the component on any page, and compares computed styles against it.

Location: `~/.live-qa/projects/<project>/specs/<component>.json`

Specs never live inside the project repo.

---

## Top-level shape

```json
{
  "$schema": "live-qa/spec/v1",
  "component": "quotes",
  "label": "Quotes",
  "fingerprint": { "root": ".quotes", "requires": [".quotes__row"] },
  "breakpoints": { ... },
  "variants": { ... },
  "parts": { ... },
  "checks": [ ... ],
  "tolerance": { "px": 1, "color": 2.5 },
  "refs": { "desktop": "refs/quotes--desktop.png" },
  "source": { ... },
  "meta": { ... }
}
```

| Field | Required | Purpose |
|---|---|---|
| `component` | yes | Kebab-case id; also the filename |
| `label` | no | Human name for the side panel |
| `fingerprint` | yes | How to find instances on a page (see below) |
| `breakpoints` | yes | Named layout states and how the page decides which is active |
| `variants` | no | Named variants detected from classes/attributes on the root |
| `parts` | yes | Named inner elements, as CSS selectors relative to the root |
| `checks` | yes | Flat list of expected property values |
| `tolerance` | no | Override default comparison tolerances |
| `refs` | no | Figma reference images per breakpoint (paths relative to the project folder) |
| `source` | no | Where the component code lives (used later by `/live-qa:fix`) |
| `meta` | yes | Provenance: where values came from, dates, notes |

---

## fingerprint

```json
{ "root": ".quotes", "requires": [".quotes__row", ".quotes__content"] }
```

| Field | Required | Meaning |
|---|---|---|
| `root` | `root` and/or `anyOf` | CSS selector matching the component's outermost element |
| `anyOf` | `root` and/or `anyOf` | Alternative root selectors — an element matching any one is a candidate. For hashed class names (`[class*="Card_root__"]`), `[data-component="card"]`, `[data-testid="card"]`, a custom element tag |
| `requires` | no | Selectors that must exist *inside* a candidate. Filters out false positives |
| `style` | no | `[{ part?, prop, value \| in \| color }]` — computed values every candidate must have (all entries must hold). `part` is a key from `parts` (default: the root). For utility-only markup with no component class |

With both `root` and `anyOf`, an element matching either is a candidate. `requires` and `style`
then filter the candidates.

```json
"fingerprint": {
  "anyOf": ["[class*='Card_root__']", "[data-component='card']"],
  "requires": ["h3"],
  "style": [{ "prop": "display", "value": "flex" },
            { "part": "media", "prop": "border-top-left-radius", "value": "16px" },
            { "prop": "background-color", "color": "#F5F5F5" }]
}
```

`style` matches like variant `style`: `value` (exact computed keyword/length), `in` (any of),
`color` (hex, ΔE tolerance).

- Prefer, in order: a class the component owns → a stable attribute the project already outputs →
  a class-prefix selector for hashed names → structure + `style`. See `frameworks.md`.
- Never rely on Twig debug comments, data attributes the project doesn't already output, build
  hashes (`data-v-*`, `svelte-*`, `astro-*`, `sc-*`, `css-*`), or anything environment-specific.
  The fingerprint must work on local, staging and production.
- When nothing stable exists, the user maps instances in the extension (**Pick → Map this
  element**); see `mappings.json` below. Declare feature `fingerprint-match` when `anyOf` or
  `style` is used (older engines only read `root`).

---

## breakpoints

Each breakpoint is a named layout state. The extension sorts them by threshold (smallest →
largest) and picks the largest one whose condition matches. Key order in the JSON doesn't matter.

Viewport-based (media queries):
```json
"breakpoints": {
  "mobile":  { "media": "all" },
  "desktop": { "media": "(min-width: 768px)" }
}
```
`max-width` is allowed for desktop-first code (`"(max-width: 47.99rem)"`); the engine orders ranges
by their thresholds, so mixing min- and max-width queries works.

Container-based (container queries — the size of an element, not the window):
```json
"breakpoints": {
  "mobile":  { "container": "root", "min": "0px" },
  "desktop": { "container": "root", "min": "28rem" }
}
```
- `container` — `"root"` or a part name, or a selector relative to the root. The engine measures that element's content-box inline size.
- `min` — length (`px` or `rem`).
- `max` (optional) — upper bound (`px` or `rem`, larger than `min`) for code that uses max-width
  container queries (Tailwind `@max-md:`). Omit it for plain min-width ranges.

**Read the code to decide which kind applies.** Figma frames are named "Desktop"/"Mobile",
but the code decides *how* the switch happens (Tailwind `md:` = media; `@md:` = container).

---

## variants

```json
"variants": {
  "quote":       { "match": ".quotes--quote" },
  "cta":         { "match": ".quotes--cta" },
  "image-right": { "match": ".quotes--image-right" }
}
```
`match` is tested with `root.matches(selector)`. Several variants can be active at once.

Prefer **`style`** when the only marker is a utility class (e.g. `lg:flex-row`, `bg-(--bg-card-mauve)`),
so renaming classes doesn't break detection. It matches on a computed value; combine with `match`
if needed (both must hold):
Use `anyOf` when a variant has several forms (any one matching activates it):
```json
"right": { "anyOf": [ { "style": { "part": "inner", "prop": "flex-direction", "value": "row-reverse" } },
                      { "style": { "part": "inner", "prop": "align-items", "value": "flex-end" } } ] }
```

```json
"horizontal": { "style": { "part": "inner", "prop": "flex-direction", "in": ["row", "row-reverse"] } },
"mauve":      { "style": { "prop": "background-color", "color": "#A54657" } }
```

---

## parts

```json
"parts": {
  "row":    { "selector": ".quotes__row" },
  "image":  { "selector": ".quotes__image", "optional": true },
  "text":   { "selector": ".quotes__text" }
}
```
- Selector is relative to the root (`root.querySelector`). Use `":scope"` for the root itself.
- `optional: true` — missing part is reported as "n/a", not a failure (e.g. no image, no CTA).
- Selectors must not leak into nested components: prefer BEM classes owned by this component.
- `figma` (optional) — Figma node id the part came from.

---

## checks

A flat list. Each check is one CSS property on one part, optionally limited to a breakpoint
and/or variants.

```json
{ "part": "content", "prop": "row-gap", "expect": { "token": "--spacing-3", "px": 12 },
  "when": { "breakpoint": "mobile" }, "confidence": "read" }
```

| Field | Required | Meaning |
|---|---|---|
| `part` | yes | Key from `parts` |
| `prop` | yes | CSS property name in kebab-case, as `getComputedStyle` understands it |
| `expect` | yes | Expected value (see below) |
| `when.breakpoint` | no | Only check at this breakpoint (string or array) |
| `when.variant` | no | Only when this variant is active (string or array — all must match) |
| `when.not_variant` | no | Only when this variant is NOT active |
| `when.state` | no | Interaction state: `hover`, `focus`, `focus-visible`, `focus-within`, `active`. Checked only when the extension forces that state (Design tab → "Check states"); normal scans skip it |
| `when.on` | no | Part that receives the state (default: the check's own part), e.g. hover the button, check its label |
| `confidence` | no | `read` (default), `seeded` (from an earlier Figma extraction, e.g. a spec doc), `inferred` (reasoned, not read) — only `inferred` failures are downgraded to warnings |
| `note` | no | Short human note shown in the panel |

State example — the CTA turns gold with black text on hover:
```json
{ "part": "cta", "prop": "background-color", "expect": { "token": "--color-gold-bright", "color": "#ffbe00" }, "when": { "variant": "cta", "state": "hover" } },
{ "part": "cta-label", "prop": "color", "expect": { "color": "#000000" }, "when": { "variant": "cta", "state": "hover", "on": "cta" } }
```

### expect — value kinds

| Kind | Example | Use for |
|---|---|---|
| Length | `{ "token": "--spacing-6", "px": 24 }` | padding, gap, font-size, width, height, radius |
| Length (em) | `{ "em": 1.4 }` | line-height / letter-spacing relative to the element's font size |
| Color | `{ "token": "--color-black-100", "color": "#000000" }` | color, background-color, border-*-color |
| Keyword | `{ "value": "flex" }` | display, flex-direction, font-style, text-transform, font-variant-caps, `line-height: normal`, … |
| Number | `{ "number": 500 }` | font-weight, opacity, z-index |
| Font family | `{ "family": "DIN 2014" }` | font-family (compares the first family, also verifies the font actually loaded) |
| Shadow | `{ "shadow": [{ "x": 0, "y": 4, "blur": 16, "spread": 0, "color": "rgba(255,190,0,0.15)" }] }` or `{ "shadow": "none" }` | box-shadow, text-shadow (each layer compared: offsets/blur/spread ±1px, colour ΔE + alpha; order-insensitive) |
| Gradient | `{ "gradient": { "type": "linear", "angle": 137, "stops": [{ "color": "rgba(0,0,0,0.06)", "pos": 14 }, { "color": "rgba(0,0,0,0.03)", "pos": 92 }] } }` | background-image (angle ±2°, stop positions ±2%, stop colours) |

Backdrop blur and other filters compare as keywords: `{ "prop": "backdrop-filter", "expect": { "value": "blur(8px)" } }`.
Icon colours: icons drawn with `currentColor` are checked with `color` (or `fill` for SVGs that set it).

- When `token` is present the extension resolves it **on the live page, inside the component**
  (so locally overridden custom properties are respected). `px` / `color` is the fallback and the
  value shown if the token is missing.
- `"prefer": "token"` — use the token's live value as the expected value (the px/color is only a
  fallback). Use this for values chosen by an editor/prop at runtime, e.g. an accent colour set via
  an inline custom property (`--quotes-accent`). Without it, the design value is the truth and a
  token that resolves differently is reported.
- Only check sizes the designer fixed. Never check widths/heights of content-driven boxes.
- Line-height: prefer `em` (Figma gives %) — the engine multiplies by the element's computed font-size.
  Figma "Auto" line-height → `{ "value": "normal" }`.
- `token` only when the project uses CSS custom properties as design tokens
  (`project.json` → `tokens_mode: "css-vars"`). With `tokens_mode: "none"` omit `token` entirely —
  never invent token names.
- Unknown expect kinds and unknown `when` keys are shown as **n/a — "Unsupported check type —
  update the live-qa extension"**, never as a pass (see Versioning).

---

## a11y (optional)

Accessibility data for **every combination the component can produce**, not just what a page
shows today. The extension shows these as "Possible variations" in the Accessibility tab; the live
page checks (contrast against the real background, target size, alt text, names, headings, axe-core)
need nothing in the spec.

```json
"a11y": {
  "variations": [
    { "label": "Author · accent yellow", "part": "author", "fg": "#FFC02E", "bg": "#FFFFFF",
      "size": 16, "weight": 500, "source": "code: accent_color 'yellow'", "context": "on a white section" }
  ],
  "notes": ["Section background comes from the page; checked against white and the teal section colour."]
}
```

| Field | Required | Meaning |
|---|---|---|
| `label` | yes | Human description of the combination |
| `fg`, `bg` | yes | Hex colours (`bg` must be opaque; composite semi-transparent layers first) |
| `size`, `weight` | yes | Text size in px and font weight — decide normal (4.5:1) vs large (3:1) text |
| `part` | no | Part the text belongs to |
| `source` | no | Where the combination comes from (Figma variant, code option, token) |
| `context` | no | Assumption about surroundings (e.g. which page/section background) |

Large text = at least 24px, or at least 18.66px and weight ≥ 700 (WCAG). One entry per distinct
pair; don't list the same pair twice for different breakpoints unless the size changes the verdict.

---

## tolerance

Defaults: `{ "px": 1, "color": 2.5, "letterSpacing": 0.01, "angle": 2, "stop": 2 }` — px allowed
for lengths; ΔE (CIE76) for colours; letter-spacing in **em** (relative to the font size, so 0.04em
is caught at any size); gradient angle in degrees and stop positions in %.

---

## source

```json
"source": {
  "framework": "drupal-sdc",
  "id": "undco_theme:quotes",
  "files": ["web/themes/custom/undco_theme/components/molecules/quotes/quotes.twig",
            "web/themes/custom/undco_theme/components/molecules/quotes/quotes.css"]
}
```
Paths relative to the project root in `project.json`.

---

## meta

```json
"meta": {
  "generated": "2026-09-24",
  "generator": "live-qa/spec@0.3.0",
  "features": ["states", "effects", "a11y"],
  "figma": { "file_key": "ozv1BBqlfrPP1ph3WCxrQe", "nodes": ["4566:1605"], "fetched": null },
  "seeded_from": "web/themes/custom/undco_theme/docs/components/quotes.md",
  "notes": ["Figma raw fill for quote text is #000000"]
}
```

| Field | Required | Meaning |
|---|---|---|
| `generated` | yes | Date written (`YYYY-MM-DD`) |
| `generator` | recommended | `live-qa/spec@<plugin version>` (from `plugin/.claude-plugin/plugin.json`) |
| `migrated` | no | `{ from, date }` — set by `migrate-spec.mjs` when it restamped `generator` without regenerating (`from` = the old generator, or null) |
| `features` | recommended | Optional features this spec uses (see below) |
| `figma` | no | `file_key`, `nodes`, `fetched` date |
| `seeded_from` | no | Spec doc the seeded values came from |
| `notes` | no | Gaps, Figma-vs-DOM mismatches, assumptions |

---

## Versioning & compatibility

- `$schema` stays `"live-qa/spec/v1"`. New features are **additive** within v1 (new expect kinds,
  new `when` keys, new optional fields); a breaking change would be v2.
- Engines must show an unknown expect kind or unknown `when` key as **n/a** ("Unsupported check
  type — update the live-qa extension"), **never as a pass**. Unknown top-level fields are ignored.
- Specs record which generator wrote them and which optional features they use:
  `meta.generator: "live-qa/spec@<plugin version>"`, `meta.features: [...]`.

| Feature | Declare when the spec has |
|---|---|
| `states` | checks with `when.state` |
| `effects` | shadows (`box-shadow`, `text-shadow`) or filters (`backdrop-filter`, `filter`) |
| `gradients` | `expect.gradient` checks |
| `text-case` | `text-transform` / `font-variant-caps` checks from Figma text case |
| `per-side-borders` | per-side `border-*-width` checks from Figma per-side strokes |
| `mixed-text` | parts whose Figma text has mixed style ranges (dominant style checked) |
| `a11y` | an `a11y` block |
| `style-variants` | variants detected with `style` / `anyOf` |
| `container-max` | container breakpoints with `max` |
| `fingerprint-match` | `fingerprint.anyOf` or `fingerprint.style` |

- All features except `mixed-text` are detected from the spec content (`detectFeatures()` in
  `validate-spec.mjs`); `mixed-text` comes from the Figma data and is kept when declared.
- `/qa` with no arguments lists specs whose `generator` is older than the installed plugin, or that
  lack features the Figma data supports (e.g. Figma has hover variants but no `states`). It
  suggests `migrate-spec.mjs` for stamp-only upgrades and `/qa <name>` when the Figma data supports
  missing features.
- `scripts/migrate-spec.mjs <spec.json …> [--write]` upgrades specs non-destructively: stamps
  `meta.generator` (+ `meta.migrated`), sets `meta.features` from the content, converts legacy
  shapes (`fingerprint: "<selector>"`, plural `when` keys). Dry run by default; `--write` copies
  each original to `<project>/specs-backup/<name>.<timestamp>.json` first. Design values are never changed.
- `validate-spec.mjs` warns (does not fail) on a missing `generator` / `features` and on unknown
  top-level fields.

---

## project.json

`~/.live-qa/projects/<project>/project.json` — written by `/live-qa:init`; one per project (a
monorepo or repo with several themes/apps may have several, each named after its theme/app dir).

| Field | Required | Meaning |
|---|---|---|
| `$schema` | yes | `"live-qa/project/v1"` |
| `name` | yes | Project id = folder name under `~/.live-qa/projects/` |
| `root` | recommended | Absolute project root **on this machine** — a hint only; `find-project.mjs` updates it when the project is found by `repo` in another clone |
| `repo` | recommended | `git remote get-url origin` — how other clones/machines find the project |
| `repo_path` | no | Project root relative to the repo root (monorepos: `apps/web`, `web/themes/custom/acme`); default `.` |
| `framework` | yes | `drupal-sdc`, `drupal-twig`, `react`, `next`, `vue`, `nuxt`, `svelte`, `astro`, `wordpress`, `web-components`, `html` |
| `components` | yes | Component dirs, relative to `root` |
| `tokens` | yes | Files that define the tokens (CSS; for Style Dictionary the **built** CSS), relative to `root`; `[]` with `tokens_mode: "none"` |
| `tokens_mode` | yes | `"css-vars"` (specs pair values with `--tokens`) or `"none"` (no token names) |
| `token_map` | no | `{ "<figma variable name>": "--css-var" }` — Figma variable → CSS custom property, when names differ |
| `breakpoints` | yes | `{ name: length }` viewport breakpoints (px/rem) |
| `containers` | no | `{ name: length }` container-query sizes |
| `desktop_min` | no | First "desktop" width (the lg-equivalent breakpoint), e.g. `"64rem"` |
| `deep_scan` | no | `true` = the extension also looks inside shadow DOM (web components) |
| `sites` | yes | Host patterns this project's pages live on: `host`, `*.host`, `host:port`, `host/path/*` — no scheme (`localhost:3000`, `example.org/de/*`, `*.unct.ddev.site`). A pattern without a port matches any port; with a path, only URLs under it (`*` = any rest) |
| `figma` | no | `{ "file_keys": [ … ] }` |
| `sources` | no | Existing design-system data: `{ components_dir?, registry, spec_docs, screenshots }` (paths relative to `root`, or null), or an **array** of those — one per theme/app; each needs `components_dir` when there are several, and the spec skill picks the one whose `components_dir` contains the component |
| `a11y_ignore` | no | Extra selectors the accessibility checks ignore (CMS admin UI) |
| `created` / `updated` | no | Dates (`YYYY-MM-DD`) |

Unknown fields are kept and ignored. Validate with
`node scripts/validate-spec.mjs --project ~/.live-qa/projects/<p>/project.json`.

---

## mappings.json

`~/.live-qa/projects/<project>/mappings.json` — instances the user mapped by hand in the extension
(**Pick → Map this element**), for components whose markup has no stable fingerprint. Created and
edited by the extension; the spec skill only reads it.

```json
[
  { "component": "card", "selector": "main > section:nth-of-type(2) > div > div",
    "site": "example.org/de/*", "created": "2026-09-25T10:12:00Z", "updated": "2026-09-25T10:12:00Z" },
  { "component": "hero", "selector": "#top-banner", "created": "…", "updated": "…", "removed": "2026-09-26T08:00:00Z" }
]
```

| Field | Required | Meaning |
|---|---|---|
| `component` | yes | Spec component id |
| `selector` | yes | Selector for the mapped element (whole document) |
| `site` | no | Host pattern (same syntax as `sites`) where the mapping applies; omitted = all project sites |
| `created`, `updated` | yes | ISO date/time |
| `removed` | no | Tombstone (`true` or ISO date/time) — kept so a merge doesn't bring an unmapped entry back |

At scan time, every active mapping (not `removed`, matching `site`) marks its elements as
instances of `component`, in addition to the spec's fingerprint. Validate with
`validate-spec.mjs --mappings <file>` (pass the specs too to catch mappings to unknown components).

---

## Report (export)

Scans exported from the extension (`~/.live-qa/projects/<p>/reports/*.json`):

| Field | Meaning |
|---|---|
| `$schema` | `"live-qa/report/v1"` |
| `engine` | Engine (extension) version that produced the report |
| `project`, `specs` | Project name; spec components loaded |
| `url`, `title`, `scannedAt` | Page and ISO time |
| `viewport` | `{ width, height, dpr }` |
| `instances` | Per found instance: component, breakpoint, active variants, check results (`status`: pass / fail / warn / n/a, expected, actual) |
| `diagnostics` | Blind spots: shadow hosts, iframes (same/cross-origin), cross-origin stylesheets, vanished instances |
| `sweep` | Optional: `widths[]`, `at`, `issues[]` with `tags`, `allSizes`, `widths`, `perSize` |

Additive within v1, like specs: consumers ignore unknown fields.

---

## Using live-qa in another project

1. `/live-qa:init` in the project (any framework — see `frameworks.md`). Check `sites` include the
   dev server with its port (`localhost:5173`) and the staging/production hosts.
2. Several themes/apps in one repo → one project each (init asks), or one project with a
   `sources` array.
3. Another machine or clone: nothing to do — `find-project.mjs` matches the project by `repo` and
   updates the `root` hint. Copy/sync `~/.live-qa/projects/<p>/` between machines.
4. `tokens_mode: "none"` for Tailwind v3 / Sass / literal CSS; `token_map` when Figma variable
   names differ from CSS vars.
5. `/qa <component> <figma-link>` for the first spec; `/qa <figma-page-link>` to map a whole page.
6. Hashed or utility-only markup: the spec uses `anyOf` / `style`; if a component still isn't
   found, **Pick → Map this element** in the extension.
7. Web components: `deep_scan: true`.
8. Old specs: `/qa` lists them; `migrate-spec.mjs` restamps, `/qa <name>` regenerates.
