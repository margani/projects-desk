// Every open issue of every project in one flat list (#/issues): the totals on
// the Overview had nothing behind them, so finding the 16 tasks or 24 issues
// meant opening project after project. client.js filters and sorts it.
import { escapeHtml as e, relativeTime } from './render.mjs';

/**
 * @returns {{ rows: object[], missing: {project: string, count: number|null}[], stale: string[], invalid: string[] }}
 *   rows newest update first. A project GitHub's list does not cover still
 *   gives its status file's owner tasks (no dates), and is named in `missing`
 *   with the open issues that are not listed (null: how many is not known).
 *   `stale` shows an older answer; `invalid` status files cannot be read at all.
 */
export function issueRows(entries, issues) {
  const rows = [];
  const missing = [];
  const stale = [];
  const invalid = [];
  for (const { ok, name, data: d } of entries) {
    if (!ok) { invalid.push(name); continue; }
    if (issues?.projects?.[d.project]?.stale) stale.push(d.project);
    const listed = issues?.projects?.[d.project]?.issues;
    const items = Array.isArray(listed) ? listed : d.owner_tasks.map((t) => ({ ...t, mine: true }));
    for (const i of items) rows.push({ labels: [], created_at: null, updated_at: null, ...i, project: d.project });
    if (Array.isArray(listed)) continue;
    if (d.open_issues === null) {
      if (d.repo_url) missing.push({ project: d.project, count: null });
    } else if (d.open_issues > items.length) missing.push({ project: d.project, count: d.open_issues - items.length });
  }
  const time = (r) => Date.parse(r.updated_at) || 0;
  rows.sort((a, b) => time(b) - time(a) || a.project.localeCompare(b.project));
  return { rows, missing, stale, invalid };
}

const option = (value, text) => `<option value="${e(value)}">${e(text)}</option>`;

function row(r, now) {
  const number = /\/issues\/(\d+)\/?$/.exec(r.url)?.[1];
  const updated = r.updated_at
    ? `<span>updated <time datetime="${e(r.updated_at)}" data-rel title="${e(r.updated_at)}">${e(relativeTime(r.updated_at, now))}</time></span>`
    : '';
  const text = `${r.title} ${r.project} ${number ? `#${number}` : ''}`.toLowerCase();
  return `<li data-project="${e(r.project)}" data-updated="${e(r.updated_at ?? '')}" data-created="${e(r.created_at ?? '')}" data-labels="${e(JSON.stringify(r.labels))}" data-text="${e(text)}"${r.mine ? ' data-mine' : ''}><a href="${e(r.url)}" target="_blank" rel="noopener noreferrer"><span class="issue-title" dir="auto">${e(r.title)}</span><span class="issue-meta"><b>${e(r.project)}</b>${number ? `<span>#${number}</span>` : ''}${updated}${r.mine ? '<span class="issue-you">yours</span>' : ''}${r.labels.map((l) => `<span class="issue-label">${e(l)}</span>`).join('')}</span></a></li>`;
}

export function renderIssuesView(entries, issues, now) {
  const { rows, missing, stale, invalid } = issueRows(entries, issues);
  // Every project, also one with no rows: a project's tile must filter to it,
  // not fall back to showing everyone's issues.
  const projects = entries.filter((x) => x.ok).map((x) => x.data.project).sort((a, b) => a.localeCompare(b));
  const note = (text, names) => (names.length ? `<p class="empty">${text}: ${names.map(e).join(', ')}.</p>` : '');
  const labels = [...new Set(rows.flatMap((r) => r.labels))].sort((a, b) => a.localeCompare(b));
  return `<section class="view" data-view="issues" data-title="Open issues" aria-labelledby="h-issues" hidden>
    <a class="back" href="#/overview">← Overview</a>
    <h2 id="h-issues" class="section-label" tabindex="-1">Open issues · <span class="issue-count">${rows.length}</span></h2>
    <form class="issue-filters" role="search">
      <input type="search" name="q" placeholder="Search title, project, #number" aria-label="Search issues">
      <select name="project" aria-label="Project">${option('', 'All projects')}${projects.map((p) => option(p, p)).join('')}</select>
      ${labels.length ? `<select name="label" aria-label="Label">${option('', 'All labels')}${labels.map((l) => option(l, l)).join('')}</select>` : ''}
      <select name="sort" aria-label="Sort by">${[['updated', 'Recently updated'], ['stale', 'Least recently updated'], ['created', 'Newest'], ['oldest', 'Oldest'], ['project', 'Project']].map(([v, t]) => option(v, t)).join('')}</select>
      <label class="issue-mine"><input type="checkbox" name="mine" value="1"> Only mine</label>
    </form>
    ${note('Not listed (no issue list from GitHub)', missing.map((m) => (m.count === null ? m.project : `${m.project} (${m.count})`)))}
    ${note('GitHub did not answer last time, showing an older list', stale)}
    ${note('Not listed (invalid status file)', invalid)}
    <ul class="issue-list">${rows.map((r) => row(r, now)).join('\n')}</ul>
    <p class="empty issue-none"${rows.length ? ' hidden' : ''}>No issue matches.</p>
  </section>`;
}
