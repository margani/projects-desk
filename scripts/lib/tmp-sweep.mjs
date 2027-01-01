// Finds leftovers in /tmp that are safe to delete: folders that test runs and
// headless browsers leave behind. Nothing removed them, and 8612 day-old ones
// helped fill claude's disk (#89). Only names listed here are ever touched.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { makeWritable, newestMtime, sizeOf } from './scratch-clean.mjs';

export const MIN_AGE_MS = 24 * 3600 * 1000;

const empty = (dir) => readdirSync(dir).length === 0;
const RULES = [
  // Test folders of this and neighbouring projects, from before tests removed their own.
  { match: /^(rc-(test|fresh|env|machines|agycfg|names|session)|scratch-(test|outside)|stop-gate|limits-test|remote-(status|cmd)|desk-(cfapi|config|optional|runner)|dash(-[a-z]+)?|publish-test|claude-(cred|cause|home|build|nature|settings|open|now|user-settings)|d1-build|deploy-(domains|run)|iw|storage)-[A-Za-z0-9]{6}$/ },
  // Headless browsers and local Workers.
  { match: /^\.?(com\.google\.Chrome|org\.chromium\.Chromium)\./ },
  { match: /^(playwright[-_].*(profile|artifacts)[-_]|miniflare-)/ },
  { match: /^(shot|every-control|faprobe)--[A-Za-z0-9]{6}$/ },
  // The same tools under another name: only when it is clearly a browser profile.
  { match: /^[a-z-]+--[A-Za-z0-9]{6}$/, only: (dir) => empty(dir) || existsSync(path.join(dir, 'Local State')) },
  // `mktemp -d` leftovers: only the empty ones, since the name says nothing.
  { match: /^tmp\.[A-Za-z0-9]{10}$/, only: empty },
];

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

// Deletes (with `apply`) every matching folder of this user that nothing has
// changed for a day and no process uses. Returns { removed, kept, failed }.
export function sweep({ root, apply = false, now = Date.now(), procDir = '/proc', uid = process.getuid?.(), minAgeMs = MIN_AGE_MS }) {
  const real = realpathSync(root);
  const inUse = pathsInUse(procDir);
  const removed = [], kept = [], failed = [];
  for (const name of readdirSync(real).sort()) {
    const rule = RULES.find((r) => r.match.test(name));
    if (!rule) continue;
    const dir = path.join(real, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
      if (rule.only && !rule.only(dir)) continue;
      if (now - newestMtime(dir) < minAgeMs || mentions(inUse, dir)) { kept.push(dir); continue; }
      const item = { path: dir, bytes: sizeOf(dir) };
      if (apply) { makeWritable(dir); rmSync(dir, { recursive: true }); }
      removed.push(item);
    } catch (err) {
      if (err.code !== 'ENOENT') failed.push({ path: dir, error: err.message });
    }
  }
  return { removed, kept, failed };
}
