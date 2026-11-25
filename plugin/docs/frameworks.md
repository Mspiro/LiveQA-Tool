# Finding components per framework

How `/live-qa:init` and `/live-qa:spec` (Step 1) locate a component's code, its root element and
parts, its variants and its breakpoints. The code gives **selectors, mechanism and token names
only** — never expected values (those come from Figma).

The goal for every framework is the same: a `fingerprint` that matches the rendered component on
local, staging and production, and `parts` selectors that don't leak into nested components.

## Choosing a fingerprint (all frameworks)

In order of preference:

1. **A stable class the component owns** — BEM block (`.quotes`), a component class
   (`.hero-banner`), a WordPress block class (`.wp-block-acme-hero`). → `root`.
2. **A stable attribute the project already outputs** — `[data-component="card"]`,
   `[data-testid="hero"]`, `[data-block="hero"]`, a custom element tag (`site-header`). → `root`
   or `anyOf`.
3. **Hashed / generated class names** (CSS Modules, some CSS-in-JS) — match the stable prefix:
   `[class*="Card_root__"]` (CSS Modules keep `<File>_<class>__<hash>`). Use `anyOf` to list
   forms from different builds/pages: `["[class*='Card_root__']", "[data-component='card']"]`.
4. **Utility-only markup** (Tailwind classes only, no component class) — pick the most specific
   stable structure (`section:has(> h2 + ul)`) in `anyOf`, and narrow with `style` (computed
   values the design defines) and `requires`:
   ```json
   "fingerprint": { "anyOf": ["section:has(> .grid > article)"],
                    "requires": ["article img"],
                    "style": [{ "prop": "display", "value": "grid" },
                              { "part": "card", "prop": "border-top-left-radius", "value": "16px" }] }
   ```
5. **Nothing stable** → write the best `anyOf` you can, say so in `meta.notes`, and tell the user:
   "Open a page with the component → live-qa → **Pick** the component → **Map this element**."
   The mapping is saved to `~/.live-qa/projects/<p>/mappings.json` and applied at scan time.

Never use: Twig/React debug comments, `data-v-*` (Vue scoped hashes), `jsx-*` / `css-*` / `sc-*`
hashes, `:nth-child` chains, ids that include a CMS entity id, anything only present when logged
in or in dev mode.

Parts follow the same order: owned classes → stable attributes → prefix selectors → structure
(`:scope > header h3`). Mark conditional parts `optional: true`.

## Breakpoints (all frameworks)

Resolve every breakpoint to a number and decide media vs container query from the code:

| Source | Where | Notes |
|---|---|---|
| Tailwind v4 | `@theme { --breakpoint-*; --container-* }` | Defaults: sm 40rem, md 48rem, lg 64rem, xl 80rem, 2xl 96rem. `md:` = media, `@md:` = container (`--container-md`, default 28rem), `max-md:` / `@max-md:` = max-width |
| Tailwind v3 | `tailwind.config.{js,ts,cjs,mjs}` → `theme.screens` (or `theme.extend.screens`) | Defaults: sm 640px, md 768px, lg 1024px, xl 1280px, 2xl 1536px. Container queries only with `@tailwindcss/container-queries` |
| Plain CSS / Sass | `@media (min-width: …)`, `@container …`, Sass `$breakpoints` maps / mixins | Follow mixins to the literal value |
| CSS-in-JS | theme object (`theme.breakpoints`, `media.md`) | styled-components / emotion / MUI (`theme.breakpoints.values`) |
| WordPress | `theme.json` has no breakpoints; read the theme CSS | Core blocks stack at 600px / 782px |

`desktop_min` in project.json = the project's lg-equivalent breakpoint (the first width that is
"desktop" in the designs), used by the extension to label sizes.

## Tokens (all frameworks)

