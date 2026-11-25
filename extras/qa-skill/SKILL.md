---
name: qa
description: Short command for live-qa design QA specs. `/qa hero-banner`, `/qa <figma-link>`, `/qa flip-card sdg-goals`, or `/qa` for coverage (incl. outdated specs to upgrade). Creates or refreshes the spec (answer key) the live-qa Chrome extension checks components against. Writes only under ~/.live-qa, never inside the project.
argument-hint: "[component | figma-link] ..."
allowed-tools: Read, Write, Bash, Glob, Grep, AskUserQuestion, mcp__framelink-figma-mcp__get_figma_data
---

This is the short form of the live-qa `spec` skill.

1. **Find the plugin** (`<plugin>`), first match wins:
   - `~/.claude/plugins/local/live-qa/plugin` (source checkout), if it has `skills/spec/SKILL.md`;
   - else the installed copy: the newest version dir under `~/.claude/plugins/cache/*/live-qa/`
     that has `skills/spec/SKILL.md` (compare versions numerically: 0.10.0 > 0.9.2).
   One command that does both, on any OS:
   ```bash
   node -e "const fs=require('fs'),p=require('path'),h=require('os').homedir();const ok=d=>fs.existsSync(p.join(d,'skills','spec','SKILL.md'));let r=p.join(h,'.claude','plugins','local','live-qa','plugin');if(!ok(r)){const c=p.join(h,'.claude','plugins','cache');const v=s=>s.split(/[.-]/).map(n=>parseInt(n)||0);const cand=[];for(const m of fs.existsSync(c)?fs.readdirSync(c):[]){const b=p.join(c,m,'live-qa');if(!fs.existsSync(b))continue;for(const ver of fs.readdirSync(b)){for(const d of [p.join(b,ver),p.join(b,ver,'plugin')])if(ok(d))cand.push({d,ver});}}cand.sort((a,b)=>{const x=v(a.ver),y=v(b.ver);for(let i=0;i<3;i++)if(x[i]!==y[i])return y[i]-x[i];return 0});r=cand[0]?.d||''}console.log(r||'NOT FOUND')"
   ```
   `NOT FOUND` → tell the user to install the plugin (`claude plugin install live-qa@live-qa-local`) and STOP.
2. Read `<plugin>/skills/spec/SKILL.md` and follow it **exactly**, treating the arguments below as
   its input. Its `<skill-base-dir>` is `<plugin>/skills/spec`, so `../../docs/…` and
   `<scripts>` resolve to `<plugin>/docs/…` and `<plugin>/scripts`.
3. Do not ask the user for anything the spec skill's Step 0b can find (Figma links, component names).
   Only ask when sources conflict (Step 0b) or nothing is found.
4. Reference images come from `<plugin>/scripts/figma-images.mjs` (Step 5), never raw curl with the token.

Arguments:

$ARGUMENTS
