// scripts/lib/scratch-clean.mjs decides which session scratchpads may be
// deleted. Each test builds its own root, sessions folder and fake /proc; the
// real ones are never read. The rule under test is always "keep", because a
// wrong delete removes a live session's files (#67).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lutimesSync, readFileSync, rmSync, mkdirSync, writeFileSync, symlinkSync, utimesSync, statSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { plan, apply } from '../scripts/lib/scratch-clean.mjs';
import { tempDirSync } from './helpers/tmp.mjs';

const DAY = 86400000;

function world() {
  const dir = realpathSync(tempDirSync('scratch-test-'));
  for (const d of ['root', 'sessions', 'proc']) mkdirSync(join(dir, d));
  const w = { dir, root: join(dir, 'root'), sessionsDir: join(dir, 'sessions'), procDir: join(dir, 'proc'), now: Date.now() };
  // A scratchpad folder with one file, last changed `ageDays` ago.
  w.pad = (id, ageDays = 10) => {
    const p = join(w.root, id);
    mkdirSync(join(p, 'scratchpad'), { recursive: true });
    const f = join(p, 'scratchpad', 'x.txt');
    writeFileSync(f, 'data');
    const t = new Date(w.now - ageDays * DAY);
    utimesSync(f, t, t); utimesSync(join(p, 'scratchpad'), t, t); utimesSync(p, t, t);
    return p;
  };
  // A live session whose pid exists in the fake /proc.
  w.live = (pid, startedAt, extra = {}) => {
    mkdirSync(join(w.procDir, String(pid)));
    writeFileSync(join(w.sessionsDir, `${pid}.json`), JSON.stringify({ pid, startedAt, name: `s${pid}`, ...extra }));
  };
  w.plan = (opts) => plan({ root: w.root, sessionsDir: w.sessionsDir, now: w.now, procDir: w.procDir, uid: process.getuid?.(), opts });
  return w;
}
const byId = (r, id) => r.items.find((i) => i.id === id);

test('no session files while claude runs: the wrong sessions folder, keep everything', () => {
  const w = world();
  w.pad('111111111111', 30);
  mkdirSync(join(w.procDir, '90')); writeFileSync(join(w.procDir, '90', 'comm'), 'claude\n');
  const r = w.plan();
  assert.equal(byId(r, '111111111111').keep, true);
  assert.equal(r.problems.length, 1);
});

test('a scratchpad changed 2 days ago is kept (3-day minimum)', () => {
  const w = world();
  w.pad('111111111111', 2);
  assert.equal(byId(w.plan(), '111111111111').keep, true);
});

test('a process with the folder in its environment keeps it', () => {
  const w = world();
  const p = w.pad('111111111111');
  mkdirSync(join(w.procDir, '13')); writeFileSync(join(w.procDir, '13', 'environ'), `TMP=${p}/scratchpad\0`);
  assert.equal(byId(w.plan(), '111111111111').keep, true);
});

test('an old unused scratchpad is deletable and is removed by apply()', () => {
  const w = world();
  const p = w.pad('111111111111');
  const r = w.plan();
  assert.equal(r.items.length, 1);
  assert.equal(byId(r, '111111111111').keep, false);
  const out = apply(r, { procDir: w.procDir, uid: process.getuid?.() });
  assert.equal(out.removed.length, 1);
  assert.equal(existsSync(p), false);
});

test('a scratchpad with a recent file is kept', () => {
  const w = world();
  w.pad('111111111111', 0.5);
  const it = byId(w.plan(), '111111111111');
  assert.equal(it.keep, true);
  assert.match(it.reason, /changed/);
});

test('one recent file deep inside keeps the whole folder', () => {
  const w = world();
  const p = w.pad('111111111111', 10);
  mkdirSync(join(p, 'scratchpad', 'deep'));
  writeFileSync(join(p, 'scratchpad', 'deep', 'new.txt'), 'x'); // mtime: now
  assert.equal(byId(w.plan(), '111111111111').keep, true);
});

