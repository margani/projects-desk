// scripts/rc.sh decides from a session's file and its screen whether it may
// be closed, and which folders are projects. These run its
// functions against a fake tmux, sessions folder and projects folder, never
// the real ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const RC = fileURLToPath(new URL('../scripts/rc.sh', import.meta.url));
// rc.sh needs bash and tmux, so there is no Windows version. macOS runs these
// too: its bash 3.2 and BSD tools differ, and Linux-only tests let `close`
// refuse every idle session on a Mac (#53).
const unixOnly = { skip: process.platform === 'win32' && 'rc.sh needs bash' };
const ESC = '\x1b';

// Runs `snippet` with rc.sh's functions loaded (everything before the
// command dispatch), with:
// - a tmux that prints `screen` for capture-pane and `windows` as the
//   claude-rc windows,
// - one session file per entry of `sessions`,
// - project folders from `folders` (name -> markers: 'status' for a status
//   file, 'conversation' for an earlier Claude conversation, '.git', or a
//   file name to create in it).
function rc(snippet, { screen = '', sessions = {}, folders = {}, windows = ['demo'], env = {} } = {}) {
  // Resolved: macOS's temp folder is a symlink, and rc.sh reads `pwd -P`.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rc-test-')));
  const work = join(dir, 'work');
  for (const d of ['bin', 'sessions', 'status', 'projects', 'work']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'screen'), screen);
  writeFileSync(join(dir, 'windows'), windows.join('\n') + '\n');
  writeFileSync(join(dir, 'bin', 'tmux'), `#!/bin/sh
case "$1" in
  send-keys) echo "$*" >> "${dir}/keys" ;;
  capture-pane) cat "${dir}/screen" ;;
  list-windows)
    case "$*" in
      *window_id*) awk '{ print "@" NR " " $0 }' "${dir}/windows" ;;
      *) cat "${dir}/windows" ;;
    esac ;;
esac
`);
  chmodSync(join(dir, 'bin', 'tmux'), 0o755);
  for (const [pid, body] of Object.entries(sessions)) writeFileSync(join(dir, 'sessions', `${pid}.json`), JSON.stringify(body));
  for (const [name, markers] of Object.entries(folders)) {
    const folder = join(work, name);
    mkdirSync(folder);
    for (const m of markers) {
      if (m === 'status') writeFileSync(join(dir, 'status', `${name}.json`), '{}');
      else if (m === 'conversation') {
        // Claude Code's folder for it: the path with every other character as "-".
        const t = join(dir, 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'));
        mkdirSync(t);
        writeFileSync(join(t, 'conversation.jsonl'), '{}\n');
      } else if (m === '.git') mkdirSync(join(folder, '.git'));
      else writeFileSync(join(folder, m), '');
    }
  }
  const script = `set -uo pipefail
sed -n '1,/^case "\${1:-}" in/p' "${RC}" | sed '$d' > "${dir}/rc-functions.sh"
source "${dir}/rc-functions.sh"
${snippet}`;
  return execFileSync('bash', ['-c', script], {
    env: {
      ...process.env,
      PATH: `${dir}/bin:${process.env.PATH}`,
      CLAUDE_CONFIG_DIR: dir,
      RC_STATUS_DIR: join(dir, 'status'),
      PROJECTS_DIR: work,
      RC_IDLE_HOURS: '',
      RC_KEEP_OPEN: '',
      KEYS: join(dir, 'keys'),
      ...env,
    },
    encoding: 'utf8',
  }).trim();
}

const promptScreen = (line) => `some output\n${'─'.repeat(20)}\n${ESC}[39m❯ ${line}\n${'─'.repeat(20)}\n  ⏵⏵ auto mode on\n`;

test('rc.sh: a dim placeholder or suggestion in the prompt is not a draft; typed text is', unixOnly, () => {
  assert.equal(rc('draft demo', { screen: promptScreen(`${ESC}[2mTry "refactor <filepath>"${ESC}[0m`) }), '');
  assert.equal(rc('draft demo', { screen: promptScreen(`${ESC}[2m/wrap${ESC}[0m`) }), '');
  assert.equal(rc('draft demo', { screen: promptScreen('') }), '');
  assert.equal(rc('draft demo', { screen: promptScreen('half a message') }), 'halfamessage');
  // As captured from Claude Code on macOS: a non-breaking space after ❯ and
  // the dim run ended by ESC[0m. BSD sed read the old pattern differently.
  const nbsp = (line) => `${ESC}[39m❯\u00a0${line}\n`;
  assert.equal(rc('draft demo', { screen: nbsp(`${ESC}[2mTry "fix typecheck errors"${ESC}[0m`) }), '');
  assert.equal(rc('draft demo', { screen: nbsp(`${ESC}[2mTry "x"${ESC}[22m`) }), '');
  // Letters the old bracket expression deleted under BSD sed, and non-ASCII.
  assert.equal(rc('draft demo', { screen: nbsp('box 20 ca') }), 'box20ca');
  assert.equal(rc('draft demo', { screen: nbsp('سلام') }), 'سلام');
});

