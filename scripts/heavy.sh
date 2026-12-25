#!/usr/bin/env bash
# Runs a heavy command (Android/site build, full test suite, Playwright) while
# holding one lock shared by every session on this machine, so heavy jobs take
# turns. On 2026-12-25 three of them started within three minutes and the
# container stalled under memory pressure for 45 minutes (#78).
#
#   heavy.sh [--timeout SECONDS] [--name LABEL] -- command [args...]
#
# Waits up to RC_HEAVY_TIMEOUT (default 1800 s) and then exits 75 without
# running the command, saying who holds the lock. A job started from inside a
# heavy job (npm run ci calling npm test) does not wait for itself.
# Without flock (macOS) the command runs unlocked, with a notice.
set -uo pipefail

timeout="${RC_HEAVY_TIMEOUT:-1800}"
label=""
while [ $# -gt 0 ]; do
  case "$1" in
    --timeout) timeout="${2:?--timeout needs seconds}"; shift 2 ;;
    --name) label="${2:?--name needs a label}"; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { echo "usage: heavy.sh [--timeout S] [--name LABEL] -- command [args...]" >&2; exit 64; }

if [ -n "${HEAVY_LOCK_HELD:-}" ]; then exec "$@"; fi
if ! command -v flock >/dev/null 2>&1; then
  echo "heavy.sh: flock is not installed here; running without the heavy-job lock." >&2
  exec "$@"
fi

lock="${RC_HEAVY_LOCK:-${XDG_RUNTIME_DIR:-/tmp}/claude-heavy.lock}"
holder="$lock.holder"
label="${label:-$*}"
exec 9>>"$lock" || { echo "heavy.sh: cannot open $lock; running without the lock." >&2; exec "$@"; }

if ! flock -n 9; then
  echo "heavy.sh: another heavy job holds the lock ($(cat "$holder" 2>/dev/null || echo 'unknown')); waiting up to ${timeout}s for: $label" >&2
  if ! flock -w "$timeout" 9; then
    echo "heavy.sh: gave up after ${timeout}s; the lock is still held by $(cat "$holder" 2>/dev/null || echo 'unknown'). Not running: $label" >&2
    exit 75
  fi
fi
printf '%s (pid %s, since %s)\n' "$label" "$$" "$(date -u +%H:%M:%SZ)" > "$holder"

export HEAVY_LOCK_HELD=1
# The command does not inherit the lock descriptor, so a daemon it leaves
# behind cannot keep the lock after the job ends.
"$@" 9>&- &
child=$!
trap 'kill -TERM "$child" 2>/dev/null' TERM INT HUP
wait "$child"; rc=$?
# A trapped signal ends the first wait early; wait for the real exit status.
while kill -0 "$child" 2>/dev/null; do wait "$child"; rc=$?; done
: > "$holder"
exit "$rc"
