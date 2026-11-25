# live-qa (POC)

Live design QA for components. A Claude Code plugin writes a **spec** (the answer key) from Figma +
component code; a Chrome extension finds those components on any page and checks computed styles
(spacing, typography, colours, fixed sizes) against it — per breakpoint and variant.

Nothing is written into your project repo. All data lives in `~/.live-qa/`.

**New here? Start with [GETTING-STARTED.md](GETTING-STARTED.md)** (install, first spec, first scan, troubleshooting).

```
~/.claude/plugins/local/live-qa/     ← this repo (source)
├── .claude-plugin/marketplace.json  ← local marketplace "live-qa-local"
├── plugin/                          ← Claude Code plugin
│   ├── skills/init/SKILL.md         → /live-qa:init
│   ├── skills/spec/SKILL.md         → /live-qa:spec (also /qa, via ~/.claude/skills/qa)
│   ├── docs/spec-format.md          ← the spec contract (v1)
│   └── scripts/                     ← validate-spec, figma-inventory, figma-node (cache), a11y-variations
└── extension/                       ← Chrome extension (MV3, no build step)
    ├── manifest.json
    ├── background.js                ← build id (replaces stale engines after a reload)
    ├── popup/                       ← the UI: toolbar popup, or a movable pop-out window
    ├── setup/                       ← one-time: connect the ~/.live-qa folder
    ├── lib/                         ← folder access + injection helpers
    ├── vendor/axe.min.js            ← axe-core 4.11.4 (MPL-2.0), unmodified
    └── content/
        └── engine.js                ← detection + checks + overlay; keeps results (runs in the page)

~/.live-qa/projects/<project>/       ← per-project data (outside every repo)
├── project.json                     ← sites, breakpoints, token files, sources
├── specs/<component>.json
├── accepted.json                    ← issues accepted as intentional (optional)
├── figma-links.json                 ← remembered component → Figma links
├── figma-cache/                     ← saved Figma responses (saves API quota)
├── refs/                            ← Figma reference PNGs
└── reports/                         ← exported scans
```

## Install

**Code** (once):
```bash
git clone https://github.com/Mspiro/LiveQA-Tool.git ~/.claude/plugins/local/live-qa
```

**Plugin** (once):
```bash
claude plugin marketplace add ~/.claude/plugins/local/live-qa
claude plugin install live-qa@live-qa-local
```
Restart Claude Code. After editing the plugin source: `claude plugin marketplace update live-qa-local && claude plugin update live-qa@live-qa-local`.