test('rc.sh: a hub whose first Remote Control connection failed is recognised, so open can reconnect it', unixOnly, () => {
  const failed = `● Remote Control disconnected — Session creation failed — see debug log\n  — run /remote-control to reconnect\n`;
  assert.equal(rc('rc_disconnected demo && echo yes || echo no', { screen: failed }), 'yes');
  assert.equal(rc('rc_disconnected demo && echo yes || echo no', { screen: promptScreen('') }), 'no');
});

test('rc.sh: boot opens the hub and every RC_KEEP_OPEN project, and one failing does not stop the rest', unixOnly, () => {
  const out = rc('cmd_open() { echo "open $1"; [ "$1" != files ]; }; cmd_boot; echo "exit $?"', { env: { RC_KEEP_OPEN: 'nova files orion' } });
  assert.equal(out, 'open hub\nopen nova\nopen files\nopen orion\nexit 1');
});

test('rc.sh: only an idle session with an empty prompt may be closed', unixOnly, () => {
  const at = Date.now();
  const sessions = {
    101: { status: 'idle', statusUpdatedAt: at },
    102: { status: 'busy', statusUpdatedAt: at },
    103: { status: 'shell', statusUpdatedAt: at },
    104: { status: 'waiting', statusUpdatedAt: at },
  };
  const empty = promptScreen(`${ESC}[2mTry "fix lint errors"${ESC}[0m`);
  assert.equal(rc('working 101 demo', { screen: empty, sessions }), '');
  assert.match(rc('working 102 demo', { screen: empty, sessions }), /busy/);
  assert.match(rc('working 103 demo', { screen: empty, sessions }), /background command/);
  assert.match(rc('working 104 demo', { screen: empty, sessions }), /status waiting/);
  assert.match(rc('working 101 demo', { screen: promptScreen('not sent yet'), sessions }), /unsent text/);
  // A session without a file cannot be judged, so it is not closed either.
  assert.match(rc('working 999 demo', { screen: empty, sessions }), /status unknown/);
});

test('rc.sh: idle hours come from the last status change; the limit is 24 hours', unixOnly, () => {
  const sessions = { 201: { status: 'idle', statusUpdatedAt: Date.now() - 73 * 3600 * 1000 } };
  assert.equal(rc('idle_hours 201', { sessions }), '73');
  assert.equal(rc('echo "$IDLE_HOURS"'), '24', 'the default');
});

test('rc.sh: nothing is kept open by default, and RC_KEEP_OPEN names whole projects', unixOnly, () => {
  assert.equal(rc('echo "[$KEEP_OPEN]"'), '[]');
  const env = { RC_KEEP_OPEN: 'orion notes' };
  assert.equal(rc('keep_open orion && echo keep || echo close', { env }), 'keep');
  assert.equal(rc('keep_open notes && echo keep || echo close', { env }), 'keep');
  assert.equal(rc('keep_open ori && echo keep || echo close', { env }), 'close', 'whole names only');
});

test('rc.sh: a project has a status file or earlier conversations; open also takes a new repo', unixOnly, () => {
  const folders = {
    withstatus: ['status'],
    talked: ['conversation'], // an empty folder, but worked on
    newrepo: ['.git', 'CLAUDE.md'], // never listed, opened only by name
    notes: ['readme.txt'],
    _restore: ['conversation'],
    __pycache__: [],
    hub: ['CLAUDE.md', 'conversation'],
    opened: [],
  };
  assert.equal(rc(`projects | tr '\\n' ' '`, { folders, windows: ['hub'] }), 'talked withstatus');
  // A session already open in claude-rc is listed even without either.
  assert.equal(rc(`projects | tr '\\n' ' '`, { folders, windows: ['hub', 'opened', 'gone'] }), 'opened talked withstatus');
  const openable = (p) => rc(`openable '${p}' && echo yes || echo no`, { folders });
  assert.equal(openable('withstatus'), 'yes');
  assert.equal(openable('talked'), 'yes');
  assert.equal(openable('newrepo'), 'yes');
  for (const p of ['notes', '_restore', '__pycache__', 'hub', 'missing', '../work/withstatus', '']) {
    assert.equal(openable(p), 'no', p);
  }
});

// Resumed sessions with long histories re-read hundreds of thousands of
// cached tokens on every turn, so a project now opens a fresh conversation;
// its CLAUDE.md, memory and status file give it context.
test('rc-session.sh: starts a new conversation unless RC_RESUME=1 asks to resume the last one', unixOnly, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rc-fresh-')));
  const work = join(dir, 'work');
  mkdirSync(work);
  const t = join(dir, 'projects', work.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(t, { recursive: true });
  writeFileSync(join(t, 'abc123.jsonl'), '{"type":"user","message":"hi"}\n');
  const run = (env) => spawnSync('bash', [join(dirname(RC), 'rc-session.sh'), 'demo', '--permission-mode', 'auto'], {
    cwd: work, env: { ...process.env, RC_DRY_RUN: '1', CLAUDE_CONFIG_DIR: dir, RC_RESUME: '', ...env }, encoding: 'utf8',
  });
  const fresh = run({});
  assert.equal(fresh.status, 0);
  assert.doesNotMatch(fresh.stdout, /--resume/);
  assert.match(fresh.stdout, /-n demo --remote-control=demo --permission-mode auto/);
  const resumed = run({ RC_RESUME: '1' });
  assert.equal(resumed.status, 0);
  assert.match(resumed.stdout, /--resume abc123 -n demo --remote-control=demo /);
});

