// What the daily sweep of /tmp may delete (#89). Each test builds its own root
// and fake /proc. The rule under test is mostly "keep".
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sweep } from '../scripts/lib/tmp-sweep.mjs';
import { tempDirSync } from './helpers/tmp.mjs';

function world() {
  const dir = realpathSync(tempDirSync('scratch-test-'));
  const root = join(dir, 'root'), procDir = join(dir, 'proc');
  mkdirSync(root); mkdirSync(join(procDir, 'self'), { recursive: true });
  writeFileSync(join(procDir, 'self', 'mountinfo'), '');
  const old = new Date(Date.now() - 3 * 86400000);
  const make = (name, files = ['f'], age = old) => {
    const p = join(root, name);
    mkdirSync(p);
    for (const f of files) { writeFileSync(join(p, f), 'x'); utimesSync(join(p, f), age, age); }
    utimesSync(p, age, age);
    return p;
  };
  return { dir, root, procDir, old, make, run: (opts) => sweep({ root, procDir, apply: true, ...opts }) };
}

test('day-old test and browser leftovers are removed', () => {
  const w = world();
  const gone = [
    w.make('rc-test-Ab12Cd'), w.make('dash-app-Ab12Cd'), w.make('com.google.Chrome.03beeU'), w.make('miniflare-Ab12Cd'),
    w.make('playwright_chromiumdev_profile-Ab12Cd'), w.make('shot--Ab12Cd'), w.make('pub--Ab12Cd', ['Local State']), w.make('probe--Qi6NgD', ['DevToolsActivePort']),
    w.make('tmp.00R7ciZuqt', []),
  ];
  const single = join(w.root, '.com.google.Chrome.Ab12Cd');
  writeFileSync(single, 'x'); utimesSync(single, w.old, w.old); gone.push(single);
  const r = w.run();
  assert.equal(r.failed.length, 0, JSON.stringify(r.failed));
  assert.equal(r.removed.length, gone.length);
  for (const p of gone) assert.equal(existsSync(p), false, p);
});

test('other names, recent folders, full tmp.* folders and plain files are kept', () => {
  const w = world();
  const keep = [
    w.make('claude-1000'), w.make('my-notes'), w.make('tmp.00R7ciZuqt'), w.make('pub--Ab12Cd'),
    w.make('rc-test-new123', ['f'], new Date()),
  ];
  const file = join(w.root, 'rc-test-File12');
  writeFileSync(file, 'x'); utimesSync(file, w.old, w.old);
  const r = w.run();
  assert.equal(r.removed.length, 0, JSON.stringify(r.removed));
  for (const p of [...keep, file]) assert.equal(existsSync(p), true, p);
});

test('a folder in a process command line or holding a bound socket is kept; a longer name does not protect it', () => {
  const w = world();
  const a = w.make('shot--Ab12Cd'), b = w.make('com.google.Chrome.03beeU'), c = w.make('dash-Ab12Cd');
  mkdirSync(join(w.procDir, '7')); writeFileSync(join(w.procDir, '7', 'cmdline'), `chrome\0--user-data-dir=${a}\0${c}x\0`);
  mkdirSync(join(w.procDir, 'net')); writeFileSync(join(w.procDir, 'net', 'unix'), `0: 2 0 0 1 1 9 ${b}/SingletonSocket\n`);
  w.run();
  assert.deepEqual([existsSync(a), existsSync(b), existsSync(c)], [true, true, false]);
});

test('read-only folders inside are removed, and a symlinked target is left alone', () => {
  const w = world();
  const outside = join(w.dir, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'precious'), 'x');
  symlinkSync(outside, join(w.root, 'rc-test-Link12'));
  const p = w.make('scratch-test-Ab12Cd', []);
  mkdirSync(join(p, 'gocache')); writeFileSync(join(p, 'gocache', 'f'), 'x');
  for (const x of [join(p, 'gocache', 'f'), join(p, 'gocache'), p]) utimesSync(x, w.old, w.old);
  chmodSync(join(p, 'gocache'), 0o500);
  w.run();
  assert.equal(existsSync(p), false);
  assert.equal(existsSync(join(outside, 'precious')), true);
});

test('without apply nothing is deleted', () => {
  const w = world();
  const p = w.make('rc-test-Ab12Cd');
  assert.equal(w.run({ apply: false }).removed.length, 1);
  assert.equal(existsSync(p), true);
});

test('folders somebody named by hand are kept, however old (#89 review)', () => {
  const w = world();
  const keep = ['dash-backup', 'dash-status-report', 'storage-export', 'storage-assets', 'claude-home-backup', 'claude-build-output', 'iw-photos', 'playwright-login-profile-admin'].map((n) => w.make(n));
  assert.deepEqual(w.run().removed, []);
  for (const p of keep) assert.equal(existsSync(p), true, p);
});

test('a folder with something mounted in it is kept', () => {
  const w = world();
  const p = w.make('rc-test-Ab12Cd');
  writeFileSync(join(w.procDir, 'self', 'mountinfo'), `1 2 0:1 / ${p}/m rw - ext4 /dev/x rw\n`);
  w.run();
  assert.equal(existsSync(p), true);
});

test('a fresh file in an unreadable subfolder keeps the folder', () => {
  const w = world();
  const p = w.make('storage-Ab12Cd', []);
  mkdirSync(join(p, 'shut')); writeFileSync(join(p, 'shut', 'new'), 'x');
  chmodSync(join(p, 'shut'), 0o000);
  utimesSync(p, w.old, w.old);
  w.run();
  assert.equal(existsSync(join(p, 'shut', 'new')), true);
});
