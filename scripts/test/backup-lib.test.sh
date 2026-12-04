#!/usr/bin/env bash
# Tests for scripts/lib/backup-lib.sh (the nightly-backup helpers).
#
#   ./scripts/test/backup-lib.test.sh
#
# Needs no Docker and touches nothing outside a temp directory. No test
# framework: plain bash + asserts, as in migrate-lib.test.sh.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/migrate-lib.sh
source "$HERE/../lib/migrate-lib.sh" || { echo "FATAL: cannot source migrate-lib.sh"; exit 1; }
# shellcheck source=scripts/lib/backup-lib.sh
source "$HERE/../lib/backup-lib.sh" || { echo "FATAL: cannot source backup-lib.sh"; exit 1; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/backup-lib-test.XXXXXX")"
PASS=0; FAIL=0
trap 'rm -rf "$TMP"' EXIT

pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [ $# -gt 1 ] && echo "       $2"; }
assert_eq() { # <name> <expected> <actual>
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "expected '$2', got '$3'"; fi
}
assert_ok() { # <name> <cmd...>
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name" "expected success"; fi
}
assert_fails() { # <name> <cmd...>
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then fail "$name" "expected failure"; else pass "$name"; fi
}
# A finished backup directory, optionally aged by whole days.
make_backup() { # <root> <name> [days-old]
  mkdir -p "$1/$2"
  printf 'data\n' >"$1/$2/postgres.sql.gz"
  if [ -n "${3:-}" ]; then
    # Portable "N days ago": python is already a dependency of the migrate tests.
    touch -t "$(python3 -c "import datetime,sys; print((datetime.datetime.now()-datetime.timedelta(days=int(sys.argv[1]))).strftime('%Y%m%d%H%M'))" "$3")" "$1/$2"
  fi
}
names() { tr '\n' ' ' | sed 's/ $//'; }

echo "backup_stamp"
stamp="$(backup_stamp)"
# shellcheck disable=SC2254  # the glob is meant to be a pattern here
case "$stamp" in $BACKUP_NAME_GLOB) pass "a stamp is named like a backup ($stamp)" ;; *) fail "a stamp is named like a backup" "got '$stamp'" ;; esac

echo "backup_setting"
# The file is plain KEY=value text: the command is written as it would be typed.
printf 'GRMC_BACKUP_KEEP=30\nGRMC_BACKUP_OFFSITE_CMD=rclone copy "$GRMC_BACKUP_PATH" "remote:x/$GRMC_BACKUP_NAME"\nEVIL=$(touch %s/pwned)\n' "$TMP" >"$TMP/backup.env"
assert_eq "falls back to the default" "14" "$( (unset GRMC_BACKUP_KEEP_DAYS; backup_setting GRMC_BACKUP_KEEP_DAYS "$TMP/backup.env" 14) )"
assert_eq "reads the settings file" "30" "$( (unset GRMC_BACKUP_KEEP; backup_setting GRMC_BACKUP_KEEP "$TMP/backup.env" 14) )"
assert_eq "the environment wins over the file" "7" "$(GRMC_BACKUP_KEEP=7 backup_setting GRMC_BACKUP_KEEP "$TMP/backup.env" 14)"
assert_eq "a missing file is just the default" "14" "$( (unset GRMC_BACKUP_KEEP; backup_setting GRMC_BACKUP_KEEP "$TMP/none.env" 14) )"
assert_eq "a command keeps its quotes and \$VARS for later" 'rclone copy "$GRMC_BACKUP_PATH" "remote:x/$GRMC_BACKUP_NAME"' \
  "$( (unset GRMC_BACKUP_OFFSITE_CMD; backup_setting GRMC_BACKUP_OFFSITE_CMD "$TMP/backup.env") )"
(unset EVIL; backup_setting EVIL "$TMP/backup.env" >/dev/null)
assert_fails "the settings file is read, never run" test -e "$TMP/pwned"

echo "checksums"
mkdir -p "$TMP/b1"
printf 'one\n' >"$TMP/b1/postgres.sql.gz"; printf 'two\n' >"$TMP/b1/minutesdata.tgz"; printf 'format=1\n' >"$TMP/b1/MANIFEST"
assert_eq "sha256_of matches a known digest" "2c8b08da5ce60398e1f19af0e5dccc744df274b826abe585eaba68c525434806" "$(sha256_of "$TMP/b1/postgres.sql.gz")"
assert_ok "write_checksums" write_checksums "$TMP/b1"
assert_eq "lists every file but itself" "MANIFEST minutesdata.tgz postgres.sql.gz" "$(sed 's/^[0-9a-f]*  //' "$TMP/b1/SHA256SUMS" | sort | names)"
assert_ok "a fresh backup verifies" verify_checksums "$TMP/b1"
if command -v sha256sum >/dev/null 2>&1; then
  assert_ok "the file is in sha256sum's own format" sh -c "cd '$TMP/b1' && sha256sum -c SHA256SUMS"
else
  assert_ok "the file is in shasum's own format" sh -c "cd '$TMP/b1' && shasum -a 256 -c SHA256SUMS"