| Setup | `tokens_mode` | Token names in specs |
|---|---|---|
| Tailwind v4 `@theme` (utilities compile to `var(--…)`) | `css-vars` | `--spacing-4`, `--color-…`, `--text-…` from `@theme` |
| `:root { --… }` custom properties used by components | `css-vars` | as defined |
| Tailwind v3 (config values compiled to literals) | `none` | none — unless the config maps to CSS vars (`colors: { brand: 'var(--brand)' }`): then `css-vars` for those vars only |
| Style Dictionary / Tokens Studio JSON | `css-vars` if a built CSS file with vars exists, else `none` | read var names from the **built CSS** (e.g. `build/css/variables.css`), not the JSON |
| WordPress `theme.json` | `css-vars` | `settings.color.palette[].slug` → `--wp--preset--color--<slug>`, spacing → `--wp--preset--spacing--<slug>`, font sizes → `--wp--preset--font-size--<slug>`, `settings.custom.*` → `--wp--custom--<a>--<b>` (camelCase → kebab) |
| Sass variables, CSS-in-JS theme objects | `none` | none (compiled away) |

Figma variable names map to CSS vars through `token_map` in project.json when names differ
(`"Spacing/400": "--spacing-4"`).

---

## Drupal SDC / Twig

- **Code**: `components/**/<name>/` → `<name>.component.yml` (props, slots, variants as enum
  props), `<name>.twig`, `<name>.css` / `.js`. Components include others with
  `{% include 'theme:atom' %}` / `{% embed %}` — read included atoms whose classes land on this
  component's elements. Legacy (non-SDC) themes: `templates/**/*.html.twig` + theme CSS; Paragraphs
  → `paragraph--<type>.html.twig`, blocks → `block--*.html.twig`.
- **Root**: first element in the Twig template; its BEM block class. Twig often builds classes with
  `attributes.addClass([...])` or `{{ attributes.addClass('x') }}` — read those arrays.
- **Variants**: enum props → modifier classes (`quotes--{{ variant }}`) or utility classes in a
  map (`{% set bg = { mauve: 'bg-(--bg-card-mauve)' } %}`) → `style` variants for utility-only ones.
- **Ignore**: `data-drupal-*`, `contextual-region`, `block-*` ids with entity ids, Twig debug comments.
- Registry/spec docs from claude-figma-ds (`docs/component-registry.json`) name components as
  `<theme>:<name>`.

## React / Next.js

- **Code**: `components/**/<Name>.{jsx,tsx}` (also `src/`, `app/`, `packages/ui/`); Next App Router
  pages in `app/**/page.tsx` compose them. Storybook stories (`*.stories.tsx`) list variants.
- **Classes**:
  - Literals: `className="card card--featured"` → use directly.
  - `clsx` / `classnames` / `cn()` / `twMerge`: the literal strings inside are the candidates; the
    condition tells you the variant (`clsx('card', featured && 'card--featured')`).
  - `cva` (class-variance-authority): `base` → root classes; `variants.<name>.<option>` → variant
    classes (utility-only → `style` variants); `defaultVariants` → the default.
  - **CSS Modules** (`import s from './Card.module.css'`, `className={s.root}`): rendered as
    `Card_root__a1b2c` (Next/webpack) or `_root_a1b2c_1` (Vite default). Check the build's
    `localIdentName` / `css.modules.generateScopedName`. Next/webpack → `[class*="Card_root__"]`.
    Vite's default hash has no file name → prefer a data attribute or structure + `style`; tell
    the user to map it if nothing stable exists.
  - **styled-components / emotion**: classes are hashes (`sc-…`, `css-…`). Use a
    `data-testid` / `data-component` / `displayName`-derived attribute if the project outputs one
    (babel plugin `displayName` → `Card__Wrapper-sc-…` → `[class*="Card__Wrapper-"]`), else
    structure + `style` fingerprint.
- **Parts**: element classes the same way; props that render children conditionally → `optional`.
- **Variants**: props → classes/attributes on the root (`data-variant="primary"` is ideal).
- **Breakpoints**: Tailwind (v3/v4, see above), CSS Modules `@media`, or theme objects.

## Vue (SFC) / Nuxt

- **Code**: `components/**/<Name>.vue` (Nuxt auto-imports from `components/`); `<template>`,
  `<script setup>`, `<style scoped|module>`.
- **Root**: the template's first element and its static `class`; `:class="{ 'card--featured': featured }"`
  / `:class="[…]"` → variants.
