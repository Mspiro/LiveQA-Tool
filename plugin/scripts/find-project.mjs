#!/usr/bin/env node
// Finds the live-qa project for the current directory. Node only, works on Linux/macOS/Windows.
// Usage: node find-project.mjs [--project <name>] [--cwd <dir>] [--no-update]
// Match order:
//   1. --project <name>                    → ~/.live-qa/projects/<name>/project.json
//   2. longest `root` that contains cwd    (root is a per-machine hint)
//   3. same `repo` as `git remote get-url origin` in cwd (a clone elsewhere / another machine)
//      → root hint is updated to <git top>/<repo_path> for this machine (unless --no-update)
// Prints JSON: { name, dir, project_json, root, matched_by, note? }. Notes also go to stderr.
// Exit: 0 found, 3 not found ("run /live-qa:init"), 4 ambiguous (several projects; use --project), 2 usage.
// Data dir: $LIVE_QA_HOME, else <home>/.live-qa.

import { readFileSync, writeFileSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve, sep, relative, isAbsolute } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith('--')) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return args[i + 1];
};
const wanted = opt('--project');
const noUpdate = args.includes('--no-update');
const WIN = process.platform === 'win32';
const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
const norm = (p) => {
  const r = real(p).replace(/[\\/]+$/, '');
  return WIN ? r.toLowerCase() : r;
};
const cwd = real(opt('--cwd') || process.cwd());
const base = process.env.LIVE_QA_HOME || join(homedir(), '.live-qa');
const projectsDir = join(base, 'projects');

const out = (p, matched_by, note) => {
  if (note) console.error(`live-qa: ${note}`);
  console.log(JSON.stringify({ name: p.data.name || p.name, dir: p.dir, project_json: p.file, root: p.data.root || null, matched_by, ...(note ? { note } : {}) }, null, 2));
  process.exit(0);
};
const notFound = (why) => {
  console.error(`live-qa: ${why} — run /live-qa:init in the project first.`);
  process.exit(3);
};

// All projects
const projects = [];
if (existsSync(projectsDir)) {
  for (const name of readdirSync(projectsDir)) {
    const file = join(projectsDir, name, 'project.json');
    if (!existsSync(file)) continue;
    try {
      projects.push({ name, dir: join(projectsDir, name), file, data: JSON.parse(readFileSync(file, 'utf8')) });
    } catch (e) {
      console.error(`live-qa: skipping ${file} (${e.message})`);
    }
  }
}

if (wanted) {
  const p = projects.find((x) => x.name === wanted || x.data.name === wanted);
  if (!p) notFound(`no project "${wanted}" in ${projectsDir}`);
  out(p, 'name');
}

// git helpers
const git = (...a) => {
  try {
    return execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};
// git@github.com:org/repo.git, ssh://git@github.com/org/repo, https://user@github.com/org/repo.git → github.com/org/repo
const normRemote = (u) =>
  String(u || '')
    .trim()
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^[^@/]+@/, '')
    .replace(/^([^/:]+):(?!\d+\/)/, '$1/')
    .replace(/^([^/:]+):\d+\//, '$1/')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
// 2. root prefix
const inside = (dir, root) => {
  const d = norm(dir);
  const r = norm(root);
  return d === r || d.startsWith(r + sep);
};
const byRoot = projects
  .filter((p) => typeof p.data.root === 'string' && isAbsolute(p.data.root) && inside(cwd, p.data.root))
  .sort((a, b) => norm(b.data.root).length - norm(a.data.root).length);
if (byRoot.length) {
  const top = byRoot.filter((p) => norm(p.data.root) === norm(byRoot[0].data.root));
  if (top.length > 1) {
    console.error(`live-qa: several projects share root ${byRoot[0].data.root}: ${top.map((p) => p.name).join(', ')} — pass --project <name>.`);
    process.exit(4);
  }
  const hit = byRoot[0];
  const note = hit.data.repo ? undefined : git('remote', 'get-url', 'origin') && `project "${hit.name}" has no "repo" — re-run /live-qa:init so other clones/machines find it`;
  out(hit, 'root', note || undefined);
}

// 3. git remote
const remote = normRemote(git('remote', 'get-url', 'origin'));
if (!remote) notFound(`no project root contains ${cwd} and it has no git remote "origin"`);
const top = real(git('rev-parse', '--show-toplevel') || cwd);
const byRepo = projects
  .filter((p) => p.data.repo && normRemote(p.data.repo) === remote)
  .map((p) => ({ ...p, newRoot: resolve(top, p.data.repo_path || '.') }));
if (!byRepo.length) notFound(`no project matches ${cwd} (root) or ${remote} (repo)`);
// Monorepo: several projects on one repo → the one whose new root contains cwd (longest).
let pick = byRepo.filter((p) => inside(cwd, p.newRoot)).sort((a, b) => b.newRoot.length - a.newRoot.length);
if (pick.length > 1 && pick[0].newRoot === pick[1].newRoot) pick = pick.filter((p) => p.newRoot === pick[0].newRoot);
else pick = pick.slice(0, 1);
if (!pick.length && byRepo.length === 1) pick = byRepo;
if (pick.length !== 1) {
  console.error(`live-qa: several projects use ${remote}: ${(pick.length ? pick : byRepo).map((p) => `${p.name} (${p.data.repo_path || '.'})`).join(', ')} — pass --project <name>.`);
  process.exit(4);
}
const p = pick[0];
const oldRoot = p.data.root;
let note = `matched by repo ${remote}; root on this machine is ${p.newRoot}`;
if (oldRoot && norm(oldRoot) === norm(p.newRoot)) note = undefined;
else {
  p.data.root = p.newRoot;
  if (noUpdate) note += ' (not saved: --no-update)';
  else {
    writeFileSync(p.file, `${JSON.stringify(p.data, null, 2)}\n`);
    note += ` — updated root hint in ${relative(base, p.file) || p.file}${oldRoot ? ` (was ${oldRoot})` : ''}`;
  }
}
out(p, 'repo', note);