// The dangerous-rm confirmation is terminal-only, so a phone session just
// showed "waiting". Claude Code reads this only from its launch environment.
test('rc-session.sh: claude starts with the dangerous-rm dialog off, and no bypass variable', unixOnly, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-env-'));
  writeFileSync(join(dir, 'claude'), '#!/bin/sh\nenv\n');
  chmodSync(join(dir, 'claude'), 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: dir, RC_RESUME: '', RC_DRY_RUN: '' };
  for (const k of Object.keys(env)) if (/^CLAUDE_CODE_.*(DANGEROUS|RM_)/.test(k)) delete env[k];
  const r = spawnSync('bash', [join(dirname(RC), 'rc-session.sh'), 'demo'], { cwd: dir, env, encoding: 'utf8' });
  const set = r.stdout.split('\n').filter((l) => /^CLAUDE_CODE_.*(DANGEROUS|RM_)/.test(l));
  assert.deepEqual(set, ['CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT=1'], r.stderr);
});

test('rc.sh: open starts fresh; open --resume passes RC_RESUME=1 to the window', unixOnly, () => {
  const fresh = rc(`session_cmd demo ''`, {});
  assert.doesNotMatch(fresh, /RC_RESUME/);
  assert.match(fresh, /rc-session\.sh demo\\ on\\ claude --permission-mode/);
  const resumed = rc(`session_cmd demo 1`, {});
  assert.match(resumed, /RC_RESUME=1 .*rc-session\.sh demo\\ on\\ claude --permission-mode/);
});

// --- other machines (#27) -----------------------------------------------------
// rc.sh itself runs, with a fake ssh that records what it was asked and answers
// per host from files, and a fake tmux that has no windows (nothing local is open).
function machines({ config, sshReply = {}, args, env = {}, sshDelay = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'rc-machines-'));
  for (const d of ['bin', 'sessions', 'status', 'work']) mkdirSync(join(dir, d));
  mkdirSync(join(dir, 'work', 'demo'));
  writeFileSync(join(dir, 'work', 'demo', 'CLAUDE.md'), '');
  writeFileSync(join(dir, 'status', 'demo.json'), '{}');
  writeFileSync(join(dir, 'bin', 'tmux'), '#!/bin/sh\nexit 1\n');
  // argv: ssh -o .. -o .. -- <alias> <remote command>
  writeFileSync(join(dir, 'bin', 'ssh'), `#!/bin/bash
while [ "$1" != -- ]; do shift; done; shift
host="$1"; shift
sleep ${sshDelay}
echo "$host $*" >> "${dir}/ssh.log"
tar -tf - >> "${dir}/ssh.stdin" 2>/dev/null
[ -f "${dir}/reply-$host" ] || exit 255
cat "${dir}/reply-$host"
exit 0
`);
  for (const f of ['tmux', 'ssh']) chmodSync(join(dir, 'bin', f), 0o755);
  writeFileSync(join(dir, 'desk.config.json'), JSON.stringify(config));
  for (const [host, text] of Object.entries(sshReply)) writeFileSync(join(dir, `reply-${host}`), text);
  const r = spawnSync('bash', [RC, ...args], {
    env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, CLAUDE_CONFIG_DIR: dir, RC_STATUS_DIR: join(dir, 'status'), PROJECTS_DIR: join(dir, 'work'), RC_CONFIG: join(dir, 'desk.config.json'), RC_SSH_TIMEOUT: '2', RC_KEEP_OPEN: '', RC_IDLE_HOURS: '', ...env },
    encoding: 'utf8',
  });
  let log = '';
  try { log = execFileSync('cat', [join(dir, 'ssh.log')], { encoding: 'utf8' }); } catch { /* ssh was never called */ }
  let stdinTar = '';
  try { stdinTar = execFileSync('cat', [join(dir, 'ssh.stdin')], { encoding: 'utf8' }); } catch { /* nothing was streamed */ }
  return { ...r, log, stdinTar };
}
const twoMachines = { machines: { 'hm-pc': { ssh: 'laptop', projects_dir: 'projects/personal' } } };

test('rc.sh: close --on runs the same script on that machine over ssh, from its own checkout', unixOnly, () => {
  const r = machines({ config: twoMachines, sshReply: { laptop: 'demo closed\n' }, args: ['close', '--on', 'hm-pc', 'demo'] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.log, /^laptop .*RC_MACHINE=hm-pc PROJECTS_DIR="\$HOME"\/projects\/personal RC_STATUS_DIR="\$HOME"\/projects\/personal\/projects-dashboard\/status "\$d"\/scripts\/rc\.sh close demo\b/);
  // the scripts are streamed, not cloned: the remote command unpacks them first
  assert.match(r.log, /tar -xf - -C/);
  assert.match(r.log, /PATH="\$HOME\/\.local\/bin:\$PATH"/);
  assert.equal(r.stdinTar.includes('scripts/rc.sh') && r.stdinTar.includes('scripts/rc-session.sh'), true);
  assert.doesNotMatch(r.log, /--on/);
});

test('rc.sh: open without --on stays on this machine, whatever the config says', unixOnly, () => {
  const r = machines({ config: { ...twoMachines, project_machines: { nosuch: 'hm-pc' } }, sshReply: { laptop: 'closed\n' }, args: ['open', 'nosuch'] });
  assert.equal(r.log, '');
  assert.match(r.stderr, /no project folder 'nosuch'/);
});

test('rc.sh: a machine that is off gives a clear message and a nonzero exit, never a hang', unixOnly, () => {
  const r = machines({ config: twoMachines, args: ['close', '--on', 'hm-pc', 'demo'] });
  assert.equal(r.status, 4);
  assert.match(r.stderr, /machine hm-pc \(laptop\) is unreachable/);
});

test('rc.sh: a session of the same project on another machine does not stop open here', unixOnly, () => {
  const r = machines({ config: twoMachines, sshReply: { laptop: 'open\n' }, args: ['open', 'nosuch'] });
  assert.equal(r.log, '');
  assert.doesNotMatch(r.stderr, /already open on/);
});

test('rc.sh: an unknown machine is refused', unixOnly, () => {
  const r = machines({ config: twoMachines, args: ['list', '--on', 'nowhere'] });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /machine 'nowhere' is not in/);
});

