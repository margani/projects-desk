# projects-desk

A private dashboard of a person's projects. Claude Code sessions write one JSON
file per project into `status/`. A watcher copies them into D1, and a Worker
renders the page from D1 on every request. `README.md` is the user's view and
`docs/SETUP.md` the install; this file is for working on the code.

## Commands

```sh
npm install
npm test          # unit tests (node:test)
npm run build     # app files + dist/inline.mjs; dist/index.html from local status/*.json
npm run dev       # http://localhost:8787 from local files, rebuilds on every reload
npm run ci        # tests + build
npm run deploy    # build + scripts/deploy.mjs
node scripts/sync-status.mjs   # copy status/*.json into D1 now
node scripts/usage-sync.mjs    # collect usage into D1 now
node scripts/users-sync.mjs    # read user numbers into D1 now (--dry: print only)
node scripts/watch.mjs --status   # the Windows/macOS runner: also --background, --once, --stop
```

## Layout

- `status/<project>.json`: status files, ignored by git. The schema is in
  `STATUS_INSTRUCTIONS.md`, whose "Current schema version" line is the only place
  that names the version.
- `desk.config.json` (from `desk.config.example.json`), or the environment
  variable `DESK_CONFIG_JSON` on a hosted build: Worker name, D1 ids, domains,
  the Claude tab. Read by `scripts/lib/config.mjs`.
  `scripts/write-wrangler.mjs` generates `wrangler.jsonc` from it.
- `schema.sql`: D1 tables `status` (project, body, sha, updated_at) and `usage`
  (key, body, updated_at; keys `github`, `storage`, `apps`, `claude`, `users`).
- `src/worker.mjs` and `scripts/lib/worker.mjs`: the Worker. `/`, `/index.html`
  and `/version.json` read D1 and render; everything else is a static asset. A
  D1 failure answers 503 with the reason, never an empty page.
- `scripts/lib/site.mjs`: `renderSite()`, shared by the Worker and the local
  build so both give the same page. Open pages poll `version.json` and show an
  update notice.
- `scripts/lib/render.mjs`, `desktop-render.mjs`, `activity-render.mjs`,
  `storage-render.mjs`, `claude-render.mjs`: HTML. `src/styles.css` and
  `src/client.js` are inlined. One HTML file, split into views by the URL hash.
- `scripts/build.mjs`: app files and `dist/inline.mjs`. PWA manifest and
  `src/sw.js` too. The manifest link needs `crossorigin="use-credentials"`, or
  Access answers the manifest request with its login redirect.
- `scripts/lib/schema.mjs`: validator, mirrors `STATUS_INSTRUCTIONS.md`.
- `scripts/lib/d1.mjs`: the computer's D1 client, through `bin/cfapi.mjs`.
- `scripts/lib/remote-status.mjs`: before each sync, copies status files of projects
  on the machines in `machines` over ssh, when the remote copy is
  newer. Failures print `REMOTE ...` lines and never fail the sync.