fi
printf 'tampered\n' >"$TMP/b1/minutesdata.tgz"
assert_fails "a changed file fails" verify_checksums "$TMP/b1"
printf 'two\n' >"$TMP/b1/minutesdata.tgz"
assert_ok "and passes again once restored" verify_checksums "$TMP/b1"
rm "$TMP/b1/postgres.sql.gz"
assert_fails "a missing file fails" verify_checksums "$TMP/b1"
mkdir -p "$TMP/b2"; printf 'x\n' >"$TMP/b2/postgres.sql.gz"
assert_fails "no SHA256SUMS at all fails" verify_checksums "$TMP/b2"
: >"$TMP/b2/SHA256SUMS"
assert_fails "an empty SHA256SUMS fails" verify_checksums "$TMP/b2"

echo "dump_is_complete"
printf -- '--\n-- PostgreSQL database cluster dump\n--\nCREATE ROLE x;\n--\n-- PostgreSQL database cluster dump complete\n--\n\n' | gzip >"$TMP/whole.sql.gz"
assert_ok "a whole dump passes" dump_is_complete "$TMP/whole.sql.gz"
printf -- '--\n-- PostgreSQL database cluster dump\n--\nCREATE ROLE x;\n' | gzip >"$TMP/cut.sql.gz"
assert_fails "a dump cut short fails, though it is valid gzip" dump_is_complete "$TMP/cut.sql.gz"
: >"$TMP/empty.sql.gz"
assert_fails "an empty file fails" dump_is_complete "$TMP/empty.sql.gz"
printf 'not gzip at all, but it does say PostgreSQL database cluster dump complete\n' >"$TMP/plain.sql.gz"
assert_fails "something that is not gzip fails" dump_is_complete "$TMP/plain.sql.gz"
assert_fails "a missing file fails" dump_is_complete "$TMP/nope.sql.gz"

echo "list_backups"
R="$TMP/root"; mkdir -p "$R"
assert_eq "an empty folder lists nothing" "" "$(list_backups "$R")"
assert_eq "a folder that does not exist lists nothing" "" "$(list_backups "$TMP/no-such-root")"
for n in 20261203-023000 20261201-023000 20261202-023000; do make_backup "$R" "$n"; done
mkdir -p "$R/.partial-20261204-023000" "$R/notes" "$R/20261204"; touch "$R/20261205-023000"
assert_eq "finished backups only, oldest first" "20261201-023000 20261202-023000 20261203-023000" "$(list_backups "$R" | names)"

echo "prune_backups"
assert_eq "keeps everything when under the count" "" "$(prune_backups "$R" 5 0 | names)"
assert_eq "removes the oldest beyond the count" "20261201-023000" "$(prune_backups "$R" 2 0 | names)"
assert_eq "what is left" "20261202-023000 20261203-023000" "$(list_backups "$R" | names)"
assert_ok "an unfinished run is left alone" test -d "$R/.partial-20261204-023000"
assert_ok "an unrelated folder is left alone" test -d "$R/notes"
assert_ok "an unrelated file is left alone" test -f "$R/20261205-023000"
assert_eq "a count of 0 still keeps the newest" "20261202-023000" "$(prune_backups "$R" 0 0 | names)"
assert_eq "the newest is what stayed" "20261203-023000" "$(list_backups "$R" | names)"
assert_fails "a count that is not a number is refused" prune_backups "$R" lots 0
assert_fails "days that are not a number are refused" prune_backups "$R" 5 -1
assert_eq "and nothing was removed" "20261203-023000" "$(list_backups "$R" | names)"

A="$TMP/aged"; mkdir -p "$A"
make_backup "$A" 20261101-023000 33; make_backup "$A" 20261120-023000 14; make_backup "$A" 20261203-023000 1
assert_eq "no age limit: old backups stay" "" "$(prune_backups "$A" 10 0 | names)"
assert_eq "an age limit removes only what is older" "20261101-023000" "$(prune_backups "$A" 10 30 | names)"
assert_eq "count and age together" "20261120-023000" "$(prune_backups "$A" 1 30 | names)"
O="$TMP/allold"; mkdir -p "$O"
make_backup "$O" 20260101-023000 300; make_backup "$O" 20260102-023000 299
assert_eq "when every backup is too old, the newest still stays" "20260101-023000" "$(prune_backups "$O" 10 30 | names)"
assert_eq "the survivor" "20260102-023000" "$(list_backups "$O" | names)"
assert_eq "an empty folder prunes nothing" "" "$(mkdir -p "$TMP/none" && prune_backups "$TMP/none" 3 3 | names)"

echo "run_offsite"
assert_ok "no command is not an error" run_offsite "" "$R/20261203-023000"
# shellcheck disable=SC2016  # the command's variables are for run_offsite to fill in
run_offsite 'printf "%s|%s|%s" "$GRMC_BACKUP_PATH" "$GRMC_BACKUP_NAME" "$GRMC_BACKUP_ROOT" >"$GRMC_BACKUP_ROOT/offsite.txt"' "$R/20261203-023000"
assert_eq "the command sees where the backup is" "$R/20261203-023000|20261203-023000|$R" "$(cat "$R/offsite.txt")"
assert_fails "a failing command is a failure" run_offsite "exit 3" "$R/20261203-023000"
assert_fails "so is a command that does not exist" run_offsite "no-such-uploader-xyz copy" "$R/20261203-023000"

echo
echo "passed=$PASS failed=$FAIL"
[ "$FAIL" -eq 0 ]
