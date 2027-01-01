// Finds old Claude Code session scratchpads (/tmp/claude-<uid>/s/<12 digits>/)
// that are safe to delete. Nothing removes them otherwise: on 2026-12-25 107 of
// them held 9.8 GB of claude's 63 GB root disk.
//
// A scratchpad belongs to a session but nothing in the session file names it.
// What does match: the folder is created when the session starts, so its birth
// time equals the session file's `startedAt` (checked on hub, chogan and 8
// others, to the second). That is the owner rule here: never touch a folder
// that could belong to a live session. Several folders can share one second;
// all of them are kept, so the rule errs towards keeping.
import { readdirSync, readFileSync, lstatSync, readlinkSync, rmSync, realpathSync, existsSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const DEFAULTS = {
  // A session that was cleared or resumed may own a folder born after its start, which the
  // birth rule cannot see; only this age protects it, so it is generous (found by the #67 check).
  minAgeMs: 3 * 24 * 3600 * 1000, // newest file in the folder must be older than this
  birthBeforeMs: 10_000, // a live session's folder is born at startedAt ...
  birthAfterMs: 120_000, // ... or a little later
};

const ID = /^\d{12}$/;

// Newest mtime of the folder and everything below it, without following links.
export function newestMtime(dir) {
  let newest = lstatSync(dir).mtimeMs;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (e.isDirectory()) stack.push(p);
    }
  }
  return newest;
}

export function sizeOf(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      try {
        const st = lstatSync(p);
        total += st.blocks * 512;
        if (e.isDirectory()) stack.push(p);
      } catch { /* vanished while reading */ }
    }
  }
  return total;
}

// Live sessions from <config>/sessions/<pid>.json: a file counts only while its
// pid is alive, because crashed sessions leave their files behind.
export function liveSessions(sessionsDir, procDir = '/proc') {
  const out = [];
  let names;
  try { names = readdirSync(sessionsDir); } catch { return { sessions: out, readable: false }; }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    const pid = n.slice(0, -5);
    if (!existsSync(path.join(procDir, pid))) continue;
    try {
      const j = JSON.parse(readFileSync(path.join(sessionsDir, n), 'utf8'));
      if (Number.isFinite(j.startedAt)) out.push({ pid: Number(pid), startedAt: j.startedAt, name: j.name ?? '' });
    } catch {
      // A live pid whose file cannot be read: its start is unknown, so the
      // caller must keep everything.
      out.push({ pid: Number(pid), startedAt: null, name: '' });
    }
  }
  return { sessions: out, readable: true };
}

// Number of running `claude` processes of this user. An empty sessions folder
// next to running sessions means the wrong folder was read (another
// CLAUDE_CONFIG_DIR), and then no birth-time protection exists at all.
export function claudeProcesses(procDir = '/proc', uid = process.getuid?.()) {
  let n = 0;
  let pids;
  try { pids = readdirSync(procDir).filter((p) => /^\d+$/.test(p)); } catch { return 0; }
  for (const pid of pids) {
    try {
      if (uid !== undefined && lstatSync(path.join(procDir, pid)).uid !== uid) continue;
      if (readFileSync(path.join(procDir, pid, 'comm'), 'utf8').trim() === 'claude') n++;
    } catch { /* gone */ }
  }
  return n;
}

// True when a live process of this user points at `dir`: cwd, an open file,
// or its command line / environment (a shell started with the path in it).
export function referencedByProcess(dir, procDir = '/proc', uid = process.getuid?.()) {
  let pids;
  try { pids = readdirSync(procDir).filter((p) => /^\d+$/.test(p)); } catch { return null; }
  const prefix = dir + path.sep;
  const hit = (s) => s === dir || s.startsWith(prefix) || s.includes(dir + '/') || s.endsWith(dir);
  for (const pid of pids) {
    const base = path.join(procDir, pid);
    try {
      if (uid !== undefined && lstatSync(base).uid !== uid) continue;
      if (hit(readlinkSync(path.join(base, 'cwd')))) return true;
    } catch { /* gone or not ours */ }
    try {
      for (const fd of readdirSync(path.join(base, 'fd'))) {
        try { if (hit(readlinkSync(path.join(base, 'fd', fd)))) return true; } catch { /* closed */ }
      }
    } catch { /* not readable */ }
    for (const f of ['cmdline', 'environ']) {
      try { if (readFileSync(path.join(base, f), 'latin1').includes(dir)) return true; } catch { /* not readable */ }
    }
  }
  return false;
}

