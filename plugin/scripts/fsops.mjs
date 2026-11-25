#!/usr/bin/env node
// Cross-platform file operations for the live-qa skills (instead of cp / mkdir -p / mv).
// Paths may start with ~ (expanded with os.homedir(), also on Windows). Sources may use * and ?
// in the last path segment (expanded here, so it works without a POSIX shell).
//
//   node fsops.mjs mkdir <dir> [dir ...]                 mkdir -p
//   node fsops.mjs copy <src> [src ...] <dest>           files or dirs (recursive); dest is a dir
//                                                        when it exists, ends with / or \, or there
//                                                        are several sources
//   node fsops.mjs move <src> <dest>                     rename (copy + delete across devices)
//   node fsops.mjs promote <draft> <target> [--backup <dir>]
//        replace <target> with <draft> (file or dir); an existing target is first copied to
//        <dir>/<name>.<timestamp><ext> (default: <target's parent>/../specs-backup)
//
// Prints one line per operation. Exit: 0 ok, 1 failure (nothing half-done where avoidable), 2 usage.

import { cpSync, mkdirSync, renameSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname, basename, extname } from 'node:path';

const [cmd, ...rest] = process.argv.slice(2);
const expand = (p) => resolve(p === '~' ? homedir() : p.replace(/^~(?=[\\/])/, homedir()));
const isDir = (p) => existsSync(p) && statSync(p).isDirectory();
const usage = () => {
  console.error('Usage: node fsops.mjs mkdir <dir...> | copy <src...> <dest> | move <src> <dest> | promote <draft> <target> [--backup <dir>]');
  process.exit(2);
};
const fail = (m) => {
  console.error(`fsops: ${m}`);
  process.exit(1);
};

function glob(p) {
  const full = expand(p);
  const name = basename(full);
  if (!/[*?]/.test(name)) return [full];
  const dir = dirname(full);
  if (!isDir(dir)) return [];
  const re = new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => join(dir, f));
}

function moveOne(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameSync(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV' && e.code !== 'EPERM') throw e;
    cpSync(src, dest, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
}

try {
  if (cmd === 'mkdir') {
    if (!rest.length) usage();
    for (const d of rest) {
      mkdirSync(expand(d), { recursive: true });
      console.log(`mkdir ${expand(d)}`);
    }
  } else if (cmd === 'copy') {
    if (rest.length < 2) usage();
    const destArg = rest[rest.length - 1];
    const dest = expand(destArg);
    const srcs = rest.slice(0, -1).flatMap(glob);
    if (!srcs.length) fail(`nothing matches ${rest.slice(0, -1).join(' ')}`);
    for (const s of srcs) if (!existsSync(s)) fail(`missing source ${s}`);
    const intoDir = srcs.length > 1 || /[\\/]$/.test(destArg) || isDir(dest) || rest.slice(0, -1).some((s) => /[*?]/.test(basename(s)));
    if (intoDir) mkdirSync(dest, { recursive: true });
    else mkdirSync(dirname(dest), { recursive: true });
    for (const s of srcs) {
      const to = intoDir ? join(dest, basename(s)) : dest;
      cpSync(s, to, { recursive: true, force: true });
      console.log(`copy ${s} → ${to}`);
    }
  } else if (cmd === 'move') {
    if (rest.length !== 2) usage();
    const [src, destArg] = rest.map(expand);
    if (!existsSync(src)) fail(`missing source ${src}`);
    const to = /[\\/]$/.test(rest[1]) || isDir(destArg) ? join(destArg, basename(src)) : destArg;
    if (existsSync(to)) fail(`${to} exists — use promote to replace it with a backup`);
    moveOne(src, to);
    console.log(`move ${src} → ${to}`);
  } else if (cmd === 'promote') {
    const bi = rest.indexOf('--backup');
    const backupArg = bi >= 0 ? rest[bi + 1] : null;
    const pos = rest.filter((_, i) => bi < 0 || (i !== bi && i !== bi + 1));
    if (pos.length !== 2 || (bi >= 0 && !backupArg)) usage();
    const [draft, target] = pos.map(expand);
    if (!existsSync(draft)) fail(`missing draft ${draft}`);
    if (existsSync(target)) {
      const backupDir = backupArg ? expand(backupArg) : join(dirname(target), '..', 'specs-backup');
      mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const ext = isDir(target) ? '' : extname(target);
      let bak = join(backupDir, `${basename(target, ext)}.${stamp}${ext}`);
      for (let n = 1; existsSync(bak); n++) bak = join(backupDir, `${basename(target, ext)}.${stamp}-${n}${ext}`);
      cpSync(target, bak, { recursive: true });
      console.log(`backup ${target} → ${bak}`);
      rmSync(target, { recursive: true, force: true });
    }
    moveOne(draft, target);
    console.log(`promote ${draft} → ${target}`);
  } else usage();
} catch (e) {
  fail(e.message);
}