test('a folder born at the start of a live session is kept however old its files are', () => {
  const w = world();
  const p = w.pad('111111111111', 30);
  w.live(4242, statSync(p).birthtimeMs + 800); // the long-lived hub case
  const it = byId(w.plan(), '111111111111');
  assert.equal(it.keep, true);
  assert.match(it.reason, /live session "s4242"/);
});

test('a session file whose pid is dead does not protect anything', () => {
  const w = world();
  const p = w.pad('111111111111', 30);
  writeFileSync(join(w.sessionsDir, '999.json'), JSON.stringify({ pid: 999, startedAt: statSync(p).birthtimeMs })); // no /proc/999
  assert.equal(byId(w.plan(), '111111111111').keep, false);
});

test('an unreadable live session file keeps every folder', () => {
  const w = world();
  w.pad('111111111111', 30);
  mkdirSync(join(w.procDir, '77'));
  writeFileSync(join(w.sessionsDir, '77.json'), '{not json');
  const r = w.plan();
  assert.equal(byId(r, '111111111111').keep, true);
  assert.ok(r.problems.length > 0);
});

test('a missing sessions folder keeps every folder and reports it', () => {
  const w = world();
  w.pad('111111111111', 30);
  const r = plan({ root: w.root, sessionsDir: join(w.dir, 'nope'), now: w.now, procDir: w.procDir, uid: process.getuid?.() });
  assert.equal(byId(r, '111111111111').keep, true);
  assert.equal(r.problems.length, 1);
});

test('a process with the folder as cwd, open file, or in its command line keeps it', () => {
  const w = world();
  const a = w.pad('111111111111'), b = w.pad('222222222222'), c = w.pad('333333333333'), d = w.pad('444444444444');
  mkdirSync(join(w.procDir, '10')); symlinkSync(join(a, 'scratchpad'), join(w.procDir, '10', 'cwd'));
  mkdirSync(join(w.procDir, '11', 'fd'), { recursive: true }); symlinkSync(join(b, 'scratchpad', 'x.txt'), join(w.procDir, '11', 'fd', '3'));
  mkdirSync(join(w.procDir, '12')); writeFileSync(join(w.procDir, '12', 'cmdline'), `bash\0-c\0cd ${c}/scratchpad\0`);
  const r = w.plan();
  for (const id of ['111111111111', '222222222222', '333333333333']) assert.equal(byId(r, id).keep, true, id);
  assert.equal(byId(r, '444444444444').keep, false);
  assert.match(byId(r, '111111111111').reason, /running process/);
  assert.ok(d);
});

test('anything that is not a plain 12-digit folder is kept', () => {
  const w = world();
  const real = w.pad('111111111111');
  // Old on purpose: a fresh timestamp would keep them through the age rule and hide a broken name/type check.
  const old = new Date(w.now - 30 * DAY);
  symlinkSync(real, join(w.root, '222222222222'));
  lutimesSync(join(w.root, '222222222222'), old, old);
  mkdirSync(join(w.root, 'notes'));
  utimesSync(join(w.root, 'notes'), old, old);
  writeFileSync(join(w.root, '333333333333'), 'file');
  utimesSync(join(w.root, '333333333333'), old, old);
  const r = w.plan();
  for (const id of ['222222222222', 'notes', '333333333333']) assert.equal(byId(r, id).keep, true, id);
  assert.equal(byId(r, '111111111111').keep, false);
});

test('apply() does not follow a folder swapped for a symlink after the plan', () => {
  const w = world();
  const victim = join(w.dir, 'victim'); mkdirSync(victim); writeFileSync(join(victim, 'precious'), 'x');
  const p = w.pad('111111111111');
  const r = w.plan();
  assert.equal(byId(r, '111111111111').keep, false);
  // Swap after planning.
  
  rmSync(p, { recursive: true });
  symlinkSync(victim, p);
  const out = apply(r, { procDir: w.procDir, uid: process.getuid?.() });
  assert.equal(out.removed.length, 0);
  assert.equal(out.failed.length, 1);
  assert.ok(existsSync(join(victim, 'precious')));
});

