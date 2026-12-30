import test from 'node:test';
import assert from 'node:assert/strict';
import { repoSlug, readRepo, collectIssues, applyIssues, checkIssues } from '../scripts/lib/issues.mjs';
import { renderSite } from '../scripts/lib/site.mjs';

const status = (project, extra = {}) => JSON.stringify({
  schema_version: 5, project, repo_url: `https://github.com/acme/${project}`, health: 'ok', health_reason: 'fine',
  open_issues: 0, closed_issues: 1, owner_tasks: [], next_steps: [], urls: { production: null, sandbox: null },
  version: { production: null, sandbox: null }, pending_release: { merged_prs: 0, release_pr_url: null }, last_session: '2026-11-23T10:00:00+00:00', summary: 's', links: [], activity: null, ...extra,
});

const fakeGh = (counts) => async (args) => {
  if (args[0] === 'api') {
    const repo = args.find((a) => a.startsWith('n=')).slice(2);
    if (!counts[repo]) throw new Error('HTTP 404');
    return JSON.stringify({ data: { repository: { open: { totalCount: counts[repo].open }, closed: { totalCount: counts[repo].closed } } } });
  }
  const repo = args[args.indexOf('-R') + 1].split('/')[1];
  return JSON.stringify(args.includes('--assignee') ? counts[repo].mine ?? [] : counts[repo].all ?? []);
};

test('repoSlug reads github https urls only', () => {
  assert.equal(repoSlug('https://github.com/acme/app'), 'acme/app');
  assert.equal(repoSlug('https://github.com/acme/app.git'), 'acme/app');
  assert.equal(repoSlug('https://example.com/acme/app'), null);
  assert.equal(repoSlug(null), null);
});

const issue = (n, extra = {}) => ({ title: `Issue ${n}`, url: `https://github.com/acme/app/issues/${n}`, createdAt: '2026-11-01T00:00:00Z', updatedAt: `2026-11-0${n}T00:00:00Z`, labels: [], ...extra });

test('readRepo returns counts, the owner tasks and every open issue', async () => {
  const mine = [{ title: 'Issue 2', url: 'https://github.com/acme/app/issues/2' }];
  const gh = fakeGh({ app: { open: 2, closed: 25, mine, all: [issue(1, { labels: [{ name: 'bug' }] }), issue(2)] } });
  const out = await readRepo('acme/app', { ghImpl: gh });
  assert.equal(out.open_issues, 2);
  assert.equal(out.closed_issues, 25);
  assert.deepEqual(out.owner_tasks, mine);
  assert.deepEqual(out.issues.map((i) => [i.title, i.mine, i.labels, i.updated_at]), [
    ['Issue 1', false, ['bug'], '2026-11-01T00:00:00Z'],
    ['Issue 2', true, [], '2026-11-02T00:00:00Z'],
  ]);
});

test('collectIssues skips a repo GitHub cannot answer for and says so', async () => {
  const entries = [{ ok: true, data: { project: 'app', repo_url: 'https://github.com/acme/app' } }, { ok: true, data: { project: 'gone', repo_url: 'https://github.com/acme/gone' } }, { ok: true, data: { project: 'norepo', repo_url: null } }];
  const out = await collectIssues(entries, { ghImpl: fakeGh({ app: { open: 1, closed: 2 } }), now: 0 });
  assert.deepEqual(Object.keys(out.projects), ['app']);
  assert.equal(out.problems.length, 1);
  assert.match(out.problems[0], /^gone: /);
});

test('the page shows GitHub numbers over a stale status file, and keeps the file where GitHub is silent', async () => {
  const issues = { projects: { app: { open_issues: 7, closed_issues: 40, owner_tasks: [{ title: 'Approve release', url: 'https://github.com/acme/app/issues/5' }] } } };
  assert.equal(checkIssues(issues), null);
  const rows = [{ name: 'app', text: status('app', { open_issues: 0, closed_issues: 17 }) }, { name: 'other', text: status('other', { open_issues: 4 }) }];
  const { entries, html } = await renderSite({ statusRows: rows, issues, css: '', js: '', now: 0 });
  const app = entries.find((e) => e.name === 'app').data;
  assert.equal(app.open_issues, 7);
  assert.equal(app.closed_issues, 40);
  assert.equal(app.owner_tasks[0].title, 'Approve release');
  assert.equal(entries.find((e) => e.name === 'other').data.open_issues, 4);
  assert.match(html, /Approve release/);
});

test('applyIssues leaves a broken status entry alone and tolerates no data', () => {
  const bad = [{ ok: false, name: 'x', problems: ['bad'] }];
  assert.equal(applyIssues(bad, { projects: { x: { open_issues: 1 } } }), bad);
  assert.equal(applyIssues(bad, null), bad);
  assert.match(checkIssues({}), /no projects/);
});

test('a repo with issues disabled has no owner tasks and is not a problem', async () => {
  // `gh issue list` refuses such a repo, which put a problem on every usage run (#51).
  const ghImpl = async (args) => {
    if (args[0] === 'api') return JSON.stringify({ data: { repository: { hasIssuesEnabled: false, open: { totalCount: 0 }, closed: { totalCount: 0 } } } });
    throw new Error("the 'acme/fork' repository has disabled issues");
  };
  const out = await collectIssues([{ ok: true, data: { project: 'fork', repo_url: 'https://github.com/acme/fork' } }], { ghImpl, now: 0 });
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.projects.fork, { open_issues: 0, closed_issues: 0, owner_tasks: [], issues: [] });
});