- Where the timers run (#39): `projects-dashboard-users` runs in the always-on
  container `services`, installed with `scripts/install-watcher.sh --only-users`;
  it needs only D1 and the `read`/`edit` tokens. `publish`, `activity` and
  `usage` stay with the sessions (`--skip-users` there): they read status files,
  git checkouts and Claude credentials that live on `claude`.
- `scripts/sync-status.mjs`, `usage-sync.mjs`, `users-sync.mjs`,
  `activity-all.mjs`: collectors run by the timers in `scripts/systemd/`.
  Each failed source keeps its last good numbers and shows a problem.
- `scripts/watch.mjs` and `scripts/lib/runner.mjs`: the computer side on Windows
  and macOS, one Node process doing what the systemd units do on Linux
  (`JOBS`, polling `status/` every 5 s). `scripts/install-autostart.mjs` and
  `scripts/lib/autostart.mjs` start it at login. Linux keeps systemd.
- `bin/cfapi.mjs`: Cloudflare API helper with the saved tokens, never prints one.
  `bin/cfapi` is a thin bash wrapper; `scripts/lib/repo-bin.mjs` `launch()` calls
  Node directly on Windows.
- `scripts/lib/claude-usage.mjs`, `claude-advice.mjs`: the optional Claude tab.
  The endpoint is undocumented, so every field is optional and a changed shape
  becomes a `problem`.
- `scripts/clean-scratch.mjs`, `scripts/lib/scratch-clean.mjs`, the
  `claude-scratch-clean` timer (daily 04:30): deletes old session scratchpads in
  `/tmp/claude-1000/s`, which exist on `claude` only. The owner approved running
  this timer on `claude` as an exception on 2026-12-25 (the global rule keeps
  always-on services on `services`); it covers this timer only. Installed with
  `scripts/install-watcher.sh --with-scratch-clean`, never by default.
- `scripts/rc.sh`, `scripts/rc-session.sh`, `hub/CLAUDE.md`: optional Claude Code
  sessions in tmux.
- `scripts/stop-gate.mjs`, `scripts/lib/stop-gate.mjs`: optional Claude Code
  `Stop` hook that holds a closing message while issues are open
  (`docs/STOP_GATE.md`).
- `scripts/deploy.mjs` and `scripts/lib/deploy.mjs`: deploys, then fails if a
  custom domain answers without an Access login. `scripts/deploy.sh` only calls
  it, for Workers Builds.
- `.github/workflows/checks.yml` runs on Ubuntu, Windows and macOS. There is no
  other proof for the two that are not Linux, so keep all three.

## Rules

- **Nothing reachable from `src/worker.mjs` may compute a path from
  `import.meta.url` at load time.** It is undefined in the Worker bundle, and the
  Worker crashes at startup. `scripts/lib/config.mjs` and `repo-bin.mjs` must stay
  out of that import graph; pass values in instead. A test covers this.
- The page makes no API calls. The Worker reads D1 and nothing else at request
  time. External sources are read on the computer by the timers.
- No framework. `wrangler` is the only dependency.
- `workers_dev` and `preview_urls` stay `false`, so no address can bypass Access.
  A new domain goes into the Access app first, then into the config. Removing one
  goes the other way.
- A broken status file must never fail the build. It renders as a warning card.
- Null fields are hidden, never shown as "null".
- A schema change goes in `STATUS_INSTRUCTIONS.md` first (bump `schema_version`,
  add a migration), then `scripts/lib/schema.mjs` and the renderer. Keep the
  previous version readable (`OLDEST_RENDERED_VERSION`, `FIELDS_BY_VERSION`),
  because projects migrate one session at a time. A change that keeps every
  existing file valid is not a bump.
- The computer side has two publish paths, `scripts/publish-status.sh` (Linux)
  and `publishOutcome` in `scripts/lib/runner.mjs` (Windows, macOS). A change to
  when one notifies goes in both.
- Every `execFile` and `spawn` under `scripts/` passes `windowsHide: true`, or
  each run flashes a console window on Windows. A test covers this.
- Tests use their own fixtures and never read the real `status/` or the private
  config files. A new test must fail on the old code first.
- The systemd units keep the name `projects-dashboard-*`, and `usage` and `status`
  keep their columns, so an existing install can move over without a data
  migration.
- Never commit private data: account ids, real project names, email addresses,
  screenshots of real status. Screenshots use demo data only.

## Checking a UI change

Run the page locally and look at it at 1280 px and 390 px, light and dark, with
Playwright or a browser. To run the real Worker, keep its database outside the
repository:

```sh
node scripts/write-wrangler.mjs && npm run build
npx wrangler d1 execute <name> --local --persist-to /tmp/desk-d1 --file=./schema.sql
npx wrangler dev --local --persist-to /tmp/desk-d1
```

## Lessons

- On Windows, `npm` in PowerShell resolves to `npm.ps1`, which the default
  execution policy blocks. Docs say `npm.cmd` and `npx.cmd`, and setup uses no
  `.ps1` of its own. A test covers the PowerShell blocks in `docs/SETUP.md`.
- Anything run by a timer notifies once per outage, not once per failure. A
  notice per retry put dozens on the desktop during one DNS outage.
- `df` hangs on a stuck rclone FUSE mount, so the storage collector skips
  `fuse.rclone` (`skip_types`) and counts those remotes with `rclone about`.
- A new domain's certificate can take minutes. The deploy check waits up to 10
  minutes for a host to connect, so read the domain's real state before treating
  a timeout as a broken deploy.
- `.gitignore` says `node_modules`, not `node_modules/`, because the slash form
  misses a worktree's symlink. Stage files by name in worktrees.
- Overrides for a display mode go through a variable (`--titlebar-h`) that the
  main rule reads. A second rule in a media query can lose to a later `top: 0`.
- The path unit needs an inotify instance and fails when the user's are all
  taken. The 2-minute timer is the fallback. Check
  `systemctl --user status projects-dashboard-publish.path` when changes stop.
- Use interactive `claude --remote-control`, never server mode
  (`claude remote-control`). With "Require trusted devices" on, server mode cannot
  create a session.
- macOS is not Linux over ssh: bash is 3.2 (`source <(...)` reads nothing),
  sed has no `\x1b` or `\|`, df has no `-B1`, and an ssh command runs in zsh,
  where an unmatched glob is an error. The Linux-only `rc.sh` tests hid all of
  it (#53, #55, #56). Tests of what runs on another machine run on macOS too.