- **Scoped styles** add `data-v-<hash>` attributes — **don't rely on them** (they change per build).
  `<style module>` → hashed classes like CSS Modules (`$style.root`); check `css.modules` config.
- **Breakpoints**: Tailwind, `@media` in `<style>`, or UI-library breakpoints (Vuetify `md` = 960px).

## Svelte / SvelteKit

- **Code**: `src/lib/**/<Name>.svelte` (`src/routes/**` for pages).
- **Classes**: static `class="card"` plus `class:featured={featured}` directives (→ variant
  `.featured`). Svelte scopes styles with `svelte-<hash>` classes — **don't use them**; use the
  authored class names (they're kept alongside the hash).
- **Breakpoints**: `@media` in `<style>` or Tailwind.

## Astro

- **Code**: `src/components/**/<Name>.astro` (frontmatter `---` + template + `<style>`), islands in
  React/Vue/Svelte files (use that framework's rules).
- **Classes**: `class="card"`, `class:list={['card', { 'card--featured': featured }]}`. Scoped styles
  add `astro-<hash>` classes / `data-astro-cid-<hash>` attributes — **don't use them**.
- **Breakpoints**: `@media` in `<style>` or Tailwind.

## WordPress (classic and block themes)

- **Classic themes**: `template-parts/**/*.php`, `patterns/*.php`, theme CSS (`style.css`,
  `assets/css/`). Classes are literal in PHP (`<section class="hero <?php echo esc_attr($mod); ?>">`).
- **Block themes / custom blocks**: `blocks/<name>/block.json` (or `src/blocks/*`) — `name`
  `acme/hero` renders as `.wp-block-acme-hero`; `supports` / `attributes` / `styles`
  (`is-style-<name>` classes → variants). `render.php` or `save.js` has the markup. ACF blocks:
  `acf_register_block_type` / `block.json` with `acf` key.
- **Tokens**: `theme.json` → `--wp--preset--*` / `--wp--custom--*` CSS vars (see Tokens).
- **Ignore**: `wp-container-<n>`, `wp-elements-<hash>`, `wp-block-<n>`-numbered classes and
  `is-layout-*` hashes generated per page.
- **Sites**: `wp-env` → `localhost:8888` (tests `8889`); Local by Flywheel → `<site>.local`; DDEV/Lando as usual.

## Plain HTML / static sites / server templates

- **Code**: `*.html`, includes/partials (Nunjucks, Handlebars, Liquid, Jinja, ERB, Blade), CSS/Sass.
- Same rules: component class → root; element classes → parts; modifiers → variants.
- Breakpoints from `@media` in CSS/Sass (follow mixins and variables to literal values).

## Web components (custom elements)

- **Code**: `customElements.define('site-card', …)` (Lit, Stencil, FAST, vanilla). The tag name is a
  good `root` (`site-card`).
- Inner markup lives in **shadow DOM** — set `deep_scan: true` in project.json so the extension looks
  inside shadow roots. Parts: selectors inside the shadow root (`:scope` is the host); `::part()`
  names are not selectable from outside — select the inner element instead.
- Styles: `static styles = css\`…\`` (Lit), `*.css` next to the component (Stencil `styleUrl`).
  Host sizing uses `:host` rules.
- Without `deep_scan`, the extension reports shadow-DOM components as a blind spot.

## Tailwind v3 vs v4 (quick check)

| | v3 | v4 |
|---|---|---|
| Detect | `tailwind.config.*` with `content`/`theme`; `@tailwind base;` in CSS; `tailwindcss@3` | `@import "tailwindcss";` in CSS; `@theme { … }`; `@tailwindcss/cli|vite|postcss`; `tailwindcss@4` |
| Tokens | compiled to literals → `tokens_mode: "none"` (unless the config references CSS vars) | `@theme` vars → `tokens_mode: "css-vars"` |
| Breakpoints | `theme.screens` (px) | `--breakpoint-*` (rem) |
| Container queries | plugin `@tailwindcss/container-queries` (`@md:` = 28rem) | built-in (`@md:` = `--container-md`) |
| Arbitrary values | `p-[18px]`, `text-[color:var(--x)]` | `p-[18px]`, `text-(--x)`, `text-(length:--x)` |