test('rc.sh: list shows a machine column and one row for a machine that is off', unixOnly, () => {
  const r = machines({ config: twoMachines, args: ['list'] });
  assert.match(r.stdout, /^MACHINE\s+AGENT\s+PROJECT\s+STATE/m);
  assert.match(r.stdout, /^claude\s+claude\s+demo\s+closed/m);
  assert.match(r.stdout, /^hm-pc\s+unreachable:/m);
});

test('config: machines are checked, and a leftover project_machines is ignored', async () => {
  const { checkDeskConfig } = await import('../scripts/lib/config.mjs');
  const base = { d1: { account: 'a'.repeat(32), database: '11111111-1111-4111-8111-111111111111' }, domains: ['desk.example.com'] };
  assert.deepEqual(checkDeskConfig({ ...base, ...twoMachines }), []);
  assert.deepEqual(checkDeskConfig(base), []);
  assert.deepEqual(checkDeskConfig({ ...base, project_machines: { demo: 'typo' } }), []);
  assert.deepEqual(checkDeskConfig({ ...base, agy: { model: 'some-model.id-1' } }), []);
  assert.match(checkDeskConfig({ ...base, agy: { model: '--dangerously-skip-permissions' } }).join(), /agy\.model must be a plain model id/);
  assert.match(checkDeskConfig({ ...base, agy: 'x' }).join(), /agy must be an object/);
  assert.match(checkDeskConfig({ ...base, machines: { 'a b': {} } }).join(), /not a plain machine name/);
  assert.match(checkDeskConfig({ ...base, machines: { x: { ssh: '-oProxyCommand=evil' } } }).join(), /plain ssh host alias/);
});

test('rc.sh: every session, the hub too, is named "<project> on <machine>"', unixOnly, () => {
  // session_cmd builds the window's command; the name it hands to rc-session.sh
  // is what Remote Control and ListAgents list, so it says which computer.
  const run = (machine, project) => rc(`session_cmd ${project} ''`, { env: { RC_MACHINE: machine } });
  assert.match(run('hm-pc', 'cv'), /rc-session\.sh cv\\ on\\ hm-pc --permission-mode auto/);
  assert.match(run('claude', 'cv'), /rc-session\.sh cv\\ on\\ claude --permission-mode auto/);
  assert.match(run('claude', 'hub'), /rc-session\.sh hub\\ on\\ claude --permission-mode auto/);
});

// --- agy (Google Antigravity CLI), #43 ----------------------------------------
const AGY_PAGE = `Remote control on for this session.\n  Open\n  https://antigravity.google.com/r/888e3f3f-4de2-4732-8f59-74bd1e53b690-v2\n  on another device to take over.\n`;
// A PATH without any real agy, so "not installed" is what the script sees.
const noAgyPath = 'PATH="$(dirname "$(command -v tmux)"):/usr/bin:/bin"';

test('rc.sh: agy missing or signed out fails with a pointer to the README, and never installs or signs in', unixOnly, () => {
  const missing = rc(`${noAgyPath}; ( agy_ready ) 2>&1; echo "exit $?"`);
  assert.match(missing, /agy is not installed.*README\.md, "Sessions with agy"/);
  assert.match(missing, /exit 1$/);
  // `agy models` is the sign-in probe: it sends no prompt and exits 1 when signed out.
  const out = rc('agy() { echo "agy $*" >> "$PROJECTS_DIR/calls"; [ "$SIGNED" = 1 ]; }; ( SIGNED=0 agy_ready ) 2>&1; echo "exit $?"; SIGNED=1 agy_ready && echo ready; cat "$PROJECTS_DIR/calls"');
  assert.match(out, /agy is not signed in.*README\.md, "Sessions with agy"/);
  assert.match(out, /^ready$/m);
  assert.deepEqual(out.split('\n').filter((l) => l.startsWith('agy ')), ['agy models', 'agy models'], 'only the probe ran');
});

