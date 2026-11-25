---
name: init
description: Register the current project with live-qa — detects framework, component folders, design-token source, breakpoints, dev-server and site hostnames (with ports), git remote, then writes ~/.live-qa/projects/<name>/project.json. Works for Drupal, React/Next, Vue/Nuxt, Svelte, Astro, WordPress, web components and plain HTML. Never writes anything inside the project repo.
argument-hint: "[project-name]"
allowed-tools: Read, Write, Bash, Glob, Grep, AskUserQuestion
---

You are registering a project with **live-qa**, a design-QA tool whose Chrome extension checks
rendered components against specs. All live-qa data lives in `~/.live-qa/`, outside every repo.

**Hard rule: do not create, edit or delete any file inside the project repository.** Only read it.
Everything you write goes under `~/.live-qa/projects/<name>/`.

Read first (relative to this skill's base directory):
- `../../docs/spec-format.md` → **project.json** section (every field) — the settings you pick
  here must match what specs need.
- `../../docs/frameworks.md` — where each framework keeps components, tokens and breakpoints.

Scripts are in `<skill-base-dir>/../../scripts/`; run them with `node` (works on Linux, macOS and
Windows — don't use `cp`/`mkdir -p`/`mv`, use `fsops.mjs`).

## Input

$ARGUMENTS

Optional project name. Default: see Step 1.

## Step 1 — Find the project and existing registrations

1. Repo root: `git rev-parse --show-toplevel` (not a git repo → current directory).
   Remote: `git remote get-url origin` (may be empty).
2. Existing registration: `node <scripts>/find-project.mjs --no-update`.
   - Exit 0 → read that project.json, show it, and ask (`AskUserQuestion`): update it / register
     another project in this repo / stop.
   - Exit 4 (several projects on this repo) → list them; ask which to update, or add a new one.
   - Exit 3 → new project.
3. **Several themes/apps** (monorepo `apps/*` / `packages/*`, several Drupal themes with
   components, several WordPress themes): ask whether to register **one project per theme/app**
   (name each after its dir, e.g. `acme-web`, `acme-docs`; `root` = that dir, `repo_path` = its
   path from the repo root) or **one project** with a `sources` array. Default name: the repo root
   basename, or `<repo>-<app dir>` per app.

## Step 2 — Detect (read-only)

Collect each item and note how you found it. Skip `node_modules`, `vendor`, `contrib`, `core`,
`dist`, `build`, `.next`, `.nuxt`, `.svelte-kit`, `.astro`, `wp-admin`, `wp-includes`.

| Item | How to detect |
|---|---|
| `framework` | `*.component.yml` → `drupal-sdc`; Drupal `*.html.twig` without SDC → `drupal-twig`; `next` in package.json deps → `next`; `nuxt` → `nuxt`; `astro` → `astro`; `@sveltejs/kit` / `svelte` → `svelte`; `vue` → `vue`; `react` → `react`; `style.css` with `Theme Name:` or `theme.json` / `block.json` / `wp-content/` → `wordpress`; `customElements.define` / `lit` / `@stencil/core` as the main component system → `web-components`; else `html`. Note Vite (`vite` dep / `vite.config.*`) as the dev server |
| `components` | Component dirs relative to the project root: `components/**` (SDC), `src/components`, `app/components`, `components/` (Nuxt), `src/lib` (Svelte), `src/components` (Astro), `blocks/` / `template-parts/` / `patterns/` (WordPress), `packages/ui/src` (monorepo). Only dirs that hold component code |
| `repo` | `git remote get-url origin` as is (omit when empty). `repo_path`: project root relative to the repo root (`.` when equal — then omit) |
| `root` | Absolute project root on this machine (a per-machine hint; `find-project.mjs` fixes it on other clones) |
| `tokens` | Token source, first match wins (record the file(s) in `tokens`): **Tailwind v4** `@theme { … }` in CSS; **`:root { --… }`** blocks with many custom properties; **Tailwind v3** `tailwind.config.*` (`theme` / `theme.extend`) — record the config only if it references CSS vars; **Style Dictionary / Tokens Studio** (`style-dictionary` dep, `tokens/**/*.json`, `config.json` with `platforms`) → record the **built CSS** (`platforms.css.buildPath` + file, e.g. `build/css/variables.css`) because specs need var names, not the JSON; **WordPress `theme.json`** → record it (vars are `--wp--preset--*` / `--wp--custom--*`, see frameworks.md) |
| `tokens_mode` | `css-vars` when those custom properties are what components actually use (Tailwind v4 `@theme`, `:root` vars used via `var(--…)`, theme.json presets, built Style Dictionary CSS vars). `none` when there are no such vars: Tailwind v3 compiled to literals, Sass variables, CSS-in-JS theme objects, or literal CSS. Verify by grepping component code/CSS for `var(--` — a few stray vars don't make it `css-vars` |
| `breakpoints` | Tailwind v4: `--breakpoint-*` in `@theme` (defaults if not overridden: sm 40rem, md 48rem, lg 64rem, xl 80rem, 2xl 96rem). Tailwind v3: `theme.screens` / `theme.extend.screens` (defaults sm 640px, md 768px, lg 1024px, xl 1280px, 2xl 1536px). Else: the `@media` thresholds the component CSS uses (follow Sass mixins/vars), or the UI library's (MUI, Vuetify, Bootstrap: sm 576, md 768, lg 992, xl 1200, xxl 1400px) |
| `containers` | Tailwind v4 `--container-*` (defaults: 3xs 16rem, 2xs 18rem, xs 20rem, sm 24rem, md 28rem, lg 32rem, xl 36rem, 2xl 42rem …); Tailwind v3 with `@tailwindcss/container-queries` (same defaults); `@container` rules in CSS |
| `desktop_min` | The lg-equivalent breakpoint (the first "desktop" width in the designs): Tailwind `lg` (64rem / 1024px), Bootstrap `lg` (992px), or the largest threshold components switch layout at. Ask only if unclear |
| `deep_scan` | `true` when components are web components with shadow DOM (`attachShadow`, Lit `LitElement`, Stencil `shadow: true`). Omit otherwise |
| `sites` | Host patterns, no scheme (`host`, `*.host`, `host:port`, `host/path/*`): **DDEV** `.ddev/config.yaml` → `name`, `additional_hostnames`, `additional_fqdns` → `<host>.ddev.site` (no port needed: a pattern without a port matches any port); **Lando** `.lando.yml` proxy hosts (`*.lndo.site`); **Drupal multisite** `web/sites/sites.php`; **wp-env** `.wp-env.json` `port` (default `localhost:8888`); **Local (Flywheel)** `<site>.local`; **package.json scripts** `dev`/`start`/`serve` `--port <n>` / `-p <n>` / `PORT=<n>`; **vite.config.*** `server.port` (default 5173; `preview` 4173); **Next** default 3000; **Nuxt** default 3000 (`devServer.port`); **Astro** `server.port` (default 4321); **SvelteKit** (Vite, 5173); **Storybook** `storybook dev -p <n>` (6006) if the user wants Storybook checked; `docker-compose.yml` published ports. Dev servers → `localhost:<port>` (add `127.0.0.1:<port>` only if the user uses it). Ask for staging/production hosts |
| `figma` | File keys in docs, registry, component comments with figma.com URLs |
| `sources` | Existing design-system data (claude-figma-ds): registry `docs/component-registry.json`, spec docs `docs/components/`, screenshots `docs/components/screenshots/` — search per theme/app. One → object `{registry, spec_docs, screenshots}`. Several themes/apps in one project → array `[{components_dir, registry, spec_docs, screenshots}, …]` |

## Step 3 — Confirm with the user

Use `AskUserQuestion` for anything uncertain, especially:
- **Sites**: the detected local hosts/ports, plus staging/production hosts. Wildcards allowed
  (`*.example.org`, `example.org/de/*`).
- **Primary component dir / project split** if several were found (Step 1.3).
- `tokens_mode`, only if the evidence is mixed.

Do not ask about things you detected with certainty.

## Step 4 — Write project.json

Create the folders:
`node <scripts>/fsops.mjs mkdir ~/.live-qa/projects/<name>/specs ~/.live-qa/projects/<name>/refs ~/.live-qa/projects/<name>/reports`

Write `~/.live-qa/projects/<name>/project.json` (omit optional fields you have no value for):

```json
{
  "$schema": "live-qa/project/v1",
  "name": "<name>",
  "root": "<absolute project root on this machine>",
  "repo": "<git remote get-url origin>",
  "repo_path": "<project root relative to repo root, omit when .>",
  "framework": "next",
  "components": ["src/components"],
  "tokens": ["src/app/globals.css"],
  "tokens_mode": "css-vars",
  "breakpoints": { "sm": "40rem", "md": "48rem", "lg": "64rem" },
  "containers": { "md": "28rem" },
  "desktop_min": "64rem",
  "sites": ["localhost:3000", "staging.example.org", "example.org"],
  "figma": { "file_keys": ["<key>"] },
  "sources": { "registry": "<path or null>", "spec_docs": "<dir or null>", "screenshots": "<dir or null>" },
  "created": "YYYY-MM-DD"
}
```

- `tokens_mode` is `"css-vars"` or `"none"` (with `"none"`, `tokens` may be `[]`).
- `token_map` (`{ "<figma variable name>": "--css-var" }`) is optional; add it only when the user
  gives it or the token source documents the mapping (e.g. Tokens Studio names ↔ built vars).
- Updating an existing project.json: keep unknown fields; add missing `repo`, `tokens_mode`,
  `desktop_min`; don't drop sites the user added; set `updated`.

Validate, fix errors and re-run until OK:
`node <scripts>/validate-spec.mjs --project ~/.live-qa/projects/<name>/project.json`

## Step 5 — Summary

Report the file path, what was detected (framework, tokens source and `tokens_mode` and why,
breakpoints, `desktop_min`, sites with ports, `repo`), any other projects registered for this
repo, and next steps:

1. `/qa <component>` (or `/qa <component> <figma-url>`, or `/qa <figma-page-url>`) to create specs.
2. In Chrome, click the live-qa icon → **Set up live-qa** → **Connect folder** → pick `~/.live-qa`
   (in the file dialog press **Ctrl+H** to show hidden folders, or **Ctrl+L** and type the path).
3. Open any page on one of the listed sites and click **Scan**.
4. On another machine or clone of this repo: nothing to do — the project is found by `repo`.
