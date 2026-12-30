import test from 'node:test';
import assert from 'node:assert/strict';
import { renderSite } from '../scripts/lib/site.mjs';
import * as lib from '../scripts/lib/issues.mjs';

const status = (project, extra = {}) => JSON.stringify({
  schema_version: 5, project, repo_url: `https://github.com/acme/${project}`, health: 'ok', health_reason: 'fine',
  open_issues: 0, closed_issues: 1, owner_tasks: [], next_steps: [], urls: { production: null, sandbox: null },
  version: { production: null, sandbox: null }, pending_release: { merged_prs: 0, release_pr_url: null }, last_session: '2026-11-23T10:00:00+00:00', summary: 's', links: [], activity: null, ...extra,
});
const item = (project, n, updated, extra = {}) => ({ title: `${project} issue ${n}`, url: `https://github.com/acme/${project}/issues/${n}`, created_at: updated, updated_at: updated, labels: [], mine: false, ...extra });

async function page() {
  const rows = [
    { name: 'alpha', text: status('alpha') },
    { name: 'beta', text: status('beta') },
    { name: 'gamma', text: status('gamma', { open_issues: 3, owner_tasks: [{ title: 'From the file', url: 'https://github.com/acme/gamma/issues/7' }] }) },
  ];
  const issues = { projects: {
    alpha: { open_issues: 2, closed_issues: 1, owner_tasks: [], issues: [item('alpha', 1, '2026-11-01T00:00:00Z'), item('alpha', 2, '2026-11-20T00:00:00Z', { labels: ['bug'] })] },
    beta: { open_issues: 1, closed_issues: 1, owner_tasks: [], issues: [item('beta', 3, '2026-11-10T00:00:00Z', { title: '<script>x</script>', mine: true })] },
  } };
  return (await renderSite({ statusRows: rows, issues, css: '', js: '', now: 0 })).html;
}
const listOf = (html) => html.slice(html.indexOf('<ul class="issue-list">'), html.indexOf('</ul>', html.indexOf('<ul class="issue-list">')));

test('the list is flat across projects, most recently updated first', async () => {
  const list = listOf(await page());
  const urls = [...list.matchAll(/href="https:\/\/github\.com\/acme\/(\w+\/issues\/\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(urls, ['alpha/issues/2', 'beta/issues/3', 'alpha/issues/1', 'gamma/issues/7']);
  assert.doesNotMatch(list, /<script>/);
});

test('the open and task totals open the list, the task one filtered to the owner', async () => {
  const html = await page();
  assert.match(html, /<a class="stat" href="#\/issues"><span class="stat-value">6</);
  assert.match(html, /<a class="stat" href="#\/issues\?mine=1"><span class="stat-value">1</);
  assert.match(html, /href="#\/issues\?project=alpha&amp;mine=1"/);
});

test('a project without a list from GitHub keeps its tasks and is named with what is missing', async () => {
  const html = await page();
  assert.match(listOf(html), /From the file/);
  assert.match(html, /Not listed \(no issue list from GitHub\): gamma \(2\)\./);
});

test('a project with no rows is still a filter choice', async () => {
  const { html } = await renderSite({ statusRows: [{ name: 'quiet', text: status('quiet') }], css: '', js: '', now: 0 });
  assert.match(html, /<option value="quiet">quiet<\/option>/);
});

test('an unknown count, an invalid file and an old list are all named', async () => {
  const entries = [{ name: 'nocount', text: status('nocount', { open_issues: null }) }, { name: 'broken', text: '{' }, { name: 'old', text: status('old') }];
  const issues = { projects: { old: { open_issues: 0, closed_issues: 1, owner_tasks: [], issues: [] } } };
  const marked = lib.keepLastGood({ projects: {} }, issues, [{ ok: true, data: { project: 'old' } }]);
  const { html } = await renderSite({ statusRows: entries, issues: marked, css: '', js: '', now: 0 });
  assert.match(html, /Not listed \(no issue list from GitHub\): nocount\./);
  assert.match(html, /showing an older list: old\./);
  assert.match(html, /Not listed \(invalid status file\): broken\./);
});
