// Per-session memory scope, the heavy-job lock and the PATH shims (#78). On
// 2026-12-25 three heavy jobs started together and every session on claude
// stalled. Each test builds its own folders; the real lock, slice and tmux are
// never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `npm run ci` itself takes the heavy-job lock through the shims. Inherited, the
// marker makes heavy.sh skip the lock, and four tests here failed (#83).
delete process.env.HEAVY_LOCK_HELD;

const SCRIPTS = fileURLToPath(new URL('../scripts/', import.meta.url));
const unixOnly = { skip: process.platform === 'win32' && 'needs bash and symlinks' };
// macOS has no flock: heavy.sh then runs the job unlocked, with a notice, so the
// tests that need a real lock cannot run there.
const hasFlock = spawnSync('sh', ['-c', 'command -v flock'], { windowsHide: true }).status === 0;
const needsFlock = { skip: (process.platform === 'win32' && 'needs bash') || (!hasFlock && 'needs flock') };
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'limits-test-')));
const exe = (path, body) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); };
const sh = (script, env = {}) => spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true });
const wait = (child) => new Promise((resolve) => { let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; }); child.on('close', (code) => resolve({ code, out })); });
// A killed process nobody reaps (a build container with no init) stays a zombie,
// and kill(pid, 0) still succeeds for it: read its state from /proc instead.
const running = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('rc-session.sh: runs claude in its own capped scope under the shared slice, and RC_SCOPE=0 turns it off (#78)', unixOnly, async () => {
  const dir = tmp();
  mkdirSync(join(dir, 'bin'));
  exe(join(dir, 'bin', 'systemd-run'), 'echo stub');
  // The script looks for the user bus socket before using systemd-run.
  const server = net.createServer();
  await new Promise((r) => server.listen(join(dir, 'bus'), r));
  try {
    const run = (env) => sh(`cd "${dir}" && RC_DRY_RUN=1 bash "${SCRIPTS}rc-session.sh" "demo on claude"`, { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, XDG_RUNTIME_DIR: dir, CLAUDE_CONFIG_DIR: dir, ...env });
    const on = run({});
    assert.match(on.stdout, /^systemd-run --user --scope /);
    assert.match(on.stdout, /--slice=claude-sessions\.slice/);
    assert.match(on.stdout, /MemoryMax=4G/);
    assert.match(on.stdout, /MemorySwapMax=0/);
    assert.match(on.stdout, / -- claude .*remote-control=demo/);
    assert.match(run({ RC_SESSION_MEM_MAX: '2G' }).stdout, /MemoryMax=2G/);
    const off = run({ RC_SCOPE: '0' });
    assert.match(off.stdout, /^claude /);
    assert.doesNotMatch(off.stdout, /systemd-run/);
  } finally { server.close(); }
});

test('rc-session.sh: no user bus means a plain run, as before (#78)', unixOnly, () => {
  const dir = tmp();
  const r = sh(`cd "${dir}" && RC_DRY_RUN=1 bash "${SCRIPTS}rc-session.sh" demo`, { XDG_RUNTIME_DIR: join(dir, 'none'), CLAUDE_CONFIG_DIR: dir });
  assert.match(r.stdout, /^claude /);
});

test('heavy.sh: two jobs take turns, never overlapping (#78)', needsFlock, async () => {
  const dir = tmp();
  const log = join(dir, 'log');
  const env = { ...process.env, RC_HEAVY_LOCK: join(dir, 'lock') };
  const job = (n) => spawn('bash', [`${SCRIPTS}heavy.sh`, '--', 'bash', '-c', `echo start${n} >> "${log}"; sleep 1; echo end${n} >> "${log}"`], { env, windowsHide: true });
  const a = job(1);
  const first = wait(a);
  await sleep(300);
  const b = job(2);
  const [ra, rb] = await Promise.all([first, wait(b)]);
  assert.equal(ra.code, 0); assert.equal(rb.code, 0);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['start1', 'end1', 'start2', 'end2']);
  assert.match(rb.out, /another heavy job holds the lock/);
});