test('rc.sh: the agy model comes from desk.config.json, none is hard-coded', unixOnly, () => {
  const dir = mkdtempSync(join(tmpdir(), 'rc-agycfg-'));
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ agy: { model: 'some-model-id' } }));
  writeFileSync(join(dir, 'b.json'), JSON.stringify({}));
  assert.equal(rc(`CONFIG=${dir}/a.json; agy_model`), 'some-model-id');
  assert.equal(rc(`CONFIG=${dir}/b.json; agy_model || true`), '');
  const noModel = rc(`CONFIG=${dir}/b.json; agy_ready() { :; }; ( cmd_open_agy demo ) 2>&1; echo "exit $?"`, { folders: { demo: ['.git'] } });
  assert.match(noModel, /no model for agy: set "agy"/);
  assert.doesNotMatch(readFileSync(RC, 'utf8'), /claude-opus-4|gemini-3|claude-sonnet-4/);
});

test('rc.sh: the agy link and trust prompt are read from the window, its own tmux session', unixOnly, () => {
  assert.equal(rc('agy_link demo', { screen: AGY_PAGE }), 'https://antigravity.google.com/r/888e3f3f-4de2-4732-8f59-74bd1e53b690-v2');
  assert.equal(rc('agy_link demo', { screen: 'nothing yet' }), '');
  assert.equal(rc('agy_trust_prompt demo && echo yes', { screen: '> Yes, I trust this folder\n  No, exit\n' }), 'yes');
  assert.equal(rc('echo "$AGY_SESSION $SESSION"'), 'agy-rc claude-rc');
});

test('rc.sh: open takes --agent; agy cannot resume and an unknown agent is refused', unixOnly, () => {
  assert.equal(rc('cmd_open_agy() { echo "agy $1"; }; cmd_open --agent agy demo'), 'agy demo');
  assert.match(rc('( cmd_open --agent agy --resume demo ) 2>&1; true'), /--resume is for Claude Code only/);
  assert.match(rc('( cmd_open --agent gpt demo ) 2>&1; true'), /unknown agent 'gpt'/);
});

test('rc.sh: list shows an AGENT column and where/close see agy windows; idle-close never does', unixOnly, () => {
  const out = rc('cmd_list', { windows: ['demo'], folders: { demo: ['status'] } });
  assert.match(out, /^MACHINE\s+AGENT\s+PROJECT\s+STATE/m);
  assert.match(out, /^claude\s+agy\s+demo\s+exited/m, 'the fake tmux has the window in agy-rc too, with no agy process');
  // Without --force a close refuses: agy gives no way to tell it is working.
  const closing = rc('agy_pid() { echo 4242; }; ( cmd_close demo ) 2>&1; echo "exit $?"', { windows: ['demo'] });
  assert.match(closing, /runs agy.*close --force demo/);
  assert.match(closing, /exit 2$/);
  // A project open under both agents: --agent agy must never touch the Claude session.
  const both = rc('claude_pid() { echo 77; }; agy_pid() { echo 4242; }; close_agy() { echo "agy closed $1 force=$2"; }; ( cmd_close --force --agent agy demo ) 2>&1; ( cmd_close --agent gpt demo ) 2>&1 || true', { windows: ['demo'], sessions: { 77: { status: 'idle', statusUpdatedAt: Date.now() } } });
  assert.match(both, /^agy closed demo force=1$/m);
  assert.match(both, /unknown agent 'gpt'/);
  assert.equal(rc('agy_pid() { echo 4242; }; cmd_where demo'), 'open');
  // close-idle walks `projects`, which only knows the claude-rc windows and files.
  assert.doesNotMatch(readFileSync(RC, 'utf8').match(/cmd_close_idle\(\) \{[\s\S]*?\n\}/)[0], /agy/);
});

test('rc.sh: a remote run keeps the agent name out of the project argument', unixOnly, () => {
  const r = machines({ config: twoMachines, sshReply: { laptop: 'ok\n' }, args: ['open', '--agent', 'agy', 'demo', '--on', 'hm-pc'] });
  assert.equal(r.status, 0);
  assert.match(r.log, /open --agent agy demo/);
});

// A tmux that keeps the window option and answers /rename, so the whole
// `open --agent agy` path runs without agy (#60).
const AGY_TMUX = `
tmux() {
  case "$1" in
    has-session) return 0 ;;
    new-window|new-session) : > "$PROJECTS_DIR/window"; echo "\${@: -1}" > "$PROJECTS_DIR/launch" ;;
    list-windows) [ -e "$PROJECTS_DIR/window" ] && echo '@1 demo' ;;
    set-option) case "$*" in *-wu*) rm -f "$PROJECTS_DIR/unnamed" ;; *) : > "$PROJECTS_DIR/unnamed" ;; esac ;;
    show-options) [ -e "$PROJECTS_DIR/unnamed" ] && echo 1 ;;
    capture-pane)
      if [ -e "$PROJECTS_DIR/untrusted" ]; then echo '> Yes, I trust this folder'; return; fi
      [ -e "$PROJECTS_DIR/scrolled" ] || echo '  Antigravity CLI 1.5.26'
      if [ ! -e "$PROJECTS_DIR/daemon" ] && [ ! -e "$PROJECTS_DIR/nolink" ]; then
        echo 'https://antigravity.google.com/r/abc-v2'
        echo '> /remote-control'
      fi
      [ -e "$PROJECTS_DIR/nolink" ] || echo '? for shortcuts      auto'
      printf '\\033[94m>\\033[39m \\033[90ma grey placeholder\\033[39m\\n'
      cat "$PROJECTS_DIR/used" 2>/dev/null
      if [ -e "$PROJECTS_DIR/typed" ]; then sed -n 's|^/rename |  Conversation renamed to: |p' "$PROJECTS_DIR/typed"; fi ;;
    send-keys) case "$*" in *' -l '*) echo "\${@: -1}" >> "$PROJECTS_DIR/typed" ;; esac ;;
  esac
}
agy() { echo "$*" >> "$PROJECTS_DIR/agy-calls"; if [ -e "$PROJECTS_DIR/daemon" ]; then echo 'Daemon status: active'; echo 'Instance name: claude (find it at x)'; else echo 'Daemon status: inactive'; fi; }
agy_ready() { :; }; agy_model() { echo some-model; }; sleep() { :; }
agy_pid() { [ -e "$PROJECTS_DIR/window" ] && echo 4242; }
typed() { cat "$PROJECTS_DIR/typed" 2>/dev/null || echo nothing; }
`;
const agyOpen = (snippet) => rc(`${AGY_TMUX}\n${snippet}`, { folders: { demo: ['.git'] } });

