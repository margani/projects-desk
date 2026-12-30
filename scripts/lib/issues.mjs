// Issue counts and owner tasks, read from GitHub for every project with a repo.
// A status file is written by that project's own session, so a project with no
// session open kept its old counts: on 2026-11-23 three of them were wrong (one
// by 23 issues) and the page showed them as current. GitHub is the source, so
// the collector reads it and the page lays it over the file. The file is never
// rewritten here: a session may be writing it at the same moment.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { settleLimited } from './apps.mjs';

const run = promisify(execFile);

const COUNTS = 'query($o:String!,$n:String!){repository(owner:$o,name:$n){hasIssuesEnabled open:issues(states:OPEN){totalCount} closed:issues(states:CLOSED){totalCount}}}';

/** "owner/name" from an https GitHub URL; null for anything else. */
export function repoSlug(url) {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url ?? '');
  return m ? `${m[1]}/${m[2]}` : null;
}

const gh = async (args) => (await run('gh', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout;

// Far above any repo here; `gh` pages through the API up to this many.
const MAX_LISTED = 1000;

/** Every open issue of one repo, flat, for the page's list; `mine` marks the owner's. */
async function listOpen(slug, mine, ghImpl) {
  const all = JSON.parse(await ghImpl(['issue', 'list', '-R', slug, '--state', 'open', '--limit', String(MAX_LISTED), '--json', 'title,url,createdAt,updatedAt,labels']));
  if (!Array.isArray(all)) throw new Error('no issue list in the answer');
  const owned = new Set(mine.map((t) => t.url));
  return all.map((i) => ({ title: i.title, url: i.url, created_at: i.createdAt, updated_at: i.updatedAt, labels: (i.labels ?? []).map((l) => l.name), mine: owned.has(i.url) }));
}

/** Counts and the owner's open issues for one repo; throws when GitHub cannot answer. */
export async function readRepo(slug, { ghImpl = gh } = {}) {
  const [owner, name] = slug.split('/');
  const repo = JSON.parse(await ghImpl(['api', 'graphql', '-f', `query=${COUNTS}`, '-f', `o=${owner}`, '-f', `n=${name}`])).data?.repository;
  const open = repo?.open?.totalCount;
  const closed = repo?.closed?.totalCount;
  if (!Number.isInteger(open) || !Number.isInteger(closed)) throw new Error('no issue counts in the answer');
  // `gh issue list` exits non-zero when issues are off (common on forks), which
  // reported a problem on every run (#51). There is nothing to list.
  const mine = repo.hasIssuesEnabled === false ? [] : JSON.parse(await ghImpl(['issue', 'list', '-R', slug, '--state', 'open', '--assignee', '@me', '--limit', '100', '--json', 'title,url']));
  if (!Array.isArray(mine)) throw new Error('no issue list in the answer');
  const issues = open === 0 || repo.hasIssuesEnabled === false ? [] : await listOpen(slug, mine, ghImpl);
  return { open_issues: open, closed_issues: closed, owner_tasks: mine.map(({ title, url }) => ({ title, url })), issues };
}

/**
 * usage/issues.json: { generated_at, projects: { <project>: {...}|null }, problems }.
 * A project GitHub could not answer for is simply absent, so the page keeps the
 * file's numbers for it.
 */
export async function collectIssues(entries, { ghImpl, now = Date.now(), limit = 4 } = {}) {
  const todo = entries.filter((x) => x.ok && repoSlug(x.data.repo_url)).map((x) => ({ project: x.data.project, slug: repoSlug(x.data.repo_url) }));
  const settled = await settleLimited(todo, (t) => readRepo(t.slug, { ghImpl }), limit);
  const projects = {};
  const problems = [];
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') projects[todo[i].project] = s.value;
    else problems.push(`${todo[i].project}: ${String(s.reason?.message ?? s.reason).split('\n')[0].slice(0, 120)}`);
  });
  return { generated_at: new Date(now).toISOString(), projects, problems };
}

/**
 * A project GitHub failed for keeps its last good answer, marked `stale` so the
 * page can say the list is old instead of showing it as current.
 */
export function keepLastGood(issues, previous, entries) {
  for (const [k, v] of Object.entries(previous?.projects ?? {})) {
    if (!(k in issues.projects) && entries.some((x) => x.ok && x.data.project === k)) issues.projects[k] = { ...v, stale: true };
  }
  return issues;
}

/** usage/issues.json: an object, or why it cannot be used. */
export function checkIssues(value) {
  if (value === null || typeof value !== 'object' || value.projects === null || typeof value.projects !== 'object') return 'no projects';
  return null;
}

/** Lays GitHub's numbers over the status entries (mutates entry.data of valid ones). */
export function applyIssues(entries, issues) {
  if (!issues?.projects) return entries;
  for (const x of entries) {
    const g = x.ok ? issues.projects[x.data.project] : null;
    if (!g) continue;
    x.data.open_issues = g.open_issues;
    x.data.closed_issues = g.closed_issues;
    x.data.owner_tasks = g.owner_tasks;
  }
  return entries;
}
