#!/usr/bin/env bash
# Install the nightly backup as a launchd LaunchAgent on the always-on Mac.
# Run this ONCE on the host (it needs to run in the user session where Docker
# Desktop lives — a LaunchAgent, not a system LaunchDaemon).
#
#   ./scripts/install-backup.sh          # install / reinstall
#   ./scripts/install-backup.sh --uninstall
#
# Time override (24-hour clock, the Mac's local time; default 02:30):
#   GRMC_BACKUP_HOUR=3 GRMC_BACKUP_MINUTE=15 ./scripts/install-backup.sh
#
# What gets backed up, where to, how many are kept and the off-machine copy
# are settings of scripts/backup.sh itself (see its header): put them in
# secrets/backup.env on the host. launchd passes no environment of yours, so a
# setting exported in your shell is NOT seen by the nightly run.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$REPO_DIR/scripts/backup.sh"
LABEL="com.grmc.backup"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
HOUR="${GRMC_BACKUP_HOUR:-2}"
MINUTE="${GRMC_BACKUP_MINUTE:-30}"

if [ "${1:-}" = "--uninstall" ]; then
  launchctl unload -w "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
  echo "uninstalled $LABEL (existing backups are left where they are)"
  exit 0
fi

if [ "$(uname)" != "Darwin" ]; then
  echo "This installer targets macOS (launchd). On Linux, run backup.sh from cron/systemd instead." >&2
  exit 1
fi

case "$HOUR" in ''|*[!0-9]*) echo "GRMC_BACKUP_HOUR must be 0-23, got '$HOUR'" >&2; exit 1 ;; esac
case "$MINUTE" in ''|*[!0-9]*) echo "GRMC_BACKUP_MINUTE must be 0-59, got '$MINUTE'" >&2; exit 1 ;; esac
# 10# so that 08 and 09 are read as decimal, not as bad octal.
HOUR=$((10#$HOUR)); MINUTE=$((10#$MINUTE))
if [ "$HOUR" -gt 23 ] || [ "$MINUTE" -gt 59 ]; then
  echo "GRMC_BACKUP_HOUR must be 0-23 and GRMC_BACKUP_MINUTE 0-59" >&2
  exit 1
fi

chmod +x "$SCRIPT"
mkdir -p "$HOME/Library/LaunchAgents"

# No RunAtLoad: installing (or logging in) should not start a backup. If the
# Mac is asleep at the scheduled time, launchd runs the job when it wakes.
cat >"$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$LABEL</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>$SCRIPT</string>
    </array>
    <key>WorkingDirectory</key>
    <string>$REPO_DIR</string>
    <key>StartCalendarInterval</key>
    <dict>
        <key>Hour</key>
        <integer>$HOUR</integer>
        <key>Minute</key>
        <integer>$MINUTE</integer>
    </dict>
    <key>StandardOutPath</key>
    <string>$REPO_DIR/backup.launchd.log</string>
    <key>StandardErrorPath</key>
    <string>$REPO_DIR/backup.launchd.log</string>
</dict>
</plist>
PLIST

# Reload (unload first so a changed plist is picked up).
launchctl unload -w "$PLIST" 2>/dev/null || true
launchctl load -w "$PLIST"

printf 'installed %s — runs every night at %02d:%02d\n' "$LABEL" "$HOUR" "$MINUTE"
echo "  script:   $SCRIPT"
echo "  plist:    $PLIST"
echo "  settings: $REPO_DIR/secrets/backup.env (optional; see the header of backup.sh)"
echo "  logs:     $REPO_DIR/backup.log (backup) + $REPO_DIR/backup.launchd.log (launchd)"
echo "Check status:  launchctl list | grep $LABEL"
echo "Run once now:  bash $SCRIPT; tail -n 20 $REPO_DIR/backup.log"