test('rc.sh: a new agy session is renamed to "<project> on <machine>", once', unixOnly, () => {
  const out = agyOpen('cmd_open_agy demo 2>&1; cmd_open_agy demo 2>&1; typed');
  assert.match(out, /demo is open with agy: https:/);
  assert.match(out, /demo is already open with agy/);
  assert.deepEqual(out.split('\n').filter((l) => l.startsWith('/rename')), ['/rename demo on claude']);
});

test('rc.sh: an agy session held at the trust prompt is renamed by the next open, never before', unixOnly, () => {
  const out = agyOpen(': > "$PROJECTS_DIR/untrusted"; ( cmd_open_agy demo ) 2>&1; echo "exit $?"; typed; rm "$PROJECTS_DIR/untrusted"; cmd_open_agy demo 2>&1; typed');
  assert.match(out, /trust this folder.*run this open again[^\n]*\nexit 3\nnothing\n/);
  assert.match(out, /\/rename demo on claude$/);
});

test('rc.sh: an agy session that was already open is never typed into', unixOnly, () => {
  const out = agyOpen(': > "$PROJECTS_DIR/window"; cmd_open_agy demo 2>&1; typed');
  assert.match(out, /already open with agy.*\nnothing$/);
});

// The marker can outlive the fresh session: the prompt is answered, the
// session is used for hours, and only then `open` runs again (#60).
test('rc.sh: a late open never types into an agy session that was used meanwhile', unixOnly, () => {
  for (const used of ['> fix the bug', '> half a draft']) {
    const out = agyOpen(`: > "$PROJECTS_DIR/window"; : > "$PROJECTS_DIR/unnamed"; echo '${used}' > "$PROJECTS_DIR/used"; cmd_open_agy demo 2>&1; typed`);
    assert.match(out, /already open with agy.*\nnothing$/, used);
  }
});

test('rc.sh: an unnamed agy window whose link scrolled away is still just open', unixOnly, () => {
  const out = agyOpen(': > "$PROJECTS_DIR/window"; : > "$PROJECTS_DIR/unnamed"; : > "$PROJECTS_DIR/nolink"; cmd_open_agy demo 2>&1; echo "exit $?"; typed; [ -e "$PROJECTS_DIR/unnamed" ] || echo cleared');
  assert.match(out, /already open with agy.*\nexit 0\nnothing\ncleared$/);
});

// Escape and C-u in one send-keys reach agy as a single Alt+Ctrl+U, so a draft
// stayed and was submitted as a prompt with "/exit" on its end.
test('rc.sh: closing agy sends Escape on its own before clearing the line', unixOnly, () => {
  const out = rc('tmux() { case "$1" in send-keys) shift 3; echo "$*" ;; list-windows) echo "@1 demo" ;; esac; }; sleep() { :; }; agy_pid() { echo 999999999; }; close_agy demo 1');
  assert.deepEqual(out.split('\n').slice(0, 2), ['Escape', 'C-u']);
});

// `--remote-control` registers every session as its own randomly named machine;
// with the daemon running, a plain launch lists it under the daemon's machine.
test('rc.sh: with the agy daemon active, open launches without --remote-control and needs no link', unixOnly, () => {
  const out = agyOpen(': > "$PROJECTS_DIR/daemon"; cmd_open_agy demo 2>&1; cat "$PROJECTS_DIR/launch"; typed; cat "$PROJECTS_DIR/agy-calls"');
  assert.match(out, /demo is open with agy: "demo on claude" under machine claude/);
  assert.match(out, /^agy --model some-model /m);
  assert.doesNotMatch(out, /--remote-control/);
  assert.match(out, /^\/rename demo on claude$/m);
  assert.deepEqual(out.split('\n').filter((l) => l.startsWith('remote-control')), ['remote-control status'], 'only reads the daemon');
});

test('rc.sh: without an agy daemon, open keeps --remote-control and starts no daemon', unixOnly, () => {
  const out = agyOpen('cmd_open_agy demo 2>&1; cat "$PROJECTS_DIR/launch" "$PROJECTS_DIR/agy-calls"');
  assert.match(out, /^agy --remote-control --model some-model /m);
  assert.doesNotMatch(out, /remote-control (start|stop)/);
});

