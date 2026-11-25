---
name: spec
description: Create or refresh the live-qa spec (answer key) for one component — reads the Figma design and the component's code, maps Figma layers to DOM parts, and writes ~/.live-qa/projects/<project>/specs/<component>.json for the Chrome extension to check against. Never writes inside the project repo.
argument-hint: "[component-name | figma-url] ... [--refresh]"
allowed-tools: Read, Write, Bash, Glob, Grep, AskUserQuestion, mcp__framelink-figma-mcp__get_figma_data
---

You are writing a **live-qa spec**: the answer key the live-qa Chrome extension uses to check a
rendered component on any page. Read `../../docs/spec-format.md` (relative to this skill's base
directory) first — it is the contract. Every rule there is binding. `../../docs/frameworks.md`
says where each framework keeps component code, tokens and breakpoints.

`<scripts>` = `<skill-base-dir>/../../scripts`. Run scripts with `node`; for file operations use
`node <scripts>/fsops.mjs` (mkdir / copy / move / promote), never `cp` / `mkdir -p` / `mv` — the
skill must work on Windows too. `<p>` = `~/.live-qa/projects/<project>`.

**Hard rule: do not create, edit or delete any file inside the project repository.** Read only.
Write only under `~/.live-qa/projects/<project>/`.

## Input

$ARGUMENTS

Any mix of component names and Figma URLs, in any order — keep it short for the user:

- `hero-banner` — a name alone is enough when its Figma link can be found (Step 0b).
- `https://www.figma.com/design/…?node-id=…` — a link alone is enough; find the component (Step 0b).
- `accordion https://…` — name + link: use both, and remember the link for next time.
- Several names/links → one spec per component, one after another.
- Names are matched loosely: `hero banner`, `hero-banner`, `Hero Banner` → `hero-banner`.
- No arguments → coverage report (Step 0c), then STOP.
- `--refresh` is optional: when a spec already exists it is always refreshed via a draft + diff.

## Step 0 — Load project

1. `node <scripts>/find-project.mjs` (add `--project <name>` if the user named one). It prints
   JSON `{ name, dir, project_json, root, matched_by, note? }`:
   - exit 0 → use it. `root` is the project root **on this machine** (`<project-root>` below);
     show any `note` (e.g. root hint updated after a repo match, or "no repo — re-run init").
   - exit 4 → several projects match (monorepo): ask which with `AskUserQuestion`, re-run with
     `--project <name>`.
   - exit 3 → tell the user to run `/live-qa:init` first and STOP.
2. Read `project.json`. Defaults for missing fields:
   - `tokens_mode` missing → `css-vars` when the `tokens` files contain a Tailwind v4 `@theme`
     block or `:root { --… }` tokens, else `none`; suggest re-running `/live-qa:init`.
   - `sources` object → treat as a one-entry array. Per component, `src` = the entry whose
     `components_dir` contains the component's folder (longest match), else the entry without
     `components_dir`, else none. All `sources.*` below mean `src.*`.
3. Plugin version: `<skill-base-dir>/../../.claude-plugin/plugin.json` → `version`.
4. Figma token: the scripts find it in the env (`FIGMA_TOKEN` / `FIGMA_API_KEY` / `FIGMA_ACCESS_TOKEN`), `--mcp <file>`,
   or `~/.claude.json`. Pass `--mcp <project-root>/.mcp.json` only when that file exists.
5. If `specs/<component>.json` already exists, this is a refresh: write to `<p>/drafts/`, show the
   diff, and replace only after the user approves (see Step 5/6).

## Step 0b — Resolve names ↔ Figma links (don't ask the user for what you can find)

Remembered links live in `~/.live-qa/projects/<project>/figma-links.json`:
```json
{ "<component>": { "url": "<figma url>", "source": "user|code|registry|spec-doc|page-inventory",
                   "confirmed": true, "date": "YYYY-MM-DD" } }
```
Older files hold plain strings (`"<component>": "<url>"`) — read them as
`{ url, source: "unknown", confirmed: false }`; rewrite as objects when you next save. Always save
the link used for a component (keep other entries untouched).