test('heavy.sh: gives up after the timeout without running the command, says who holds the lock, and passes the exit code through (#78)', needsFlock, async () => {
  const dir = tmp();
  const marker = join(dir, 'ran');
  const env = { ...process.env, RC_HEAVY_LOCK: join(dir, 'lock') };
  const holder = spawn('bash', [`${SCRIPTS}heavy.sh`, '--name', 'android build', '--', 'sleep', '3'], { env, windowsHide: true });
  const held = wait(holder);
  await sleep(300);
  const waiter = spawnSync('bash', [`${SCRIPTS}heavy.sh`, '--timeout', '1', '--', 'touch', marker], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(waiter.status, 75);
  assert.match(waiter.stderr, /gave up after 1s; the lock is still held by android build/);
  assert.equal(existsSync(marker), false);
  await held;
  const code = spawnSync('bash', [`${SCRIPTS}heavy.sh`, '--', 'bash', '-c', 'exit 7'], { env, windowsHide: true });
  assert.equal(code.status, 7);
});

test('heavy.sh: a heavy job started inside a heavy job does not wait for itself (#78)', unixOnly, () => {
  const dir = tmp();
  const env = { ...process.env, RC_HEAVY_LOCK: join(dir, 'lock') };
  const r = spawnSync('bash', [`${SCRIPTS}heavy.sh`, '--', 'bash', `${SCRIPTS}heavy.sh`, '--timeout', '2', '--', 'echo', 'inner ran'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /inner ran/);
});

test('shims: build, test and Playwright runs take the lock; install, dev servers and --version do not (#78)', needsFlock, () => {
  const dir = tmp();
  mkdirSync(join(dir, 'real'));
  for (const n of ['npm', 'npx', 'gradle', 'playwright']) exe(join(dir, 'real', n), `echo "${n} $* held=\${HEAVY_LOCK_HELD:-no}"`);
  const env = { PATH: `${SCRIPTS}shims:${join(dir, 'real')}:${process.env.PATH}`, RC_HEAVY_LOCK: join(dir, 'lock') };
  const run = (cmd) => sh(cmd, env).stdout.trim();
  for (const [cmd, held] of [
    ['npm run build', 'yes'], ['npm test', 'yes'], ['npm run ci', 'yes'], ['npm run check', 'yes'], ['npm run --silent test:unit', 'yes'],
    ['npx playwright test', 'yes'], ['playwright test', 'yes'], ['gradle assembleDebug', 'yes'],
    ['npm install', 'no'], ['npm run dev', 'no'], ['npm --version', 'no'], ['npx wrangler dev', 'no'], ['gradle --version', 'no'], ['playwright install', 'no'],
  ]) {
    assert.match(run(cmd), new RegExp(`held=${held === 'yes' ? '1' : 'no'}$`), cmd);
  }
  assert.match(run('npm run build'), /^npm run build held=1$/, 'the real program gets the original arguments');
});

test('shims: with the lock held elsewhere a build waits, and past the timeout it is not run (#78)', needsFlock, async () => {
  const dir = tmp();
  mkdirSync(join(dir, 'real'));
  exe(join(dir, 'real', 'npm'), `touch "${join(dir, 'ran')}"`);
  const env = { ...process.env, PATH: `${SCRIPTS}shims:${join(dir, 'real')}:${process.env.PATH}`, RC_HEAVY_LOCK: join(dir, 'lock'), RC_HEAVY_TIMEOUT: '1' };
  const holder = spawn('bash', [`${SCRIPTS}heavy.sh`, '--', 'sleep', '3'], { env, windowsHide: true });
  const held = wait(holder);
  await sleep(300);
  const r = spawnSync('bash', ['-c', 'npm run build'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 75, r.stderr);
  assert.equal(existsSync(join(dir, 'ran')), false);
  await held;
});

test('heavy.sh: stdin reaches the job (#78)', unixOnly, () => {
  const dir = tmp();
  const r = spawnSync('bash', [`${SCRIPTS}heavy.sh`, '--', 'cat'], { env: { ...process.env, RC_HEAVY_LOCK: join(dir, 'lock') }, input: 'piped\n', encoding: 'utf8', windowsHide: true });
  assert.equal(r.stdout, 'piped\n');
});

test('heavy.sh: killing the wrapper with SIGKILL kills the job, so the lock is never free while it runs (#78)', needsFlock, async () => {
  const dir = tmp();
  const env = { ...process.env, RC_HEAVY_LOCK: join(dir, 'lock') };
  const a = spawn('bash', [`${SCRIPTS}heavy.sh`, '--', 'bash', '-c', `echo $$ > "${dir}/pid"; sleep 30`], { env, windowsHide: true });
  await sleep(500);
  a.kill('SIGKILL');
  await sleep(500);
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  assert.equal(running(pid), false, 'the job outlived its wrapper');
});

test('shims: a second route to the shim folder does not make it loop, and watchers and --prefix are handled (#78)', needsFlock, () => {
  const dir = tmp();
  mkdirSync(join(dir, 'real'));
  exe(join(dir, 'real', 'npm'), 'echo "real npm $* held=${HEAVY_LOCK_HELD:-no}"');
  const twin = join(SCRIPTS, 'shims', '..', 'shims');
  const env = { PATH: `${SCRIPTS}shims:${twin}:${join(dir, 'real')}:${process.env.PATH}`, RC_HEAVY_LOCK: join(dir, 'lock') };
  const run = (cmd) => spawnSync('bash', ['-c', cmd], { env, encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.equal(run('npm --version').stdout.trim(), 'real npm --version held=no');
  assert.match(run("npm run test:watch").stdout.trim(), /held=no$/);
  assert.match(run("npm --prefix some/dir run build").stdout.trim(), /held=1$/);
  assert.match(run("npm -w pkg test").stdout.trim(), /held=1$/);
});

test('a session scope kills a memory hog alone and leaves a neighbour in the same slice running (#78)', { skip: process.platform !== 'linux' && 'needs systemd' }, async (t) => {
  const probe = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', '-p', 'MemoryMax=64M', '--', 'true'], { encoding: 'utf8', windowsHide: true });
  if (probe.status !== 0) return t.skip('no user systemd with memory delegation here');
  const dir = tmp();
  const tag = `t${process.pid}`;
  const scope = (name, mem, cmd) => spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', `-u`, `claude-session-${tag}-${name}`, '-p', `MemoryMax=${mem}`, '-p', 'MemorySwapMax=0', '--', ...cmd], { windowsHide: true });
  const neighbour = scope('ok', '64M', ['sleep', '6']);
  await sleep(500);
  const hog = scope('hog', '64M', ['python3', '-I', '-c', 'b=[]\nfor i in range(40): b.append(bytearray(b"x")*(10*1024*1024))\nprint("survived")']);
  const killed = await wait(hog);
  assert.notEqual(killed.code, 0);
  assert.doesNotMatch(killed.out, /survived/);
  assert.equal(spawnSync('systemctl', ['--user', 'is-active', `claude-session-${tag}-ok.scope`], { encoding: 'utf8', windowsHide: true }).stdout.trim(), 'active');
  assert.equal((await wait(neighbour)).code, 0);
});
