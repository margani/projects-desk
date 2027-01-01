#!/usr/bin/env bash
# The one daily cleanup job (claude-scratch-clean.service). There were two timers
# doing overlapping work, one of them running an unversioned script (#89).
# Every step runs even when an earlier one fails; the exit code is the worst one.
#   scripts/daily-clean.sh <node>
set -uo pipefail
node="${1:?usage: daily-clean.sh <node>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rc=0
step() { "$@" || { local s=$?; echo "failed ($s): $*" >&2; (( s > rc )) && rc=$s; }; }
step "$node" "$here/clean-scratch.mjs" --apply
step "$node" "$here/clean-tmp.mjs" --apply
step bash "$here/disk-cleanup.sh"
exit "$rc"
