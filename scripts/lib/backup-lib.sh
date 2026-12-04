#!/usr/bin/env bash
# Helpers for scripts/backup.sh, the nightly backup of the always-on stack.
# This file is SOURCED, not run, after scripts/lib/migrate-lib.sh (it reuses
# err, env_get, write_manifest and volume_backup from there). Everything here
# is a small, testable function (see scripts/test/backup-lib.test.sh).
#
# Failure convention, as in migrate-lib.sh: functions print "ERROR: ..." to
# stderr and return 1. Written for the bash 3.2 that ships with macOS.

# The volumes worth a nightly tarball: uploads and recordings that exist
# nowhere else, plus the TLS certificate store (small, and saves a re-issue).
# pgdata is deliberately NOT here: a tar of a running Postgres data directory
# is not a consistent copy, so the databases are backed up with pg_dumpall
# instead. whisperdata is only downloaded models.
# shellcheck disable=SC2034  # consumed by scripts/backup.sh
BACKUP_VOLUMES_DEFAULT="minutesdata narthextvdata socialpostsdata letsencrypt"

# What a finished backup directory is called: 20261204-023000. Sorting the
# names sorts the backups by age, which is what retention relies on.
BACKUP_NAME_GLOB='[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]'

backup_stamp() { date '+%Y%m%d-%H%M%S'; }

# One setting: the environment wins, then KEY=... in the settings file (read
# as text, never executed), then the default.
backup_setting() { # <KEY> <settings-file> [default]
  local key="$1" file="$2" default="${3:-}" value
  eval "value=\"\${$key:-}\""
  [ -n "$value" ] || value="$(env_get "$file" "$key")"
  [ -n "$value" ] || value="$default"
  printf '%s\n' "$value"
}

sha256_of() { # <file>  -> the hex digest alone
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Write <dir>/SHA256SUMS covering every other file in <dir> (not recursive: a
# backup directory is flat), in the format `shasum -a 256 -c` and
# `sha256sum -c` both read.
write_checksums() { # <dir>
  local dir="$1" f name
  : >"$dir/SHA256SUMS"
  for f in "$dir"/*; do
    [ -f "$f" ] || continue
    name="$(basename "$f")"
    [ "$name" = "SHA256SUMS" ] && continue
    printf '%s  %s\n' "$(sha256_of "$f")" "$name" >>"$dir/SHA256SUMS" || return 1
  done
}

# Check every file listed in <dir>/SHA256SUMS. Fails on a changed or missing
# file, and on a directory with no checksums at all.
verify_checksums() { # <dir>
  local dir="$1" want name bad=0 seen=0
  [ -s "$dir/SHA256SUMS" ] || { err "no SHA256SUMS in $dir"; return 1; }
  while read -r want name; do
    [ -n "$name" ] || continue
    seen=1
    if [ ! -f "$dir/$name" ]; then
      err "$name is listed in SHA256SUMS but missing from $dir"; bad=1
    elif [ "$(sha256_of "$dir/$name")" != "$want" ]; then
      err "$name does not match its checksum"; bad=1
    fi
  done <"$dir/SHA256SUMS"
  [ "$seen" -eq 1 ] || { err "SHA256SUMS in $dir lists nothing"; return 1; }
  [ "$bad" -eq 0 ]
}

# pg_dumpall ends its output with a fixed line. A dump that was cut short (the
# container stopped, the disk filled) is still valid gzip up to the cut, so the
# last line is the only proof the dump is whole.
dump_is_complete() { # <postgres.sql.gz>
  [ -s "$1" ] || { err "the database dump is missing or empty: $1"; return 1; }
  gzip -t "$1" 2>/dev/null || { err "the database dump is not valid gzip: $1"; return 1; }
  gzip -dc "$1" | tail -n 5 | grep -q 'PostgreSQL database cluster dump complete' \
    || { err "the database dump is cut short (no end marker): $1"; return 1; }
}

# Finished backups under <root>, oldest first, one name per line. Anything not
# named like a backup (a .partial-* left by a failed run, a stray file) is
# never listed, so retention can never delete it by mistake.
list_backups() { # <root>
  local d
  for d in "$1"/$BACKUP_NAME_GLOB; do
    [ -d "$d" ] && basename "$d"
  done | sort
  return 0
}

# Retention. Removes a finished backup when it is beyond the newest <keep>, or
# (with <keep_days> above 0) when it is more than <keep_days> days old. The
# newest backup is never removed, whatever the settings say. Prints the names
# it removed.
prune_backups() { # <root> <keep> <keep_days>
  local root="$1" keep="$2" days="$3" names total i=0 name drop
  case "$keep" in ''|*[!0-9]*) err "keep count must be a whole number, got '$keep'"; return 1 ;; esac
  case "$days" in ''|*[!0-9]*) err "keep days must be a whole number, got '$days'"; return 1 ;; esac
  [ "$keep" -ge 1 ] || keep=1
  names="$(list_backups "$root")"
  [ -n "$names" ] || return 0
  total="$(printf '%s\n' "$names" | wc -l | tr -d ' ')"
  for name in $names; do
    i=$((i + 1))
    [ "$i" -eq "$total" ] && break   # the newest always stays
    drop=0
    [ $((total - i)) -ge "$keep" ] && drop=1
    if [ "$drop" -eq 0 ] && [ "$days" -gt 0 ] \
      && [ -n "$(find "$root/$name" -maxdepth 0 -mtime +"$days" 2>/dev/null)" ]; then
      drop=1
    fi
    if [ "$drop" -eq 1 ]; then
      rm -rf "${root:?}/$name" || return 1
      printf '%s\n' "$name"
    fi
  done
}

# The off-machine copy: run the configured command with the finished backup's
# location in its environment. The command is the host owner's own (an rclone
# or rsync line kept outside the repo), so its credentials never come near
# this script.
run_offsite() { # <command> <backup-dir>
  local cmd="$1" dir="$2"
  [ -n "$cmd" ] || return 0
  GRMC_BACKUP_PATH="$dir" GRMC_BACKUP_NAME="$(basename "$dir")" GRMC_BACKUP_ROOT="$(dirname "$dir")" \
    bash -c "$cmd" || { err "the off-machine copy failed: $cmd"; return 1; }
}