test('rc.sh: a late open leaves a daemon-mode session whose start has scrolled away', unixOnly, () => {
  const out = agyOpen(': > "$PROJECTS_DIR/daemon"; : > "$PROJECTS_DIR/window"; : > "$PROJECTS_DIR/unnamed"; : > "$PROJECTS_DIR/scrolled"; cmd_open_agy demo 2>&1; typed');
  assert.match(out, /already open with agy.*\nnothing$/);
});

// A draft hides agy's footer, so a late open waited the full 60 s for it.
test('rc.sh: a late open on a used daemon-mode session answers at once', unixOnly, () => {
  const out = agyOpen(': > "$PROJECTS_DIR/daemon"; : > "$PROJECTS_DIR/window"; : > "$PROJECTS_DIR/unnamed"; : > "$PROJECTS_DIR/nolink"; echo "> a draft" > "$PROJECTS_DIR/used"; n=0; sleep() { n=$((n+1)); }; cmd_open_agy demo 2>&1; echo "waits $n"; typed');
  assert.match(out, /already open with agy.*\nwaits 1\nnothing$/);
});

test('rc.sh: a late open on a used --remote-control session still prints its link', unixOnly, () => {
  const out = agyOpen(': > "$PROJECTS_DIR/window"; : > "$PROJECTS_DIR/unnamed"; echo "> a draft" > "$PROJECTS_DIR/used"; cmd_open_agy demo 2>&1');
  assert.match(out, /already open with agy: https:\/\/antigravity\.google\.com\/r\/abc-v2$/);
});

test('rc.sh: a name agy did not confirm is not reported as set', unixOnly, () => {
  // send-keys is dropped, so "Conversation renamed to" never appears.
  const out = agyOpen(': > "$PROJECTS_DIR/daemon"; eval "$(declare -f tmux | sed "1s/tmux/fake_tmux/")"; tmux() { [ "$1" = send-keys ] || fake_tmux "$@"; }; cmd_open_agy demo 2>&1');
  assert.match(out, /did not confirm the name/);
  assert.match(out, /demo is open with agy \(not renamed\) under machine claude/);
  assert.doesNotMatch(out, /with agy: "demo on claude"/);
});

// --- closing and stale session files (audit of 2026-12-25: #69, #70, #71, #72, #73) ---
// A throwaway process stands in for the claude process: `close` waits for it to exit.
const closeSnippet = (status, flags = '') => `touch "$KEYS"
sleep 3 & P=$!
echo '{"status":"${status}","statusUpdatedAt":1}' > "$CLAUDE_CONFIG_DIR/sessions/$P.json"
claude_pid() { echo $P; }
cmd_close ${flags} demo 2>&1; echo "exit $?"; cat "$KEYS"`;

test('rc.sh: close --force on a session waiting at a dialog sends Escape before /exit, never Enter into the dialog (#69)', unixOnly, () => {
  const out = rc(closeSnippet('waiting', '--force'), { screen: promptScreen('') });
  const keys = out.split('\n').filter((l) => l.startsWith('send-keys'));
  assert.match(keys[0], /Escape/, out);
  assert.match(keys[1], /\/exit/);
  assert.match(keys[2], /Enter/);
});

test('rc.sh: close without --force refuses a waiting session and types nothing (#69)', unixOnly, () => {
  const out = rc(closeSnippet('waiting'), { screen: promptScreen('') });
  assert.match(out, /still working \(status waiting\)/);
  assert.match(out, /exit 2/);
  assert.doesNotMatch(out, /send-keys/);
});

test('rc.sh: a plain close of an idle session sends no Escape (#69)', unixOnly, () => {
  const out = rc(closeSnippet('idle'), { screen: promptScreen('') });
  assert.doesNotMatch(out, /Escape/);
  assert.match(out, /send-keys .*\/exit/);
});

test('rc.sh: a plain close backs out when a turn started while it typed /exit (#69)', unixOnly, () => {
  // The session file turns busy right after /exit was typed.
  const snippet = `touch "$KEYS"
sleep 3 & P=$!
echo '{"status":"idle","statusUpdatedAt":1}' > "$CLAUDE_CONFIG_DIR/sessions/$P.json"
claude_pid() { echo $P; }
tmux() { command tmux "$@"; if [ "$1" = send-keys ] && [ "\${5:-}" = /exit ]; then echo '{"status":"busy"}' > "$CLAUDE_CONFIG_DIR/sessions/$P.json"; fi; }
cmd_close demo 2>&1; echo "exit $?"; cat "$KEYS"`;
  const out = rc(snippet, { screen: promptScreen('') });
  assert.match(out, /became busy/);
  assert.match(out, /exit 2/);
  assert.doesNotMatch(out, /Enter/);
});

test('rc.sh: a session file whose pid now belongs to another process is not believed (#70)', { skip: process.platform !== 'linux' && 'needs /proc' }, () => {
  // Our own shell's pid, with a procStart that is not its start time.
  const snippet = (start) => `echo "{\"status\":\"idle\",\"procStart\":\"$1\"}" > "$CLAUDE_CONFIG_DIR/sessions/$$.json"; info $$ '.status // "none"'`;
  const real = rc(`s=$(sed 's/^.*) //' /proc/$$/stat | awk '{ print $20 }'); printf '{"status":"idle","procStart":"%s"}' "$s" > "$CLAUDE_CONFIG_DIR/sessions/$$.json"; info $$ .status`);
  assert.equal(real, 'idle');
  assert.equal(rc(`echo '{"status":"idle","procStart":"1"}' > "$CLAUDE_CONFIG_DIR/sessions/$$.json"; info $$ .status`), '');
  assert.equal(rc(`echo '{"status":"idle"}' > "$CLAUDE_CONFIG_DIR/sessions/$$.json"; info $$ .status`), 'idle', 'no procStart: trusted');
});

