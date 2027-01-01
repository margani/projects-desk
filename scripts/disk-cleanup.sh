#!/usr/bin/env bash
# Part of the daily cleanup (scripts/daily-clean.sh): leftovers older than a day. 2026-11-30: the disk reached 91%,
# with 11G of headless Chrome temp profiles that nothing ever removed and 8G of
# Docker build cache.
#   scripts/disk-cleanup.sh [--dry-run]
set -uo pipefail
dry="${1:-}"
rc=0
run() { if [ "$dry" = --dry-run ]; then echo "would run: $*"; else "$@" || { echo "failed: $*" >&2; rc=1; }; fi; }

# Every running command line, working folder and open file, so that nothing a
# long-running browser or `npm exec` still uses is removed.
inuse="$(mktemp)"; trap 'rm -f "$inuse"' EXIT
{
  cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\0' '\n'
  find /proc/[0-9]*/cwd /proc/[0-9]*/exe /proc/[0-9]*/fd -maxdepth 1 -type l -printf '%l\n' 2>/dev/null
} > "$inuse"

# remove_old <parent> <name pattern>
remove_old() {
  local parent="$1" d removed=0 kept=0
  [ -d "$parent" ] || return 0
  while IFS= read -r -d '' d; do
    if grep -qF -- "$d" "$inuse"; then kept=$((kept + 1)); continue; fi
    if [ "$dry" != --dry-run ]; then rm -rf -- "$d" || { rc=1; continue; }; fi
    removed=$((removed + 1))
  done < <(find "$parent" -mindepth 1 -maxdepth 1 -type d -name "$2" -mtime +0 -print0)
  echo "$parent: removed $removed, kept $kept in use${dry:+ (dry run)}"
}

# Claude Code's own per-session folders (/tmp/claude-<uid>/<project>/<uuid>;
# the s/<12 digits> scratchpads belong to clean-scratch.mjs) of closed sessions with nothing changed for a day. 2026-12-03:
# 5G of them filled the memory the sessions share and Remote Control dropped.
remove_scratch() {
  local root="${SCRATCH_ROOT:-/tmp/claude-$(id -u)}" f pid id d removed=0 kept=0 live=" "
  [ -d "$root" ] || return 0
  for f in "$HOME"/.claude/sessions/*.json; do
    [ -e "$f" ] || continue
    pid="${f##*/}"; kill -0 "${pid%.json}" 2>/dev/null || continue
    # An unreadable live session would make its folder look closed.
    id="$(jq -er .sessionId "$f")" || { echo "failed: cannot read $f; scratchpads left alone" >&2; rc=1; return 0; }
    live="$live$id "
  done
  for d in "$root"/*/????????-????-????-????-????????????; do
    [ -d "$d" ] || continue
    if [[ "$live" == *" ${d##*/} "* ]] || grep -qF -- "$d" "$inuse" ||
       [ -n "$(find "$d" -newermt '24 hours ago' -print -quit)" ]; then
      kept=$((kept + 1)); continue
    fi
    if [ "$dry" != --dry-run ]; then
      # Go's module cache is read-only, and rm alone fails on it.
      { chmod -R u+w -- "$d" && rm -rf -- "$d"; } || { rc=1; continue; }
    fi
    removed=$((removed + 1))
  done
  echo "$root: removed $removed, kept $kept${dry:+ (dry run)}"
}

df -h / | tail -1
remove_old "$HOME/.cache/google-chrome-headless" 'scoped_dir*'
remove_old "$HOME/.npm/_npx" '*'
remove_scratch
command -v docker >/dev/null && run sudo -n docker builder prune -af --filter until=24h
command -v npm >/dev/null && run npm cache clean --force
command -v apt-get >/dev/null && run sudo -n apt-get clean
df -h / | tail -1
exit $rc