**Extension** (once):
1. `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → select `~/.claude/plugins/local/live-qa/extension`
3. Pin the live-qa icon. After editing extension code, click the reload ↻ icon on its card.

## Use

1. In a project: `/live-qa:init` → writes `~/.live-qa/projects/<name>/project.json`
2. `/qa <component>` → writes `specs/<component>.json` (short form of `/live-qa:spec`)
   - `/qa hero-banner` — the Figma link is found automatically (component code comments,
     claude-figma-ds registry, or links remembered in `figma-links.json`)
   - `/qa <figma-link>` — the component is found automatically
   - `/qa flip-card sdg-goals` — several at once; `/qa` alone shows coverage
   - First time for a component with no known link: `/qa accordion <figma-link>` (remembered after)
   - `/qa <figma-page-link>` — maps every component on that page to your code at once and
     remembers all their links (uses `plugin/scripts/figma-inventory.mjs`)
3. First time only: click the live-qa icon → **Set up live-qa** → **Connect folder** → choose
   `~/.live-qa` (**Ctrl+L** and type the path, or **Ctrl+H** to show hidden folders). The setup tab
   caches your specs, so the popup keeps working when Chrome drops folder access after a restart.
4. Open a page on one of the project's sites → click the live-qa icon → the popup scans the page.
5. Click a component, then click any check to highlight the exact element on the page
   (actual in red, expected in green). **Clear** or **Esc** on the page removes highlights.
6. **⧉ Pop out** opens the same UI in a small window you can move anywhere (or onto a second
   monitor). It stays open while you click and scroll the page, and Pick updates it live.
   Clicking the toolbar icon again brings that window forward.
7. After editing a spec: reopen live-qa (it re-reads the folder when access is allowed).

**Checks beyond sizes and colours**: shadows (`box-shadow`, `text-shadow`, layer by layer),
gradients (`background-image`: type, angle, stops), and filters such as the glass blur
(`backdrop-filter`). Letter-spacing uses a tolerance relative to the font size (0.01em), so small
tracking differences are caught at any size.

**Likely causes**: a failing check that follows from another failure is linked to it — e.g. a
radius that only differs because the button is a different size is tucked under that size issue
("Issues only (13 · 9 root)"), and a check that fails because its token is missing (e.g.
`text-shadow: none` because `--shadow-hero-text` is undefined) says so.

**Tokens tab**: CSS rules on the component that use `var(--token)` with no fallback where the token
isn't defined on the page, so the property silently falls back (e.g. 16px text instead of 20px).
"latent" = only inside an @media rule that doesn't apply right now.

**Accept as intentional**: on any failing design check → give a reason → this layout or all layouts.
It stays visible (struck through, with the reason) but no longer counts. Stored in
`~/.live-qa/projects/<project>/accepted.json` (and cached in the extension), separate from specs,
so rebuilding a spec with `/qa` keeps your decisions. Undo any time.

**Check states** (Design tab → States): forces `:hover` / `:focus` / `:active` on the element via
Chrome's DevTools protocol, freezes transitions so the final look is measured, and checks the spec's
`when.state` checks (e.g. CTA turns gold with black text on hover). Normal scans skip state checks.

**Why?** (on any failing check, or "Why? (all)"): asks Chrome which CSS rule set the value — file,
line, selector and value — including inherited values and rules ignored because of a missing token
(e.g. ".hero-video__year sets line-height: var(--text-h1--line-height), but that token isn't
defined, so line-height is inherited from body in style.css → 1.4").

**Sweep**: checks every component at 375 / 768 / 1024 / 1440px using Chrome's device emulation
(Chrome shows a "started debugging this browser" bar for a few seconds; needs the `debugger`
permission), then restores the page. Two views:
- *Issues by size* (default): each issue once, tagged **Mobile** (375) · **Tablet** (768) ·
  **Desktop** (1024) · **Wide** (1440), or **All sizes** when it fails everywhere the component
  renders. Filter chips: All / All sizes / Mobile only / … Covers design checks, missing tokens and
  accessibility failures.
  Click an issue to highlight the component and the exact element on the page. If it doesn't
  happen at the current width, the page switches (emulates) to the first size where it does; click
  a row in its per-size table to view it at that size. Back / Clear / Scan (or closing the popup)
  returns the page to its real width.
- *Grid*: components × widths with issue counts; click a cell for details.
After a sweep, failing checks in the Design tab show the same size tags, and **Export** includes
the tagged issues (`sweep.issues[]` with `tags`, `allSizes`, `widths`, `perSize`).

**Accessibility tab** (per component, next to the design checks — design results are unaffected):
- *On this page*: text contrast against the real background (image/gradient → "check by eye"),
  24×24px target size, image alt, accessible names, heading order. Click a finding to highlight it.
- *axe-core* (bundled, v4.11.4, MPL-2.0): standard WCAG A/AA rules scoped to the component, on demand.
- *Possible variations*: every colour combination the component can produce (spec `a11y` block,
  generated by `/qa` from Figma variants + the code's colour options), with contrast ratios.
- *Check by hand*: keyboard, screen reader wording, text over media, zoom.
- CMS admin tooling (e.g. Drupal contextual links, toolbar) is ignored; add more selectors with
  `"a11y_ignore": [...]` in project.json.

Results, selection and highlights live in the page, so closing the popup loses nothing. The page
re-scans by itself when the viewport width changes (e.g. DevTools device mode).

Checking mobile: resize the window, or use DevTools device mode — the extension evaluates whatever
width the page currently has (media queries and container queries).

## Using live-qa in other projects (P1)

- **Frameworks**: `plugin/docs/frameworks.md` explains how `/qa` finds components, parts, variants,
  breakpoints and tokens in Drupal SDC, React/Next (incl. CSS Modules, styled-components), Vue/Nuxt,
  Svelte, Astro, WordPress, plain HTML and web components. `/live-qa:init` detects the framework,
  dev-server URLs with ports, token sources (Tailwind v4/v3, `:root`, Style Dictionary, theme.json),
  monorepos (one project per app/theme), `desktop_min`, and `deep_scan` for web components.
- **Detecting components without a stable class**: specs can use `fingerprint.anyOf` (e.g.
  `[class*="Card_root__"]` for hashed CSS-Module classes, `[data-component=…]`, `[data-testid=…]`)
  and `fingerprint.style` (computed-style match for utility-only markup).
- **Map this element**: in Pick mode, click something live-qa doesn't recognise → a panel suggests
  a stable selector (with alternatives and a live "matches N elements" count) → choose the component
  → saved to `mappings.json` in the project folder (undo-safe). Mapped instances show a "mapped"
  chip; "Remove mapping" removes just that mapping.
- **Sites**: patterns may include ports and paths (`localhost:3000`, `example.org/de/*`, `*.example.org`);
  no port = any port; `localhost` = `127.0.0.1` = `[::1]`. When several projects match a page, the
  most specific wins and a project switcher appears in the popup header; the setup page flags overlaps.
- **Project lookup**: `plugin/scripts/find-project.mjs` matches by the project root, or by the git
  remote (`repo`) when the repo is cloned elsewhere / on another machine.
- **Upgrading specs**: `plugin/scripts/migrate-spec.mjs <spec…> [--write]` stamps the generator
  version and detected features (backups to `specs-backup/`); `/qa` coverage suggests it.
- **Cross-platform**: file operations go through `plugin/scripts/fsops.mjs` (no bash `cp`/`mkdir`).
- **Figma**: library components from other files (`--resolve-remote`), frames without auto-layout
  (positions, gaps, inferred row/column), grid/wrap layouts, variable ids and names
  (`figma-vars.mjs`, Enterprise), cache freshness (`--check-fresh`, `--refresh`, `--max-age`),
  a page picker when a link has no node-id, and a fast cache index.
- Stale extension caches are pruned; the banner shows when specs were cached. Reports carry
  `$schema`, `engine` and `extension` versions.

## Safety & honesty (P0 hardening)

- A check type or condition the installed extension doesn't understand shows as **n/a — "needs
  update"**, never as a pass. Specs record `meta.generator` (plugin version) and `meta.features`;
  `/qa` with no arguments lists outdated specs to upgrade.
- **Blind spots are reported**, not hidden: iframes, cross-origin stylesheets (token audit
  incomplete), components inside shadow DOM, and "page changed — click Scan" when highlighted
  elements disappear.
- Closing the popup mid-sweep / state check / "Why?" restores the page (width, frozen motion,
  markers) via the background worker.
- Accepted-issue **Undo** is kept (tombstones with timestamps), so it doesn't come back on merge.
- Contrast uses the real page canvas (dark `color-scheme` pages included).
- Breakpoints may use `max-width` media queries and container `max`.
- Projects without CSS-variable tokens: `tokens_mode: "none"` in project.json (detected by init) —
  no invented token names, no "token not defined" noise.
- Figma: instance/branch/board URLs, auto line-height → `normal`, gradients (angle + stops),
  per-side borders, full shadow/blur values, mixed text styles, text-case mapping; clear exit codes
  (4 rate-limited, 5 token invalid, 6 no access); output size cap; token found in env,
  `.mcp.json` or `~/.claude.json` and never printed (`figma-images.mjs` for reference images).
- Conflicting Figma links (live-qa vs claude-figma-ds registry vs code comments) are reported and
  confirmed with you instead of silently picking one.

## How detection works

No Twig debug, no data attributes. Each spec has a `fingerprint` (the component's own root class +
required inner elements), so it works on local, staging and production alike.

## Storybook

Add the Storybook host with its port to `sites` (e.g. `localhost:6009`). When the tab is a Storybook
manager, the extension runs the engine inside the same-origin preview iframe (`#storybook-preview-iframe`,
`iframe.html`) instead of the top page (`lib/inject.js` → `frameTarget`). Width actions (Sweep, view
at width) size that iframe instead of emulating the tab, and "Why?" / Check states find the marked
node in the iframe's document through a pierced CDP document (`lib/cdp.js`).

## POC limits

Not yet: performance / Web Vitals, `/qa fix`, Figma overlay, site crawl report, CI runner. After a browser restart the launcher asks once to re-allow folder access.
