import { getSavedRoot, pickRoot, permission, cacheProjects, siteOverlaps, sitePatternText } from '../lib/fs.js';

const status = document.getElementById('status');
const grant = document.getElementById('grant');
const connect = document.getElementById('connect');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const wantsGrant = new URLSearchParams(location.search).has('grant');

async function refresh() {
  const root = await getSavedRoot();
  if (!root) {
    grant.hidden = true;
    connect.classList.add('primary');
    status.innerHTML = '<p class="muted">No folder connected yet.</p>';
    return;
  }
  const p = await permission(root);
  grant.hidden = p === 'granted';
  grant.classList.toggle('primary', p !== 'granted');
  connect.classList.toggle('primary', false);
  connect.textContent = 'Choose a different folder';
  if (p !== 'granted') {
    status.innerHTML = `<p>Connected to <code>${esc(root.name)}</code>. Click <strong>Allow access</strong>. If Chrome offers <strong>"Allow on every visit"</strong>, pick it so it stops asking.</p>`;
    return;
  }
  status.innerHTML = '<p class="muted">Reading specs…</p>';
  const { projects, errors } = await cacheProjects(root);
  // Site patterns that more than one project can claim: the popup picks the most specific one and
  // shows a switcher, but identical patterns are ambiguous — flag them here.
  const overlaps = siteOverlaps(projects);
  const flagged = (name, pattern) => overlaps.filter((o) => (o.a.project === name && o.a.pattern === pattern) || (o.b.project === name && o.b.pattern === pattern));
  const siteCell = (pr) =>
    (pr.sites || [])
      .map(sitePatternText)
      .map((s) => {
        const hits = flagged(pr.name, s);
        if (!hits.length) return `<code>${esc(s)}</code>`;
        const same = hits.some((o) => o.kind === 'same');
        const other = hits.map((o) => (o.a.project === pr.name && o.a.pattern === s ? o.b : o.a)).map((x) => `${x.project} (${x.pattern})`);
        return `<code class="${same ? 'error' : 'warn'}" title="${esc(`${same ? 'Same pattern as' : 'Overlaps with'}: ${other.join(', ')}`)}">${esc(s)} ⚠</code>`;
      })
      .join(', ') || '<span class="muted">none</span>';
  status.innerHTML = `
    <p>✓ Connected to <code>${esc(root.name)}</code>, and specs are cached.</p>
    ${projects.length
      ? `<table><thead><tr><th>Project</th><th>Sites</th><th>Specs</th></tr></thead><tbody>${projects
          .map((pr) => `<tr><td><code>${esc(pr.name)}</code></td><td>${siteCell(pr)}</td><td>${pr.specs}</td></tr>`)
          .join('')}</tbody></table>
         ${overlaps.length
           ? `<div class="overlaps"><p><strong>Overlapping sites</strong> — a page matching both goes to the more specific pattern (port + path &gt; port &gt; host &gt; wildcard); the popup lets you switch. Identical patterns can't be told apart: add a port or path in project.json.</p><ul>${overlaps
               .map((o) => `<li class="${o.kind === 'same' ? 'error' : ''}"><code>${esc(o.a.project)}</code> <code>${esc(o.a.pattern)}</code> ${o.kind === 'same' ? '= same pattern as' : '↔ overlaps'} <code>${esc(o.b.project)}</code> <code>${esc(o.b.pattern)}</code></li>`)
               .join('')}</ul></div>`
           : ''}
         <p><strong>All set.</strong> You can close this tab, open a page on one of these sites and click the <strong>live-qa</strong> icon.</p>`
      : '<p>No projects found. Run <code>/live-qa:init</code> in your project with Claude, then reload this page.</p>'}
    ${[...errors, ...projects.flatMap((pr) => pr.errors.map((e) => `${pr.name}: ${e}`))].map((e) => `<p class="error">${esc(e)}</p>`).join('')}`;
}

connect.onclick = async () => {
  try {
    await pickRoot();
    await refresh();
  } catch (e) {
    if (e.name !== 'AbortError') status.innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
};
grant.onclick = async () => {
  const root = await getSavedRoot();
  if (root && (await permission(root, true)) === 'granted') refresh();
};

refresh().then(() => wantsGrant && !grant.hidden && grant.focus());
