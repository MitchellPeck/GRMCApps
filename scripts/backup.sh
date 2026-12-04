#!/usr/bin/env bash
# Nightly backup of the always-on stack. Run on the host (the always-on Mac),
# from this repo, with the stack up. scripts/install-backup.sh schedules it.
#
#   ./scripts/backup.sh            # take a backup now
#   ./scripts/backup.sh --verify DIR   # re-check an existing backup's checksums
#
# Each run writes one directory, <root>/<YYYYMMDD-HHMMSS>/, holding:
#   postgres.sql.gz   every app's database (pg_dumpall, run inside the postgres
#                     container; the stack keeps running)
#   <volume>.tgz      one tarball per data volume (uploads, recordings, certs)
#   config.tgz        .env, secrets/ and the tunnel config: what a restore
#                     needs besides the data (skip with GRMC_BACKUP_CONFIG=0)
#   MANIFEST          when, which commit, what is inside
#   SHA256SUMS        a checksum for each file above
# It is built under a .partial-* name and renamed only once everything
# verified, so a directory with a date for a name is always a whole backup.
# Old backups are then removed (retention) and, if configured, the new one is
# copied off the machine.
#
# A BACKUP HOLDS EVERY SECRET AND ALL THE DATA. The backup folder is created
# owner-only; send it off the machine only to somewhere private and encrypted
# (an rclone crypt remote, for instance).
#
# Settings: an environment variable wins; otherwise KEY=value in
# secrets/backup.env (gitignored, read as text and never executed); otherwise
# the default.
#   GRMC_BACKUP_DIR          where backups go          (default: ~/GRMCApps-backups)
#   GRMC_BACKUP_KEEP         how many to keep          (default: 14)
#   GRMC_BACKUP_KEEP_DAYS    also drop older than this (default: 0 = no age limit)
#   GRMC_BACKUP_VOLUMES      volumes to tar            (default: see backup-lib.sh)
#   GRMC_BACKUP_CONFIG       0 to leave .env/secrets out of the backup
#   GRMC_BACKUP_OFFSITE_CMD  a command run after a good backup, with
#                            GRMC_BACKUP_PATH (the new directory),
#                            GRMC_BACKUP_NAME and GRMC_BACKUP_ROOT set, e.g.
#                              rclone copy "$GRMC_BACKUP_PATH" "offsite-crypt:grmcapps/$GRMC_BACKUP_NAME"
#                            The remote and its credentials live in rclone's
#                            own config on the host, never in this repo.
#   GRMC_BACKUP_LOG          log file                  (default: <repo>/backup.log)
#
# Exit status: 0 only if the backup was written and verified AND the
# off-machine copy (when configured) succeeded. Restore: DEPLOY.md, "Backups".
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/lib/migrate-lib.sh
source "$REPO_DIR/scripts/lib/migrate-lib.sh"
# shellcheck source=scripts/lib/backup-lib.sh
source "$REPO_DIR/scripts/lib/backup-lib.sh"

# launchd runs with a minimal PATH; make sure docker (and rclone) are found.
# Appended, so whatever the caller has first still wins.
export PATH="${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}:/opt/homebrew/bin:/usr/local/bin"
# No AppleDouble ._* sidecars in the tarballs.
export COPYFILE_DISABLE=1

die() { err "$@"; exit 1; }