**Normalise** before comparing:
- Names: lower-case, spaces/`_`/`-` → `-`, CamelCase → kebab (`InfoCardColoured` → `info-card-coloured`).
  Registry keys like `undco_theme:bottom_nav_button` → compare the part after `:`.
- Node ids: `4566-1605`, `4566:1605`, `4566%3A1605` → `4566:1605`. File key from `/design|file/<key>/`.

**Name → Figma link** — collect candidates from **all** sources (don't stop at the first hit):
1. `figma-links.json` entry.
2. The component's own files: grep its folder for `figma.com/(design|file)/…node-id=…`
   (Twig/CSS/YAML comments).
3. `sources.registry` (claude-figma-ds `component-registry.json`): entry whose `name` or key-after-`:`
   matches (normalised) → `figma.file_key` + every `figma.nodes[].node_id` with its `label`.
   Labels tell which node is which (`breakpoint=desktop`, `breakpoint=mobile`, `default`) — keep
   them for Steps 2/5.
4. Spec docs in `sources.spec_docs`: build an index of **every** `*.md` by (a) normalised filename
   and (b) the node id in its header lines `> Figma node:`, `> Figma:`, `> Figma component set:`
   (node-id as `a-b` or `a:b`). A doc matches by name, or by holding a node id another source
   gave — so differently named docs are found (`in-page-navigation` ↔ `section-selector.md`,
   `media` ↔ `image.md`).
5. `sources.screenshots/<dir>/`: same name normalisation (also try the doc's name found in 4).

Then:
- **Agree** (all candidates are the same node, or variants of the same component set — resolve a
  variant to its `componentSetId` from `figma-cache/` first; fetch at most once, and reuse that
  response in Step 2) → use the component set. Save it with the first source that gave it
  (`confirmed` stays as it was, `false` for new entries).
- **Disagree** → report the conflict (each source → node id → Figma name if cached) and ask with
  `AskUserQuestion` which is right (options: each distinct node, plus "paste another link"). Save
  the answer with `source` of the chosen candidate (or `user`) and `confirmed: true`. A
  `confirmed: true` entry in `figma-links.json` wins without asking — but still mention other
  sources that disagree in the summary.
- Registry nodes labelled per breakpoint are **not** a conflict with a component-set link that
  contains them.
- **Nothing found** → ask once: "Paste the Figma link for `<name>` (right-click the component in
  Figma → Copy link to selection)." Save with `source: "user"`, `confirmed: true`.
- Prefer a COMPONENT_SET node so all variants/breakpoints are covered.
- **Stale link check**: when the registry entry's `built_date` is newer than the
  `figma-links.json` entry's `date`, the component was rebuilt since the link was saved — compare
  the link's node with the registry's `figma.nodes` (and the component's code comments). Same →
  update the entry's `date`. Different → treat as **Disagree** above. Report either way
  ("registry rebuilt 2026-06-22 after link saved 2026-04-01 — link re-checked: OK").
- **Library components**: figma-node resolves an instance of a library component by itself
  (`library_node` with `library: {file_key, node_id, name}`); for a remote component id from the
  inventory add `--resolve-remote`. The library node is the real component: save its link and put
  the library file in `meta.figma`. `library_unresolved: true` → use the instance's values and
  add a `meta.notes` line.

**Page / section / frame link** (the node is a CANVAS, SECTION or FRAME holding many components —
or the user says "page"): map *all* components at once so later `/qa <name>` needs no link.
1. Run (the token is never printed):
   `node <scripts>/figma-inventory.mjs "<url>" [--mcp <project-root>/.mcp.json] --cache <p>/figma-cache`
   (the saved page then serves every component on it — no further Figma requests needed)
   It returns `sets` and `singles` (name, id, instances, variants, link, remote). Don't paste the raw
   JSON to the user.
   - A page with no components (built from plain frames) → it returns `frames` instead: match
     top-level frames to components by name the same way; their specs use frame values
     (`inferredLayout` where there is no auto-layout, see Step 2).
   - Exit 8 = a file link without `node-id`: it prints the file's pages — ask which page with
     `AskUserQuestion` and re-run with that page's link.
2. Match Figma components ↔ component folders:
   - **Sure**: the set/component id (or one of its variant ids) appears in the component's files,
     the registry, or `figma-links.json`.
   - **Likely**: names match after normalising (case, spaces, `-`/`_`, plurals, CamelCase →
     kebab: "InfoCardColoured" → `info-card-coloured`, "Quote" → `quotes`).
   - Skip icons (`Icon/…`), primitives (`Text`, `baseIcons`, `@…`), and internal pieces unless a
     component folder clearly matches.
3. Show one table: component → Figma name (id) → Sure/Likely; plus "Figma components with no code
   match" and "components with no Figma match". Ask with `AskUserQuestion` to confirm the Likely
   ones (confirm all / pick / skip).
4. Save confirmed links (the component-set link, or the instance link for remote/library ones) to
   `figma-links.json` with `source: "page-inventory"`, `confirmed: true` (Sure matches that nobody
   confirmed: `confirmed: false`). Then ask whether to build specs now: all confirmed, pick some, or none.

**Figma link → component name** (normalise the node id first):
1. The node id (or its component set's id) in `figma-links.json` urls, a component's files, the
   registry's `figma.nodes`, or a spec doc header. If these point to different components, ask
   with `AskUserQuestion` as above.
2. Fetch the node; match its name (or its component set's name) to component folders
   (e.g. "Quote" → `quotes`, "Banner" → `hero-banner`). If more than one candidate or unsure,
   ask the user to pick with `AskUserQuestion` (top 2–4 candidates).

## Step 0c — Coverage report (no arguments)

List every component folder in the project (all `components` dirs, all `sources`) with: spec
exists (and date / checks count), Figma link known (and where from, confirmed or not), or "needs
a link". Also list:
- **Outdated specs**: `meta.generator` missing, unversioned (`live-qa/spec`), or older than the
  plugin version. Run `node <scripts>/migrate-spec.mjs <p>/specs/*.json` (dry run) to see what a
  stamp-only upgrade changes.
- **Missing features**: the cached Figma node (`figma-cache/`, no new requests) supports a feature
  the spec's `meta.features` lacks — hover/focus/pressed variants → `states`; effects → `effects`;
  gradient fills → `gradients`; `textCase` → `text-case`; per-side strokes → `per-side-borders`.
- **Link conflicts** between sources (Step 0b), unresolved, and **stale links** (registry
  `built_date` newer than the link's `date`).
- **Mapped by hand**: components with active entries in `<p>/mappings.json` (their fingerprint
  may need `anyOf` / `style` — see Step 1).
End with the shortest commands to run next:
- `/qa flip-card sdg-goals` for components whose links are known and have no spec.
- `node <scripts>/migrate-spec.mjs <p>/specs/<a>.json <p>/specs/<b>.json --write` for outdated
  specs whose Figma data supports **no** missing feature (stamp-only; backups go to
  `<p>/specs-backup/`).
- `/qa <name>` for outdated specs where the cached Figma data supports a missing feature.

## Step 1 — Locate the component code

Use the project's `framework` and `frameworks.md` (its section for this framework, plus
"Choosing a fingerprint", "Breakpoints" and "Tokens"). Search the `components` dirs for the
component (folder or file name, normalised as in Step 0b). Read **all** of: template/markup
(`.twig`, `.jsx`/`.tsx`, `.vue`, `.svelte`, `.astro`, `.php` + `block.json`, `.html`, web
component class), its styles (CSS, CSS Modules, `<style>`, styled/emotion definitions, Tailwind
classes), metadata (`.component.yml`, `block.json`, prop types, `cva` config, stories), and any
child components whose classes land on this component's elements.

From the code, record:
- **Fingerprint** — in order of preference (frameworks.md → "Choosing a fingerprint"):
  - a class the component owns (BEM block `.quotes`, `.wp-block-acme-hero`) → `root`;
  - a stable attribute or tag already in the output (`[data-component="card"]`, `site-card`) →
    `root` / `anyOf`;
  - hashed class names (CSS Modules, CSS-in-JS) → prefix selectors in `anyOf`
    (`[class*="Card_root__"]`);
  - utility-only markup → structure selector in `anyOf` + `style` (computed values the design
    fixes) + `requires`.
  Add 1–2 `requires` selectors for inner elements that always render. Never use build hashes
  (`data-v-*`, `svelte-*`, `astro-*`, `sc-*`, `css-*`) or debug comments. If nothing stable
  exists, use the best `anyOf` you can, add a `meta.notes` line, and tell the user in the summary:
  "If live-qa doesn't find `<component>`, open a page with it → live-qa → **Pick** → **Map this
  element**." Check `<p>/mappings.json`: active entries for this component show how it is
  actually rendered — use them to choose a better fingerprint.
- **Parts** → element classes (`.quotes__row`), stable attributes, or structural selectors
  relative to the root (`:scope > header h3`) that don't reach into nested components. Mark parts
  that render conditionally as `optional: true`. Web components with `deep_scan`: part selectors
  are inside the shadow root.
- **Variants** → modifier classes / attributes on the root driven by props (`clsx`/`cva` options,
  `:class` bindings, `class:` directives, `is-style-*`). Utility-only markers → `style` variants.
- **Breakpoint mechanism** → media queries (`md:`, `@media`) or container queries (`@container`,
  Tailwind `@md:`). Resolve the actual threshold from `project.json` `breakpoints` / `containers`
  (Tailwind v4 `@md` = `--container-md`, default 28rem; `md:` = `--breakpoint-md`, default 48rem;
  Tailwind v3 `md:` = `theme.screens.md`, default 768px).
- **Tokens** used for each property, only with `tokens_mode: "css-vars"` (e.g. `gap-4` →
  `--spacing-4`; `text-(length:--text-quote-mobile)`; theme.json `--wp--preset--color--primary`).
  Style Dictionary: take var names from the built CSS in `tokens`, not the JSON. Tailwind v3 /
  `tokens_mode: "none"`: record no tokens.

## Step 2 — Get the design values (priority order)

1. **Figma (preferred)** — the node resolved in Step 0b. **Figma's API limits are tiny for
   View/Collab seats (a few file requests per month), so never fetch the same design twice.**
   Get it with the caching script (reads `~/.live-qa/projects/<project>/figma-cache/` first,
   including whole pages saved by the inventory; fetches once and saves only on a miss):
   `node <scripts>/figma-node.mjs "<url>" --cache <p>/figma-cache [--mcp <project-root>/.mcp.json]`
   Prefer the COMPONENT_SET node (all variants/breakpoints in one request). If the output has
   `truncated` markers, re-run with a larger `--depth` or on the deeper node id (from the cache
   first). Library components: see Step 0b.
   Refreshing an existing spec: add `--check-fresh` first — exit `7` = the cached copy is older
   than the file's last change; tell the user and re-fetch with `--refresh` only if they agree
   (quota). `--max-age <days>` treats older cache entries as stale. Exit codes:
   - `4` rate limited → tell the user when it resets; continue with 2.
   - `5` token invalid/expired → "Your Figma token in `.mcp.json` is invalid or expired — create a
     new one in Figma → Settings → Security → Personal access tokens." Continue with 2.
   - `6` no access to the file → "Your Figma account/token can't open this file — ask the owner
     for access or check the link." Continue with 2.
   - `7` stale cache (only with `--check-fresh`) → see above.
   - `1` other → one fallback to `mcp__framelink-figma-mcp__get_figma_data`; if that fails, continue with 2.
   Never call framelink after 4/5/6 — it uses the same token and quota.
2. **Existing spec docs (seed)** — if Figma is unavailable, or to save time, read the doc found in
   Step 0b. Read these sections when present: **Layout** (direction, gap, padding, fixed sizes,
   radius), **Typography tokens** (family, size, weight, line-height, letter-spacing, case),
   **Color tokens** (fills, text, borders), **Effects** (shadows, blurs, gradients),
   **Responsive behaviour** (which breakpoint changes what), and **Data Source Log** (what was read
   from Figma vs assumed — values it marks as assumed get `inferred`). Values from the doc get
   `"confidence": "seeded"`; set `meta.seeded_from`. For each missing section, add a `meta.notes`
   gap (e.g. "Seed doc has no Effects section — shadows not checked") and don't guess its values.
   If Figma failed, tell the user why and continue from the seed.
3. **Never** invent values from the code. The code is what is being tested — copying its values
   into the spec would make every check pass trivially. Use code only for *selectors, mechanism
   and token names*.

Values that come from reasoning rather than data (e.g. "Figma raw fill is black but the design
intent is white") get `"confidence": "inferred"` plus a `note`.

**Reading figma-node output** (per layer): layout mode, gap, padding, fixed sizes, radius, `font`,
`fills`, `strokes`, `effects`, `blendMode`, `vars`.
- Frames without auto-layout: `pos` (x/y in the parent), `gaps` (measured distances between
  children) and `inferredLayout` (direction, gap, padding guessed from positions). Use them like
  auto-layout values but with `"confidence": "inferred"` and a `note` ("inferred from positions").
- `vars: { <prop>: [{ id, name? }] }` = Figma variables bound to a property. Token for the check
  (`tokens_mode: "css-vars"` only): `token_map[name]` from project.json when present; else the
  name converted the way the token file names vars (`Spacing/400` → `--spacing-400`,
  `color/brand/primary` → `--color-brand-primary`) **only if that var exists** in the `tokens`
  files; else no token. No `name` (no variables cache) → no token from vars. With
  `tokens_mode: "none"` ignore `vars`.
- Variable names/values for the whole file: `node <scripts>/figma-vars.mjs "<url>" --cache <p>/figma-cache`
  (Enterprise plans only — exit `6` = not available; continue without it). It saves
  `<p>/figma-cache/<file_key>__variables.json`, which figma-node then uses to name `vars`.
- `font.lineHeight`: `"normal"` (Figma Auto) → `line-height` `{ "value": "normal" }`; `"1.4em"` → `{ "em": 1.4 }`.
- `font.textTransform` / `font.fontVariantCaps` → `text-transform` / `font-variant-caps` keyword checks.
- `ranges: [{text, font, fills}]` (mixed styles) → check the dominant style (most characters) on
  the part; list the other ranges in `meta.notes` (or map them to their own part if the DOM wraps them).
- `fills` are top-most first: solid `"#hex"` / `"#hex / a"` → colour (composite alpha over what's
  below, or note it); gradient `{type, angle, stops}` → `background-image` `{ "gradient": … }`;
  `{type: "image"}` → no colour check (media). A `blendMode` other than normal → `meta.notes`.
- `strokes` → `border-*-color` + `border-*-width`; per-side weights `{top,right,bottom,left}` →
  one `border-<side>-width` check each (0 → `{ "px": 0 }`).
- `effects`: `drop-shadow` → `box-shadow` (`text-shadow` on text layers) `{ "shadow": [{x,y,blur,spread,color}] }`;
  `inner-shadow` → same with `"inset": true`; `background-blur` → `backdrop-filter` `{ "value": "blur(<n>px)" }`;
  `layer-blur` → `filter` `{ "value": "blur(<n>px)" }`.

## Step 3 — Map Figma layers → parts

For each Figma layer that matters, decide which part it corresponds to. Record `figma` node ids on
parts when known. If a Figma layer has no DOM counterpart (or vice versa), add a line to
`meta.notes` instead of guessing.

## Step 4 — Write checks

Follow the "checks" and "expect" rules in spec-format.md. Coverage per part, where the design defines it:

- Layout: `display`, `flex-direction`, `row-gap` / `column-gap`, `padding-*`
- Fixed sizes only: `width` / `height` when the designer fixed them (icons, avatars, fixed-height media)
- Typography: `font-family`, `font-size`, `font-weight`, `line-height` (em, or `normal`), `letter-spacing` (em), `font-style`, `text-transform`, `font-variant-caps`
- Colours: `color`, `background-color`, `border-*-color`, `background-image` (gradients)
- Shape: `border-*-radius`, `border-*-width` (per side)
- Effects: `box-shadow`, `text-shadow`, `backdrop-filter`, `filter`

- States: when Figma has hovered/focused/pressed variants (e.g. `State=Hovered`), add checks with
  `when.state` (and `when.on` when the forced element differs from the checked part, e.g. hover the
  button, check its label colour). Only what changes between states needs checking.

Rules:
- `tokens_mode: "css-vars"`: always pair a token with its px/hex fallback:
  `{ "token": "--spacing-6", "px": 24 }` — only tokens that exist in the `tokens` files (for
  Style Dictionary: the built CSS). Sources, in order: Figma `vars` via `token_map` (Step 2), the
  token the code uses (Step 1).
  `tokens_mode: "none"`: omit `token` entirely (`{ "px": 24 }`). Never invent token names.
- Scope with `when.breakpoint` / `when.variant` whenever values differ between states.
- One CSS longhand per check (`padding-top`, not `padding`; `border-top-left-radius`, not `border-radius`).
- Skip content-driven sizes (text widths, auto heights).

## Step 4b — Accessibility variations (`a11y` block)

List every text/background colour combination the component can produce, so the extension can
show "Possible variations" (see the `a11y` section in spec-format.md):
- From **Figma**: each variant's text fills over its backgrounds (use the variant's actual fill,
  or the page/section colour if the component is transparent).
- From the **code**: props that change colours (accent maps, bg_color maps, dark/light text rules,
  `--quotes-accent`-style inline properties). Resolve every option to a hex via the token files
  (follow `var()` chains; composite semi-transparent colours over the assumed background).
- One entry per distinct pair per text role (body, heading, label, highlighted words, numbers…),
  with the smallest size that role uses (it decides normal vs large text) and its weight.
- Add `a11y.notes` for assumptions (e.g. "transparent component, assumed on a white section").
Then run `node <scripts>/a11y-variations.mjs <spec> --fails` and include the
failing combinations in the summary as design issues.

## Step 5 — References

If Figma screenshots exist in `sources.screenshots/<dir>/` (dir found in Step 0b), copy them:
`node <scripts>/fsops.mjs copy "<project-root>/<screenshots>/<dir>/*.png" <p>/refs/`
Otherwise render fresh ones with the script (the token is never printed; the framelink download
tool can't write outside the project):
`node <scripts>/figma-images.mjs <file_key> <p>/refs <id>=<component>--desktop.png <id>=<component>--mobile.png … --scale 2 [--mcp <project-root>/.mcp.json]`
Pass **all** needed ids (all variants/breakpoints — use the registry labels — and all components
when doing several) in **one** call. On exit 4/5/6, skip fresh images, copy any from
`sources.screenshots/` and say why.
Refresh (spec exists): write the new spec to `<p>/drafts/<component>.json` and new refs to
`<p>/drafts/refs/` (`fsops.mjs mkdir` first), show the diff, and only after the user approves:
`node <scripts>/fsops.mjs promote <p>/drafts/<component>.json <p>/specs/<component>.json --backup <p>/specs-backup`
and for each new ref `node <scripts>/fsops.mjs promote <p>/drafts/refs/<file> <p>/refs/<file> --backup <p>/specs-backup/refs`.
Map them in `refs` by breakpoint (and variant, e.g. `"desktop:cta"`).

## Step 6 — Write and validate

Set `meta.generator` to `"live-qa/spec@<plugin version>"` and `meta.features` to every optional
feature the spec uses (list in spec-format.md → Versioning; e.g. `["states", "effects", "a11y"]`).

Declare `fingerprint-match` when the fingerprint uses `anyOf` or `style`.

Write `<p>/specs/<component>.json` (`fsops.mjs mkdir <p>/specs` if needed), then run:

```bash
node <scripts>/validate-spec.mjs <p>/specs/<component>.json
```

Fix every error and re-run until it prints `OK`. Fix `meta.features` warnings too; other
warnings can stay if explained.

With `--refresh`: diff old vs new `checks` and list added / removed / changed expectations.

## Step 7 — Summary

Report: spec path, fingerprint (and whether the user may need **Pick → Map this element**),
parts, variants, breakpoints (and mechanism), number of checks by confidence
(read / seeded / inferred), Figma link source (and any conflict or stale link resolved), seed gaps, any Figma-vs-code discrepancies you noticed while reading (list them —
do not fix code), and the next step: open a page with the component and click **Scan** in the
live-qa popup.
