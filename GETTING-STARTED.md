# live-qa: Getting started

live-qa checks your built components in the browser against the Figma design: spacing, fonts,
sizes, colours, shadows, hover states and accessibility.

It has two parts:

- **Claude Code plugin** (`/qa`): reads Figma and your component code, and writes a **spec** (the
  answer key) for each component.
- **Chrome extension**: finds those components on any page and shows what matches the design and
  what doesn't.

**Nothing is written into your project.** All live-qa data lives in `~/.live-qa/` on your machine.

---

## 1. Requirements

| Requirement | Notes |
|---|---|
| Claude Code | Any recent version |
| Node.js 18+ | Runs the helper scripts (Linux, macOS, Windows) |
| Chrome 116+ | Edge and Brave work too |
| Figma access | Your Figma account must be able to open the design file |
| Figma token | A personal access token. If your project uses the **Figma DS tool** (claude-figma-ds), it's already in the project's `.mcp.json` and nothing else is needed |

No Figma token yet? Figma → avatar → **Settings** → **Security** → **Personal access tokens** →
create one with *File content: read*. Put it in an environment variable `FIGMA_TOKEN`, or in the
project's `.mcp.json` Figma server entry. live-qa never prints or copies it.

---

## 2. Install (once, about 5 minutes)

### 2a. Get the code

```bash
git clone https://github.com/Mspiro/LiveQA-Tool.git ~/.claude/plugins/local/live-qa
```

