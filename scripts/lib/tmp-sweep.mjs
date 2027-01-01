// Finds leftovers in /tmp that are safe to delete: folders that test runs and
// headless browsers leave behind. Nothing removed them, and 8612 day-old ones
// helped fill claude's disk (#89). Only names listed here are ever touched.
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { makeWritable, newestMtime, sizeOf } from './scratch-clean.mjs';

export const MIN_AGE_MS = 24 * 3600 * 1000;

const empty = (dir) => readdirSync(dir).length === 0;
// mkdtemp's 6 random characters. A digit or capital is required, so a folder
// somebody named by hand (`dash-backup`, `storage-export`) is never a match.
const R = '(?=[A-Za-z0-9]{0,5}[A-Z0-9])[A-Za-z0-9]{6}';
const rx = (s) => new RegExp(s.replaceAll('<R>', R));
const profile = (dir) => empty(dir) || ['Local State', 'DevToolsActivePort', 'Default'].some((f) => existsSync(path.join(dir, f)));
const RULES = [
  // Test folders of this and neighbouring projects, from before tests removed their own.
  { match: rx('^(rc-(test|fresh|env|machines|agycfg|names|session)|scratch-(test|outside)|stop-gate|limits-test|remote-(status|cmd)|desk-(cfapi|config|optional|runner)|dash(-(app|check|claude|closed|desk|links|total|usage|users|ver))?|publish-test|claude-(cred|cause|home|build|nature|settings|open|now|user-settings)|d1-build|deploy-(domains|run)|iw|storage)-<R>$') },
  // Headless browsers and local Workers. Chrome also leaves single files.
  { match: /^\.?(com\.google\.Chrome|org\.chromium\.Chromium)\./, files: true },
  { match: rx('^(playwright_(chromium|firefox|webkit)dev_profile-<R>|playwright-artifacts-<R>|miniflare-(assets-)?[0-9a-f]{32}|miniflare-<R>)$') },
  { match: rx('^(shot|every-control|faprobe)--<R>$') },
  // The same tools under another name: only when it is clearly a browser profile.
  { match: rx('^[a-z-]+--<R>$'), only: profile },
  // `mktemp -d` leftovers: only the empty ones, since the name says nothing.
  { match: /^tmp\.[A-Za-z0-9]{10}$/, only: empty },
];

// Mount points, so nothing mounted in a folder is ever emptied through it.
export function mountPoints(procDir = '/proc') {
  return readFileSync(path.join(procDir, 'self', 'mountinfo'), 'utf8').split('\n').map((l) => l.split(' ')[4]).filter(Boolean);
}

// False when the folder holds another user's directory: its age cannot be read
// and a delete would stop halfway. Our own unreadable ones (a test's Go cache)
// are opened when deleting, so their files count towards the age.
function ours(dir, uid, open) {
  const st = lstatSync(dir);
  if (uid !== undefined && st.uid !== uid) return false;
  if (open && (st.mode & 0o700) !== 0o700) chmodSync(dir, st.mode | 0o700);
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  return entries.every((e) => !e.isDirectory() || ours(path.join(dir, e.name), uid, open));
}

// One string holding every path a process has open, is in, or was started with,
// and every bound socket (a running Chrome's socket folder shows up only there).
// Read once: scanning /proc per folder is too slow for thousands of them.
export function pathsInUse(procDir = '/proc') {
  const out = [];
  for (const pid of readdirSync(procDir)) {
    if (!/^\d+$/.test(pid)) continue;
    const base = path.join(procDir, pid);
    const link = (p) => { try { out.push(readlinkSync(p)); } catch { /* gone or not ours */ } };
    link(path.join(base, 'cwd'));
    try { for (const fd of readdirSync(path.join(base, 'fd'))) link(path.join(base, 'fd', fd)); } catch { /* not ours */ }
    for (const f of ['cmdline', 'environ']) { try { out.push(readFileSync(path.join(base, f), 'latin1')); } catch { /* not ours */ } }
  }
  try { out.push(readFileSync(path.join(procDir, 'net', 'unix'), 'latin1')); } catch { /* absent */ }
  return out.join('\n') + '\n';
}

// A path counts only as a whole name: /tmp/dash-abc must not match /tmp/dash-abcd.
const mentions = (blob, dir) => {
  for (let i = blob.indexOf(dir); i >= 0; i = blob.indexOf(dir, i + 1)) {
    if (!/[A-Za-z0-9._-]/.test(blob[i + dir.length] ?? '')) return true;
  }
  return false;
};

// Deletes (with `apply`) every matching entry of this user that nothing has
// changed for a day and no process uses. Returns { removed, kept, failed }.
export function sweep({ root, apply = false, now = Date.now(), procDir = '/proc', uid = process.getuid?.(), minAgeMs = MIN_AGE_MS }) {
  const real = realpathSync(root);
  const inUse = pathsInUse(procDir);
  const removed = [], kept = [], failed = [];
  const mounts = mountPoints(procDir);
  for (const name of readdirSync(real).sort()) {
    const rule = RULES.find((r) => r.match.test(name));
    if (!rule) continue;
    const dir = path.join(real, name);
    try {
      const st = lstatSync(dir);
      if (!(st.isDirectory() || (rule.files && st.isFile())) || (uid !== undefined && st.uid !== uid)) continue;
      if (rule.only && !rule.only(dir)) continue;
      const mounted = mounts.some((m) => m === dir || m.startsWith(dir + '/'));
      if (mounted || mentions(inUse, dir) || (st.isDirectory() && !ours(dir, uid, apply))) { kept.push(dir); continue; }
      if (now - (st.isDirectory() ? newestMtime(dir) : st.mtimeMs) < minAgeMs) { kept.push(dir); continue; }
      const item = { path: dir, bytes: st.isDirectory() ? sizeOf(dir) : st.size };
      if (apply) { makeWritable(dir); rmSync(dir, { recursive: true }); }
      removed.push(item);
    } catch (err) {
      if (err.code !== 'ENOENT') failed.push({ path: dir, error: err.message });
    }
  }
  return { removed, kept, failed };
}