test('rc.sh: close-idle names a session waiting at a prompt instead of only keeping it (#71)', unixOnly, () => {
  const out = rc(`sleep 3 & P=$!
echo '{"status":"waiting","statusUpdatedAt":1}' > "$CLAUDE_CONFIG_DIR/sessions/$P.json"
claude_pid() { echo $P; }
projects() { echo demo; }
cmd_close_idle`, { screen: promptScreen('') });
  assert.match(out, /keep demo: status waiting/);
  assert.match(out, /NEEDS-ANSWER demo: waiting at a prompt/);
});

test('rc.sh: close-idle --on forwards the keep-open list and the idle limit (#72)', unixOnly, () => {
  const r = machinesWithEnv({ RC_KEEP_OPEN: 'chogan files', RC_IDLE_HOURS: '48' });
  assert.match(r.log, /RC_KEEP_OPEN=chogan\\ files RC_IDLE_HOURS=48 "\$d"\/scripts\/rc\.sh close-idle/);
  assert.equal(r.stdinTar.includes('hub/CLAUDE.md'), true, 'the hub instructions travel too');
});

test('rc.sh: a symlink to another project is not listed as a project (#73)', unixOnly, () => {
  const out = rc(`ln -s "$PROJECTS_DIR/demo" "$PROJECTS_DIR/alias"; projects`, { folders: { demo: ['conversation'] }, windows: [] });
  assert.equal(out, 'demo');
});

test('rc.sh: a closed hub row has no "no status file" note (#73)', unixOnly, () => {
  const r = machines({ config: twoMachines, args: ['list'] });
  const hub = r.stdout.split('\n').find((l) => /\bhub\b/.test(l));
  assert.ok(hub);
  assert.doesNotMatch(hub, /no status file/);
});

test('rc.sh: list asks the machines in parallel, so two machines that are off cost one timeout (#73)', unixOnly, () => {
  const config = { machines: { a: { ssh: 'ha' }, b: { ssh: 'hb' }, c: { ssh: 'hc' } } };
  const t = Date.now();
  const r = machines({ config, args: ['list'], sshDelay: 1 });
  assert.ok(Date.now() - t < 2800, `took ${Date.now() - t} ms`);
  assert.match(r.stdout, /^a\s+unreachable/m);
  assert.match(r.stdout, /^b\s+unreachable/m);
  assert.match(r.stdout, /^c\s+unreachable/m);
});

function machinesWithEnv(env) {
  return machines({ config: twoMachines, sshReply: { laptop: 'closed 0\n' }, args: ['close-idle', '--on', 'hm-pc'], env });
}

test('rc.sh: list marks a session waiting at a prompt (#71)', unixOnly, () => {
  const out = rc(`sleep 3 & P=$!
echo '{"status":"waiting","statusUpdatedAt":1}' > "$CLAUDE_CONFIG_DIR/sessions/$P.json"
claude_pid() { echo $P; }
projects() { echo demo; }
remote_machines() { :; }
cmd_list`, { screen: promptScreen('') });
  assert.match(out, /demo\s+open\s+waiting.*waiting for an answer to a prompt/);
});

test('rc.sh open: refuses with a clear message when little memory is available, except for the hub (#78)', unixOnly, () => {
  const low = { env: { RC_FAKE_AVAIL_MB: '1500' }, folders: { demo: ['conversation'] } };
  const out = rc('( cmd_open demo ) 2>&1; echo "exit $?"', low);
  assert.match(out, /not opening demo: only 1500 MB of memory is available here \(needs 4096 MB/);
  assert.match(out, /exit [1-9]/);
  assert.equal(rc('ensure_memory hub; echo "hub $?"', low), 'hub 0');
  assert.equal(rc('ensure_memory demo; echo "demo $?"', { ...low, env: { RC_FAKE_AVAIL_MB: '8000' } }), 'demo 0');
  assert.equal(rc('ensure_memory demo; echo "demo $?"', { ...low, env: { RC_FAKE_AVAIL_MB: '1500', RC_MIN_AVAIL_MB: '1000' } }), 'demo 0');
  assert.match(rc('( ensure_memory demo ) 2>&1; true', { ...low, env: { RC_FAKE_AVAIL_MB: '1500', RC_MIN_AVAIL_MB: '2000' } }), /needs 2000 MB/);
});

test('rc.sh open: a project that is already open is not refused for memory (#78)', unixOnly, () => {
  const out = rc('claude_pid() { echo 99; }; info() { echo demo; }; ( cmd_open demo ) 2>&1; echo "exit $?"', { env: { RC_FAKE_AVAIL_MB: '10' }, folders: { demo: ['conversation'] } });
  assert.match(out, /demo is already open/);
  assert.match(out, /exit 0/);
});