test('apply() keeps a folder a process started using after the plan', () => {
  const w = world();
  const p = w.pad('111111111111');
  const r = w.plan();
  mkdirSync(join(w.procDir, '55')); symlinkSync(p, join(w.procDir, '55', 'cwd'));
  const out = apply(r, { procDir: w.procDir, uid: process.getuid?.() });
  assert.equal(out.removed.length, 0);
  assert.ok(existsSync(p));
});

test('an empty root is reported as empty, not as a failure', () => {
  const w = world();
  const r = w.plan();
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.problems, []);
});

test('the CLI is a dry run unless --apply is given', { skip: process.platform !== 'linux' && 'the CLI reads the real /proc, which only Linux has; elsewhere it keeps everything on purpose' }, async () => {
  const { spawnSync } = await import('node:child_process');
  const w = world();
  const p = w.pad('111111111111');
  // The CLI reads the real /proc, where claude runs: one real live session file keeps the wrong-folder guard quiet.
  writeFileSync(join(w.sessionsDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, startedAt: 0, name: 'test' }));
  const run = (...a) => spawnSync(process.execPath, ['scripts/clean-scratch.mjs', '--root', w.root, '--sessions', w.sessionsDir, ...a], { encoding: 'utf8' });
  const dry = run();
  assert.match(dry.stdout, /would delete .*111111111111/);
  assert.ok(existsSync(p));
  const real = run('--apply');
  assert.match(real.stdout, /removed 1, failed 0/);
  assert.equal(existsSync(p), false);
});




test('apply() removes a folder holding read-only directories, such as a Go module cache', { skip: process.getuid?.() === 0 && 'needs permission bits and a non-root user' }, () => {
  const w = world();
  const p = w.pad('333333333333');
  const ro = join(p, 'scratchpad', 'gocache', 'mod');
  mkdirSync(ro, { recursive: true });
  writeFileSync(join(ro, 'a.go'), 'x');
  const t = new Date(w.now - 10 * DAY);
  for (const x of [join(ro, 'a.go'), ro, join(p, 'scratchpad', 'gocache'), join(p, 'scratchpad'), p]) utimesSync(x, t, t);
  chmodSync(ro, 0o555);
  chmodSync(join(p, 'scratchpad', 'gocache'), 0o555);
  const r = plan({ root: w.root, sessionsDir: w.sessionsDir, now: w.now, procDir: w.procDir, uid: process.getuid?.() });
  const out = apply(r, { procDir: w.procDir, uid: process.getuid?.() });
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  assert.equal(out.removed.length, 1);
  assert.equal(existsSync(p), false);
});

test('apply() never changes the mode of a directory a symlink in the folder points to (#76)', { skip: process.getuid?.() === 0 && 'needs permission bits, symlinks and a non-root user' }, () => {
  const w = world();
  const p = w.pad('444444444444');
  const outside = tempDirSync('scratch-outside-');
  const keep = join(outside, 'keep');
  mkdirSync(keep);
  chmodSync(keep, 0o500);
  chmodSync(outside, 0o500);
  mkdirSync(join(p, 'scratchpad', 'ro'), { recursive: true });
  symlinkSync(outside, join(p, 'scratchpad', 'link'));
  const t = new Date(w.now - 10 * DAY);
  for (const x of [join(p, 'scratchpad', 'ro'), join(p, 'scratchpad'), p]) utimesSync(x, t, t);
  chmodSync(join(p, 'scratchpad', 'ro'), 0o555);
  const r = plan({ root: w.root, sessionsDir: w.sessionsDir, now: w.now, procDir: w.procDir, uid: process.getuid?.() });
  const out = apply(r, { procDir: w.procDir, uid: process.getuid?.() });
  try {
    assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
    assert.equal(statSync(outside).mode & 0o777, 0o500);
    assert.equal(statSync(keep).mode & 0o777, 0o500);
  } finally { chmodSync(outside, 0o700); chmodSync(keep, 0o700); }
});