// Returns { root, items, problems }. Each item: { id, path, bytes, keep, reason }.
// `keep` is true unless every rule allows deletion. A rule that cannot be
// evaluated keeps the folder (and is listed in `problems`).
export function plan({ root, sessionsDir, now = Date.now(), procDir = '/proc', uid = process.getuid?.(), opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  const problems = [];
  const items = [];
  let rootStat;
  try { rootStat = lstatSync(root); } catch { return { root, items, problems: [`${root}: not found`] }; }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { root, items, problems: [`${root}: not a plain directory`] };
  if (uid !== undefined && rootStat.uid !== uid) return { root, items, problems: [`${root}: owned by another user`] };

  const { sessions, readable } = liveSessions(sessionsDir, procDir);
  if (!readable) problems.push(`${sessionsDir}: cannot read; keeping every folder`);
  if (sessions.some((s) => s.startedAt === null)) problems.push('a live session file is unreadable; keeping every folder');
  if (readable && sessions.length === 0 && claudeProcesses(procDir, uid) > 0) problems.push(`${sessionsDir}: no live session files but claude is running; wrong folder? keeping every folder`);
  const keepAll = (readable && sessions.length === 0 && claudeProcesses(procDir, uid) > 0) || !readable || sessions.some((s) => s.startedAt === null);

  for (const name of readdirSync(root).sort()) {
    const p = path.join(root, name);
    const item = { id: name, path: p, bytes: 0, keep: true, reason: '' };
    items.push(item);
    let st;
    try { st = lstatSync(p); } catch { item.reason = 'vanished'; continue; }
    if (!ID.test(name) || !st.isDirectory() || st.isSymbolicLink()) { item.reason = 'not a plain scratchpad folder'; continue; }
    if (uid !== undefined && st.uid !== uid) { item.reason = 'owned by another user'; continue; }
    item.bytes = sizeOf(p);
    if (keepAll) { item.reason = 'live sessions could not be read'; continue; }
    const born = st.birthtimeMs;
    if (!born) { item.reason = 'birth time unknown'; continue; }
    const owner = sessions.find((s) => born >= s.startedAt - o.birthBeforeMs && born <= s.startedAt + o.birthAfterMs);
    if (owner) { item.reason = `created at the start of live session "${owner.name}" (pid ${owner.pid})`; continue; }
    const newest = newestMtime(p);
    if (now - newest < o.minAgeMs) { item.reason = `changed ${Math.round((now - newest) / 3600000)} h ago`; continue; }
    const ref = referencedByProcess(p, procDir, uid);
    if (ref === null) { problems.push(`${procDir}: cannot scan processes; keeping ${name}`); item.reason = 'processes could not be scanned'; continue; }
    if (ref) { item.reason = 'in use by a running process'; continue; }
    item.keep = false;
    item.reason = `unused, last change ${Math.round((now - newest) / 86400000)} d ago`;
  }
  return { root, items, problems };
}

// Go's module cache and some tools leave read-only (even mode 0) directories,
// and rmSync then fails with EACCES halfway, leaving a half-deleted folder
// whose fresh mtime keeps it for another 3 days. Owner-write is restored on
// the directories of the one tree being deleted, never following symlinks.
export function makeWritable(dir) {
  let st;
  try { st = lstatSync(dir); } catch { return; }
  if (!st.isDirectory()) return;
  try { chmodSync(dir, st.mode | 0o700); } catch { return; }
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) makeWritable(path.join(dir, e.name));
}

// A folder holding directories of another user (a Go cache written by root, a
// web server's www-data site folders) cannot be emptied or even read by us, and
// the daily run failed on two of them every day (#89).
function hasForeignDirs(dir, uid) {
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    if (uid !== undefined && lstatSync(d).uid !== uid) return true;
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) stack.push(path.join(d, e.name));
  }
  return false;
}

