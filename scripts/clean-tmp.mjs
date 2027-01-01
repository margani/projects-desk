#!/usr/bin/env node
// Removes day-old test and headless-browser leftovers from /tmp (#89).
//   node scripts/clean-tmp.mjs            dry run: lists what would go (default)
//   node scripts/clean-tmp.mjs --apply    deletes it
//   --root <dir>
// The names it may touch are in scripts/lib/tmp-sweep.mjs. Exit 2 if a delete failed.
import os from 'node:os';
import { sweep } from './lib/tmp-sweep.mjs';

const args = process.argv.slice(2);
const i = args.indexOf('--root');
const apply = args.includes('--apply');
const root = i >= 0 ? args[i + 1] : os.tmpdir();
const { removed, kept, failed } = sweep({ root, apply });
// Not one line per folder: there can be thousands.
if (!apply) for (const r of removed) console.log(`would delete ${r.path}`);
for (const f of failed) console.log(`FAILED ${f.path}: ${f.error}`);
const gb = (removed.reduce((a, r) => a + r.bytes, 0) / 1e9).toFixed(2);
console.log(`${root}: ${apply ? 'removed' : 'would remove'} ${removed.length} (${gb} GB), kept ${kept.length} recent or in use, failed ${failed.length}`);
process.exit(failed.length ? 2 : 0);