// Another user's directory cannot be made in a test, so `uid` is set to one that
// is not ours: every folder then counts as foreign. `sudo` is a fake that logs
// its arguments and runs them as us.
function rootWorld(ageDays = 10) {
  const w = world();
  w.path = w.pad('111111111111', ageDays);
  w.result = { root: w.root, items: [{ id: '111111111111', path: w.path, bytes: 0, keep: false }] };
  mkdirSync(join(w.procDir, 'self')); writeFileSync(join(w.procDir, 'self', 'mountinfo'), '1 2 0:1 / / rw - ext4 /dev/x rw\n');
  w.log = join(w.dir, 'sudo.log');
  const sudo = join(w.dir, 'sudo');
  writeFileSync(sudo, `#!/bin/sh\necho "$*" >> "${w.log}"\nexec "$@"\n`); chmodSync(sudo, 0o755);
  w.docker = join(w.dir, 'docker');
  w.mounts = (src) => { writeFileSync(w.docker, `#!/bin/sh\ncase "$1" in ps) echo abc;; inspect) echo "${src}";; esac\n`); chmodSync(w.docker, 0o755); };
  w.mounts('/srv/elsewhere');
  w.ctx = { procDir: w.procDir, uid: process.getuid() + 1, sudo: [sudo], docker: w.docker };
  return w;
}
const linuxOnly = { skip: process.platform !== 'linux' && 'uses GNU find and rm' };

test('a folder with another user\'s directories is removed as root (#89)', linuxOnly, () => {
  const w = rootWorld();
  const out = apply(w.result, w.ctx);
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  assert.equal(existsSync(w.path), false);
  assert.match(readFileSync(w.log, 'utf8'), /^rm -rf --one-file-system -- .*111111111111$/m);
});

test('it is not removed as root when something inside changed recently, a process of any user names it, or something is mounted in it (#89)', linuxOnly, () => {
  const recent = rootWorld(1);
  assert.match(apply(recent.result, recent.ctx).failed[0].error, /changed recently/);
  const used = rootWorld();
  mkdirSync(join(used.procDir, '5')); writeFileSync(join(used.procDir, '5', 'cmdline'), `server\0${used.path}/data\0`);
  assert.match(apply(used.result, used.ctx).failed[0].error, /another user/);
  const mounted = rootWorld();
  writeFileSync(join(mounted.procDir, 'self', 'mountinfo'), `1 2 0:1 / ${mounted.path}/scratchpad/m rw - ext4 /dev/x rw\n`);
  assert.match(apply(mounted.result, mounted.ctx).failed[0].error, /mounted/);
  const opened = rootWorld();
  mkdirSync(join(opened.procDir, '6', 'fd'), { recursive: true }); symlinkSync(join(opened.path, 'scratchpad', 'x.txt'), join(opened.procDir, '6', 'fd', '3'));
  // Only root's find can see it in real life; the fake /proc entry has no readable cmdline.
  assert.match(apply(opened.result, opened.ctx).failed[0].error, /process/);
  const boxed = rootWorld();
  boxed.mounts(`${boxed.path}/scratchpad/data`);
  assert.match(apply(boxed.result, boxed.ctx).failed[0].error, /container/);
  const itself = rootWorld();
  writeFileSync(join(itself.procDir, 'self', 'mountinfo'), `1 2 0:1 / ${itself.path} rw - ext4 /dev/x rw\n`);
  assert.match(apply(itself.result, itself.ctx).failed[0].error, /mounted/);
  for (const w of [recent, used, mounted, opened, boxed, itself]) assert.equal(existsSync(w.path), true);
});
