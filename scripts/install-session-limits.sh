#!/usr/bin/env bash
# Installs the shared memory slice for Claude sessions (#78) as a systemd user
# unit. Backs up a file it would replace, reloads systemd, and restarts nothing:
# a slice only takes effect for scopes started after it exists, which is what
# rc-session.sh does for every newly opened session. Linux with a user systemd.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$dest"
src="$repo/scripts/systemd/claude-sessions.slice"
if [ -e "$dest/claude-sessions.slice" ] && ! cmp -s "$src" "$dest/claude-sessions.slice"; then
  bak="$dest/claude-sessions.slice.bak-$(date +%Y%m%d-%H%M%S)"
  cp -p "$dest/claude-sessions.slice" "$bak"
  echo "backed up the old slice to $bak"
fi
install -m 0644 "$src" "$dest/claude-sessions.slice"
systemctl --user daemon-reload
systemctl --user show claude-sessions.slice -p MemoryHigh -p MemoryMax -p CPUQuotaPerSecUSec
echo "Only sessions opened from now on use it."