if [ "${1:-}" = "--verify" ]; then
  [ $# -eq 2 ] || die "usage: $0 --verify <backup directory>"
  verify_checksums "$2" && dump_is_complete "$2/postgres.sql.gz" && echo "ok: $2"
  exit $?
fi
[ $# -eq 0 ] || die "unknown argument: $1 (usage: $0 [--verify DIR])"

SETTINGS="$REPO_DIR/secrets/backup.env"
ROOT="$(backup_setting GRMC_BACKUP_DIR "$SETTINGS" "$HOME/GRMCApps-backups")"
KEEP="$(backup_setting GRMC_BACKUP_KEEP "$SETTINGS" 14)"
KEEP_DAYS="$(backup_setting GRMC_BACKUP_KEEP_DAYS "$SETTINGS" 0)"
VOLUMES="$(backup_setting GRMC_BACKUP_VOLUMES "$SETTINGS" "$BACKUP_VOLUMES_DEFAULT")"
WITH_CONFIG="$(backup_setting GRMC_BACKUP_CONFIG "$SETTINGS" 1)"
OFFSITE_CMD="$(backup_setting GRMC_BACKUP_OFFSITE_CMD "$SETTINGS" "")"
LOG="$(backup_setting GRMC_BACKUP_LOG "$SETTINGS" "$REPO_DIR/backup.log")"

# Single-run lock (mkdir is atomic; no flock needed on macOS).
LOCKDIR="${TMPDIR:-/tmp}/grmc-backup.lock"
if ! mkdir "$LOCKDIR" 2>/dev/null; then
  # A lock older than 12 hours is left over from a run that was killed (a
  # reboot mid-backup); without this, every later night would skip in silence.
  if [ -n "$(find "$LOCKDIR" -maxdepth 0 -mmin +720 2>/dev/null)" ]; then
    echo "$(date '+%FT%T%z') taking over a stale lock from an interrupted backup" >>"$LOG"
  else
    echo "$(date '+%FT%T%z') another backup is running; skipping" >>"$LOG"
    exit 0
  fi
fi
WORK=""
cleanup() {
  # A run that did not finish leaves nothing behind that looks like a backup.
  [ -n "$WORK" ] && [ -d "$WORK" ] && rm -rf "$WORK"
  rmdir "$LOCKDIR" 2>/dev/null || true
}
trap cleanup EXIT

exec >>"$LOG" 2>&1
echo "=== $(date '+%FT%T%z') backup ==="
cd "$REPO_DIR"

docker info >/dev/null 2>&1 || die "Docker is not running; nothing was backed up"
PROJECT="$(compose_project_name "$REPO_DIR")"
PG_USER="$(env_get "$REPO_DIR/.env" POSTGRES_USER)"
[ -n "$PG_USER" ] || PG_USER="postgres"

umask 077
mkdir -p "$ROOT"
chmod 700 "$ROOT"
NAME="$(backup_stamp)"
[ ! -e "$ROOT/$NAME" ] || die "$ROOT/$NAME already exists"
WORK="$ROOT/.partial-$NAME"
rm -rf "$WORK"
mkdir "$WORK"

# 1. The databases. pg_dumpall runs inside the postgres container as the
#    superuser over its local socket, so no password leaves .env. --clean
#    --if-exists makes the dump restorable onto a freshly initialised volume
#    (where db/init has already created empty databases and roles).
echo "dumping the databases"
docker compose exec -T postgres pg_dumpall -U "$PG_USER" --clean --if-exists | gzip >"$WORK/postgres.sql.gz" \
  || die "pg_dumpall failed; no backup was written"
dump_is_complete "$WORK/postgres.sql.gz" || die "no backup was written"

# 2. The data volumes.
SAVED_VOLUMES=""
for name in $VOLUMES; do
  vol="${PROJECT}_${name}"
  if ! volume_exists "$vol"; then
    # Named in the settings but not on this host: say so, and fail the run at
    # the end rather than quietly backing up less than was asked for.
    err "volume $vol does not exist; it is not in this backup"
    MISSING_VOLUMES="${MISSING_VOLUMES:-} $name"
    continue
  fi
  echo "saving volume $vol"
  volume_backup "$vol" "$WORK/$name.tgz" || die "could not save volume $vol; no backup was written"
  gzip -t "$WORK/$name.tgz" || die "the tarball of $vol is damaged; no backup was written"
  SAVED_VOLUMES="$SAVED_VOLUMES $name"
done

# 3. The host-only files a restore needs: without .env the restored databases
#    have passwords nothing knows.
CONFIG_FILES=""
if [ "$WITH_CONFIG" != "0" ]; then
  for f in "${MIGRATE_FILES[@]}"; do
    [ -f "$REPO_DIR/$f" ] && CONFIG_FILES="$CONFIG_FILES $f"
  done
  if [ -n "$CONFIG_FILES" ]; then
    echo "saving host config:$CONFIG_FILES"
    # shellcheck disable=SC2086  # the list is split on purpose; no path here has a space
    tar -czf "$WORK/config.tgz" -C "$REPO_DIR" $CONFIG_FILES || die "could not save the host config; no backup was written"
  fi
fi

write_manifest "$WORK" \
  "format=1" \
  "created=$(date -u '+%Y-%m-%dT%H:%M:%SZ')" \
  "hostname=$(hostname)" \
  "project=$PROJECT" \
  "git_sha=$(git rev-parse HEAD 2>/dev/null || echo unknown)" \
  "volumes=${SAVED_VOLUMES# }" \
  "config=${CONFIG_FILES# }"
write_checksums "$WORK" || die "could not write the checksums; no backup was written"
verify_checksums "$WORK" || die "the backup did not verify; no backup was written"

mv "$WORK" "$ROOT/$NAME"
WORK=""
echo "backup written: $ROOT/$NAME ($(du -sh "$ROOT/$NAME" | cut -f1))"

STATUS=0
if [ -n "${MISSING_VOLUMES:-}" ]; then
  err "this backup is missing volumes:${MISSING_VOLUMES} (check GRMC_BACKUP_VOLUMES)"
  STATUS=1
fi

# 4. Retention: only after a good backup, so a run of failures never eats the
#    last good copies.
removed="$(prune_backups "$ROOT" "$KEEP" "$KEEP_DAYS")" || STATUS=1
for old in $removed; do echo "removed old backup $old"; done

# 5. Off the machine.
if [ -n "$OFFSITE_CMD" ]; then
  echo "copying off the machine"
  if run_offsite "$OFFSITE_CMD" "$ROOT/$NAME"; then
    echo "off-machine copy done"
  else
    STATUS=1
  fi
else
  echo "no GRMC_BACKUP_OFFSITE_CMD set: this backup exists only on this machine"
fi

[ "$STATUS" -eq 0 ] && echo "backup complete" || echo "backup finished WITH ERRORS (see above)"
exit "$STATUS"
