#!/usr/bin/env node
// Removes old Claude Code session scratchpads that no live session can own.
//   node scripts/clean-scratch.mjs            dry run: lists what would go (default)
//   node scripts/clean-scratch.mjs --apply    deletes it
//   --verbose  also list the kept folders and why
//   --root <dir>  --sessions <dir>  --min-age-days <n>
// Rules are in scripts/lib/scratch-clean.mjs. Exit 0 when it finished, 2 when a
// rule could not be checked (nothing in doubt is ever deleted).
import os from 'node:os';
import path from 'node:path';
import { plan, apply } from './lib/scratch-clean.mjs';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const uid = process.getuid?.();
const root = opt('--root') ?? path.join(process.env.TMPDIR ?? '/tmp', `claude-${uid}`, 's');
const sessionsDir = opt('--sessions') ?? path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'sessions');
const days = opt('--min-age-days');
const opts = days ? { minAgeMs: Number(days) * 86400000 } : {};
if (days && !(Number(days) >= 1)) { console.error('--min-age-days needs a number of at least 1'); process.exit(2); }

// Not deleted by this script; shown so the owner sees where the rest of the disk is.
for (const d of ['.cache', '.npm']) {
  try { console.log(`other ~/${d}: ${((await import('./lib/scratch-clean.mjs')).sizeOf(path.join(os.homedir(), d)) / 1e9).toFixed(2)} GB (not touched)`); } catch { /* absent */ }
}
const gb = (b) => (b / 1e9).toFixed(2) + ' GB';
const result = plan({ root, sessionsDir, uid, opts });
for (const p of result.problems) console.log(`PROBLEM ${p}`);
const del = result.items.filter((i) => !i.keep);
const keep = result.items.filter((i) => i.keep);
for (const i of del) console.log(`${args.includes('--apply') ? 'DELETE' : 'would delete'} ${i.path}  ${gb(i.bytes)}  (${i.reason})`);
if (args.includes('--verbose')) for (const i of keep) console.log(`kept ${i.path}  ${gb(i.bytes)}  (${i.reason})`);
console.log(`${keep.length} kept (${gb(keep.reduce((a, i) => a + i.bytes, 0))}), ${del.length} deletable (${gb(del.reduce((a, i) => a + i.bytes, 0))})`);
if (!result.items.length && !result.problems.length) console.log('nothing found under ' + root);
if (args.includes('--apply')) {
  const { removed, failed } = apply(result, { uid });
  for (const f of failed) console.log(`FAILED ${f.path}: ${f.error}`);
  console.log(`removed ${removed.length}, failed ${failed.length}, freed ${gb(removed.reduce((a, i) => a + i.bytes, 0))}`);
  if (failed.length) process.exit(2);
}
process.exit(result.problems.length ? 2 : 0);