(Windows: clone into `C:\Users\<you>\.claude\plugins\local\live-qa\`)

### 2b. Install the Claude Code plugin

```bash
claude plugin marketplace add ~/.claude/plugins/local/live-qa
claude plugin install live-qa@live-qa-local
```

### 2c. Add the short `/qa` command

Copy `extras/qa-skill/SKILL.md` to `~/.claude/skills/qa/SKILL.md` (create the `qa` folder).

Then **restart Claude Code**: type `/exit` and start `claude` again.

### 2d. Install the Chrome extension

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the **`extension`** folder inside live-qa. It's the folder
   that contains `manifest.json`. Choosing the parent folder gives an error.
4. Click the puzzle icon in the toolbar and **pin** live-qa.

---

## 3. Set up a project (once per project)

### 3a. Register the project

Open Claude Code in your project folder and run:

```
/live-qa:init
```

It **only reads** the project and detects:

- the framework (Drupal SDC, React/Next, Vue/Nuxt, Svelte, Astro, WordPress, plain HTML);
- where components live;
- the design tokens file (Tailwind v4 `@theme`, `:root` variables, theme.json…);
- breakpoints;
- local site addresses (DDEV, Lando, Vite, Next…);
- the Figma file;
- anything the Figma DS tool created (registry, spec docs, screenshots).

It asks you only about things it isn't sure of, usually which sites to include. The result is
`~/.live-qa/projects/<project>/project.json`.

### 3b. Connect the extension to `~/.live-qa`

1. Click the live-qa icon → **Set up live-qa**. A setup tab opens.
2. Click **Connect folder**.
3. In the file dialog, press **Ctrl+L** (macOS: **Cmd+Shift+G**) and type the path to `.live-qa`
   in your home folder. Or press **Ctrl+H** to show hidden folders.
4. When Chrome asks, choose **Allow on every visit**.
5. The setup page lists your project and its sites.

---

## 4. Create specs

In Claude Code, inside the project:

| Command | What it does |
|---|---|
| `/qa <figma-page-link>` | Maps **every** component on a Figma page to your code in one go, and remembers each link. Best first step. |
| `/qa hero-banner` | Builds the spec for one component. The Figma link is found automatically. |
| `/qa accordion <figma-link>` | First time for a component with no known link. The link is remembered. |
| `/qa flip-card sdg-goals` | Several components at once |
| `/qa` | Coverage: which components have specs, links, or need attention |

Tips:

- **Page links**: in Figma, right-click the page name → **Copy link**. For a single component,
  right-click it → **Copy link to selection**.
- **A link without a page** (just the file): `/qa` lists the pages and asks which one.
- **Changing a link later**: `/qa <component> <new-link>`, or edit
  `~/.live-qa/projects/<project>/figma-links.json`.
- **After changing a design in Figma**: run `/qa <component>` again. It shows what changed before
  replacing the spec.

**Figma quota:** View and Collab seats get only a few Figma API requests per month. live-qa
caches everything. Mapping a page costs 1 request, and all reference images cost 1 request per
batch. After that, building specs costs nothing.

**With the Figma DS tool:** live-qa reuses its registry links, spec docs, screenshots and token.
It never changes anything that tool created.

---

## 5. Check a page

1. Open the live-qa setup tab once after creating or changing specs, so the extension picks them up.
2. Open a page on one of the project's sites.
3. Click the **live-qa** icon. The page is scanned automatically.

What you can do:

| Feature | How |
|---|---|
| See issues | Click a component → its checks are listed: pass / fail / warning |
| Highlight | Click a check → **red** = actual element, **green** = where it should be. **Esc** clears. |
| Why? | On a failing check → shows the CSS rule (file, line, selector) that set the value |
| Figma reference | The design image is shown next to the component |
| Accessibility | **Accessibility** tab → contrast, target size, alt text, headings, axe-core, all colour combinations |
| Missing tokens | **Tokens** tab → CSS variables used but not defined |
| All screen sizes | **Sweep** → checks 375 / 768 / 1024 / 1440px and tags each issue Mobile / Tablet / Desktop / Wide / All sizes |
| Hover / focus | Design tab → **Check states** |
| Accept a difference | On a failing check → **Accept as intentional** + a reason. It stops counting; undo any time. |
| Keep it open | **⧉ Pop out** → a small window you can move anywhere while you use the page |
| Save results | **Export** → JSON report |

### Storybook

Components that aren't in Drupal yet can be checked in Storybook, the same way:

1. Add the Storybook address to `sites` in the project's `project.json`, with its port — e.g. `"localhost:6009"`.
2. Open a story in the normal Storybook UI and click the **live-qa** icon. live-qa finds the story's preview frame and checks the component there. The status line says **Storybook preview** and shows the preview's width.
3. **Sweep** and "view at width" resize the preview frame, not the browser window, so media queries in the story see exactly 375 / 768 / 1024 / 1440px. The frame goes back to its size afterwards.
4. After switching to another story, click **Scan**.

Opening the story on its own (`iframe.html?id=…`) works too — it is then a normal page.

---

## 6. Troubleshooting

| Problem | Fix |
|---|---|
| "Failed to load the script unexpectedly (background.js)" when loading the extension | You picked the wrong folder. Remove it and **Load unpacked** the `extension` folder (the one containing `manifest.json`). |
| Can't see `.live-qa` in the file dialog | It's hidden. Press **Ctrl+L** and type the path, or **Ctrl+H** to show hidden folders. |
| Popup asks for folder access again | Chrome drops access after a restart. Open the setup tab → **Allow**, and choose **Allow on every visit**. |
| New or changed specs don't show | Open the setup tab once. It reloads the specs. |
| A component isn't found on the page | Click **Pick**, click the element, choose **Map this element**, then pick the component. Common for components with no class of their own. |
| "<host> isn't mapped to a live-qa project" | The site isn't in `project.json` → `sites`. Run `/live-qa:init` again or add the host, then open the setup tab. |
| "No specs for <project> yet" | Run `/qa <component>` (or `/qa <figma-page-link>`), then open the setup tab. |
| `/qa` says rate limited (exit 4) | Figma quota is used up. Wait for the reset. `/qa` falls back to spec docs where they exist. |
| `/qa` says token invalid (exit 5) | Create a new Figma token and update `.mcp.json` or `FIGMA_TOKEN`. |
| `/qa` says no access (exit 6) | Your Figma account can't open the file. Ask the owner for access. |
| `/qa` not found | Check `~/.claude/skills/qa/SKILL.md` exists and restart Claude Code. |
| "started debugging this browser" bar | Normal during Sweep, Check states and Why?. It goes away by itself. |
| Checks show **n/a — needs update** | The spec uses a feature your extension version doesn't have. Update live-qa. |
| Extension behaves oddly after an update | `chrome://extensions` → live-qa → reload ↻, then reload the page. |
| Windows: "Disable developer mode extensions" at startup | Dismiss it. It appears for every unpacked extension. |

---

## 7. Updating live-qa

When you get a new version:

1. `cd ~/.claude/plugins/local/live-qa && git pull` (your data in `~/.live-qa/` is not
   affected).
2. Run:
   ```bash
   claude plugin marketplace update live-qa-local && claude plugin update live-qa@live-qa-local
   ```
3. Copy `extras/qa-skill/SKILL.md` to `~/.claude/skills/qa/` again, and restart Claude Code.
4. `chrome://extensions` → live-qa → reload ↻.
5. Run `/qa` with no arguments: it lists specs that should be upgraded.

---

## 8. Where things are

```
~/.claude/plugins/local/live-qa/   ← the tool (what you received)
├── plugin/                        ← Claude Code plugin: /live-qa:init, /live-qa:spec, scripts, docs
├── extension/                     ← Chrome extension (load this folder)
├── extras/qa-skill/               ← the short /qa command
├── README.md                      ← full feature reference
└── GETTING-STARTED.md             ← this guide

~/.live-qa/projects/<project>/     ← your data (never inside the repo)
├── project.json                   ← sites, breakpoints, tokens, Figma file
├── specs/                         ← one answer key per component
├── figma-links.json               ← remembered component → Figma links
├── accepted.json                  ← differences you accepted, with reasons
├── mappings.json                  ← elements you mapped with Pick
├── figma-cache/                   ← saved Figma responses (saves quota)
├── refs/                          ← Figma reference images
└── reports/                       ← exported scans
```

More detail: `README.md` (features), `plugin/docs/spec-format.md` (spec file format),
`plugin/docs/frameworks.md` (per-framework notes).