// Deletes such a folder as root (`sudo -n`, never a password prompt). `plan`
// could not look inside, and could not see what other users' processes use, so
// both are checked again with what root and /proc can tell, before anything is
// deleted: a partial delete would leave fresh timestamps behind.
function removeAsRoot(real, { sudo = ['sudo', '-n'], docker = 'docker', procDir = '/proc', now = Date.now(), minAgeMs = DEFAULTS.minAgeMs }) {
  const run = (...a) => execFileSync(sudo[0], [...sudo.slice(1), ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
  if (referencedByProcess(real, procDir, undefined) !== false) throw new Error('used by a process of another user, or not checkable');
  let mounts = '';
  try { mounts = readFileSync(path.join(procDir, 'self', 'mountinfo'), 'utf8'); } catch { throw new Error('mounts cannot be checked'); }
  if (mounts.split('\n').some((l) => l.split(' ')[4] === real || l.split(' ')[4]?.startsWith(real + '/'))) throw new Error('something is mounted inside');
  // As ourselves, another user's cwd and open files are unreadable, so root looks.
  // Only each process's links, not all of /proc: parts of it (tty/driver) are
  // closed even to root inside a container, and the scan then always failed.
  const starts = readdirSync(procDir).filter((p) => /^\d+$/.test(p)).flatMap((p) => ['cwd', 'exe', 'fd'].map((f) => path.join(procDir, p, f)));
  let links = '';
  if (starts.length) {
    try { links = run('find', ...starts, '-maxdepth', '1', '(', '-lname', real, '-o', '-lname', `${real}/*`, ')'); }
    catch (err) {
      // Processes end while find reads them; anything else means it did not look.
      if (err.status !== 1 || String(err.stderr).split('\n').some((l) => l && !l.includes('No such file'))) throw err;
      links = err.stdout;
    }
  }
  if (links.trim()) throw new Error(`open in a process: ${links.trim().split('\n')[0]}`);
  // A container's bind mount is not in our mount table. Stopped ones count too.
  let hasDocker = true;
  try { execFileSync(docker, ['--version'], { stdio: 'ignore' }); } catch (err) { if (err.code !== 'ENOENT') throw err; hasDocker = false; }
  if (hasDocker) {
    const ids = run(docker, 'ps', '-aq').split('\n').filter(Boolean);
    const sources = ids.length ? run(docker, 'inspect', '-f', '{{range .Mounts}}{{println .Source}}{{end}}', ...ids).split('\n') : [];
    if (sources.some((m) => m === real || m.startsWith(real + '/'))) throw new Error('a container mounts something inside');
  }
  const recent = run('find', real, '-newermt', `@${Math.floor((now - minAgeMs) / 1000)}`, '-print', '-quit');
  if (recent.trim()) throw new Error(`changed recently inside: ${recent.trim()}`);
  run('rm', '-rf', '--one-file-system', '--', real);
}

// Deletes the folders `plan` marked as not kept. Each is re-checked right before
// removal (realpath still inside root, still a plain directory, no process
// started using it meanwhile). Returns { removed, failed }.
export function apply(result, ctx) {
  const removed = [];
  const failed = [];
  const rootReal = realpathSync(result.root);
  for (const it of result.items) {
    if (it.keep) continue;
    try {
      const st = lstatSync(it.path);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('not a plain directory any more');
      const real = realpathSync(it.path);
      if (path.dirname(real) !== rootReal || !ID.test(path.basename(real))) throw new Error('outside the scratchpad root');
      if (referencedByProcess(real, ctx?.procDir, ctx?.uid) !== false) throw new Error('now in use or not checkable');
      let foreign;
      try { foreign = hasForeignDirs(real, ctx?.uid); } catch (err) { if (!['EACCES', 'EPERM'].includes(err.code)) throw err; foreign = true; }
      if (foreign) removeAsRoot(real, ctx ?? {});
      else {
        try { rmSync(real, { recursive: true, force: false }); }
        catch (err) {
          if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(err.code)) throw err; // macOS reports ENOTEMPTY when a child could not be unlinked
          makeWritable(real);
          rmSync(real, { recursive: true, force: false });
        }
      }
      removed.push(it);
    } catch (err) {
      failed.push({ ...it, error: err.message });
    }
  }
  return { removed, failed };
}
