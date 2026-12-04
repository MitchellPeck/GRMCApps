#!/usr/bin/env bash
# End-to-end test of scripts/backup.sh and scripts/install-backup.sh against a
# STAND-IN for Docker, so it runs anywhere and can never touch the real stack.
#
#   ./scripts/test/backup.test.sh
#
# The scripts are copied into a throwaway "repo" with its own .env and
# secrets, and a fake `docker` (plus fake `launchctl` and `uname` for the
# installer) is put first on PATH. The fake answers the exact commands the
# backup runs: `docker info`, `docker compose exec -T postgres pg_dumpall ...`,
# `docker volume inspect`, and the `docker run ... tar` that volume_backup uses.
# What this does NOT prove is that real Docker and a real Postgres behave the
# same; scripts/test/migrate-lib.test.sh covers the real volume round-trip.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/backup-test.XXXXXX")"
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
names() { tr '\n' ' ' | sed 's/ $//'; }

# ── a throwaway repo ────────────────────────────────────────────────────────
REPO="$TMP/GRMCApps"            # compose project name: grmcapps
mkdir -p "$REPO/scripts/lib" "$REPO/secrets" "$REPO/cloudflared"
cp "$HERE/../backup.sh" "$HERE/../install-backup.sh" "$REPO/scripts/"
cp "$HERE/../lib/migrate-lib.sh" "$HERE/../lib/backup-lib.sh" "$REPO/scripts/lib/"
printf 'BASE_DOMAIN=grmc.app\nPOSTGRES_USER=pgadmin\nPOSTGRES_PASSWORD=dbSECRET\n' >"$REPO/.env"
printf '{"auths":{"ghcr.io":{"auth":"x"}}}\n' >"$REPO/secrets/ghcr-auth.json"
printf 'tunnel: 1111-2222\n' >"$REPO/cloudflared/config.yml"

# ── the stand-ins ───────────────────────────────────────────────────────────
VOLS="$TMP/volumes"; mkdir -p "$VOLS/grmcapps_minutesdata/rec" "$VOLS/grmcapps_narthextvdata" "$VOLS/grmcapps_pgdata"
printf 'audio' >"$VOLS/grmcapps_minutesdata/rec/a.webm"
printf 'video' >"$VOLS/grmcapps_narthextvdata/clip.mp4"
printf 'never tarred' >"$VOLS/grmcapps_pgdata/PG_VERSION"
BIN="$TMP/bin"; mkdir -p "$BIN"
cat >"$BIN/docker" <<'FAKE'
#!/usr/bin/env bash
# A stand-in for docker: only the calls scripts/backup.sh makes.
echo "docker $*" >>"$FAKE_DOCKER_CALLS"
case "$1 ${2:-}" in
  "info "*) [ -z "${FAKE_DOCKER_DOWN:-}" ]; exit $? ;;
  "compose exec")
    [ "$*" = "compose exec -T postgres pg_dumpall -U pgadmin --clean --if-exists" ] || { echo "unexpected: $*" >&2; exit 64; }
    printf -- '--\n-- PostgreSQL database cluster dump\n--\nCREATE ROLE hub_user;\n'
    [ -n "${FAKE_DUMP_FAILS:-}" ] && exit 1
    [ -n "${FAKE_DUMP_CUT:-}" ] && exit 0
    printf -- '--\n-- PostgreSQL database cluster dump complete\n--\n\n'
    exit 0 ;;
  "volume inspect") [ -d "$FAKE_VOLUMES/$3" ]; exit $? ;;
  "run --rm")
    # docker run --rm -v <vol>:/v:ro <image> tar --numeric-owner -cz -C /v .
    [ "$3" = "-v" ] && [ "$6 $7 $8 $9 ${10} ${11}" = "tar --numeric-owner -cz -C /v ." ] || { echo "unexpected: $*" >&2; exit 64; }
    case "$4" in *:/v:ro) ;; *) echo "volume not mounted read-only: $4" >&2; exit 64 ;; esac
    [ -n "${FAKE_TAR_FAILS:-}" ] && exit 1
    tar -cz -C "$FAKE_VOLUMES/${4%%:*}" . ;;
  *) echo "unexpected: $*" >&2; exit 64 ;;
esac
FAKE
chmod +x "$BIN/docker"
export FAKE_VOLUMES="$VOLS" FAKE_DOCKER_CALLS="$TMP/docker-calls.log"
: >"$FAKE_DOCKER_CALLS"

ROOT="$TMP/backups"
# Every run: the stand-ins first on PATH, its own lock dir, log and backup folder.
run_backup() { # [VAR=value...]
  env PATH="$BIN:$PATH" TMPDIR="$TMP" HOME="$TMP/home" GRMC_BACKUP_DIR="$ROOT" GRMC_BACKUP_LOG="$TMP/backup.log" \
    GRMC_BACKUP_VOLUMES="minutesdata narthextvdata" "$@" bash "$REPO/scripts/backup.sh"
}
backups() { ( . "$REPO/scripts/lib/migrate-lib.sh"; . "$REPO/scripts/lib/backup-lib.sh"; list_backups "$ROOT" ) | names; }
perms() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

echo "a normal run"
assert_ok "backup.sh succeeds" run_backup
B="$ROOT/$(backups)"
assert_ok "one dated backup directory" test -d "$B"
assert_eq "it holds exactly these files" "MANIFEST SHA256SUMS config.tgz minutesdata.tgz narthextvdata.tgz postgres.sql.gz" "$(ls -A "$B" | sort | names)"
assert_eq "nothing unfinished is left" "" "$(ls -A "$ROOT" | grep '^\.partial' | names)"
assert_eq "the dump is the whole pg_dumpall output" "-- PostgreSQL database cluster dump complete" "$(gzip -dc "$B/postgres.sql.gz" | grep 'complete')"
assert_eq "pg_dumpall ran as the .env superuser, inside the container" "1" "$(grep -c '^docker compose exec -T postgres pg_dumpall -U pgadmin --clean --if-exists$' "$FAKE_DOCKER_CALLS")"
assert_eq "a volume's files are in its tarball" "audio" "$(tar -xzOf "$B/minutesdata.tgz" ./rec/a.webm)"
assert_eq "the other volume too" "video" "$(tar -xzOf "$B/narthextvdata.tgz" ./clip.mp4)"
assert_eq "pgdata is never tarred live" "0" "$(grep -c 'grmcapps_pgdata' "$FAKE_DOCKER_CALLS")"
assert_eq "config.tgz carries what a restore needs" ".env cloudflared/config.yml secrets/ghcr-auth.json" "$(tar -tzf "$B/config.tgz" | sort | names)"
assert_ok "--verify passes on it" env PATH="$BIN:$PATH" bash "$REPO/scripts/backup.sh" --verify "$B"
assert_eq "the manifest says what is inside" "minutesdata narthextvdata" "$(sed -n 's/^volumes=//p' "$B/MANIFEST")"
assert_eq "the backup folder is owner-only" "700" "$(perms "$ROOT")"
assert_eq "so is the backup" "700" "$(perms "$B")"
assert_eq "and the files in it" "600" "$(perms "$B/config.tgz")"
assert_eq "the log says it exists only here" "1" "$(grep -c 'exists only on this machine' "$TMP/backup.log")"
assert_eq "no secret is written to the log" "0" "$(grep -c 'dbSECRET' "$TMP/backup.log")"
assert_ok "the lock is released" test ! -e "$TMP/grmc-backup.lock"

echo "--verify catches damage"
cp -R "$B" "$TMP/damaged"
printf 'x' >>"$TMP/damaged/minutesdata.tgz"
assert_fails "a changed file fails --verify" env PATH="$BIN:$PATH" bash "$REPO/scripts/backup.sh" --verify "$TMP/damaged"

echo "failures leave no backup behind"
before="$(backups)"
assert_fails "Docker not running" run_backup FAKE_DOCKER_DOWN=1
assert_fails "pg_dumpall failing" run_backup FAKE_DUMP_FAILS=1
assert_fails "pg_dumpall cut short but exiting 0" run_backup FAKE_DUMP_CUT=1
assert_fails "a volume that cannot be read" run_backup FAKE_TAR_FAILS=1
assert_eq "no new backup appeared" "$before" "$(backups)"
assert_eq "no partial directory is left" "" "$(ls -A "$ROOT" | grep '^\.partial' | names)"
assert_ok "the lock is released after a failure" test ! -e "$TMP/grmc-backup.lock"
assert_fails "an unknown argument is refused" env PATH="$BIN:$PATH" bash "$REPO/scripts/backup.sh" --restore

echo "a volume named in the settings but missing"
sleep 1   # backup names are to the second
assert_fails "the run reports failure" run_backup GRMC_BACKUP_VOLUMES="minutesdata nosuchdata"
newest="$ROOT/$(backups | tr ' ' '\n' | tail -1)"
assert_ok "but what could be saved was" test -f "$newest/minutesdata.tgz"
assert_eq "and the manifest lists only that" "minutesdata" "$(sed -n 's/^volumes=//p' "$newest/MANIFEST")"

echo "a second backup at the same moment, and a stale lock"
mkdir "$TMP/grmc-backup.lock"
count="$(backups | wc -w | tr -d ' ')"
assert_ok "a run that finds the lock exits quietly" run_backup
assert_eq "without writing a backup" "$count" "$(backups | wc -w | tr -d ' ')"
touch -t 202601010000 "$TMP/grmc-backup.lock"
sleep 1
assert_ok "a lock left by a killed run is taken over" run_backup
assert_eq "and a backup is written" "$((count + 1))" "$(backups | wc -w | tr -d ' ')"
assert_ok "the stale lock is gone afterwards" test ! -e "$TMP/grmc-backup.lock"

echo "retention and the off-machine copy"
sleep 1
# shellcheck disable=SC2016  # the command's variables are filled in by backup.sh
assert_ok "a run with both configured" run_backup GRMC_BACKUP_KEEP=2 \
  GRMC_BACKUP_OFFSITE_CMD='mkdir -p "$GRMC_BACKUP_ROOT/../offsite" && cp -R "$GRMC_BACKUP_PATH" "$GRMC_BACKUP_ROOT/../offsite/$GRMC_BACKUP_NAME"'
assert_eq "only the newest two are kept" "2" "$(backups | wc -w | tr -d ' ')"
newest="$(backups | tr ' ' '\n' | tail -1)"
assert_ok "the new backup was copied off" test -f "$TMP/offsite/$newest/postgres.sql.gz"
assert_ok "and the copy verifies" env PATH="$BIN:$PATH" bash "$REPO/scripts/backup.sh" --verify "$TMP/offsite/$newest"
sleep 1
assert_fails "a failing off-machine copy fails the run" run_backup GRMC_BACKUP_OFFSITE_CMD="exit 9"
assert_ok "but the local backup is kept" test -d "$ROOT/$(backups | tr ' ' '\n' | tail -1)"
assert_eq "and the log says so" "1" "$(grep -c 'the off-machine copy failed' "$TMP/backup.log")"

echo "settings from secrets/backup.env, and leaving the config out"
sleep 1
printf 'GRMC_BACKUP_KEEP=1\nGRMC_BACKUP_CONFIG=0\nGRMC_BACKUP_VOLUMES=narthextvdata\n' >"$REPO/secrets/backup.env"
assert_ok "a run configured by the file" env PATH="$BIN:$PATH" TMPDIR="$TMP" HOME="$TMP/home" GRMC_BACKUP_DIR="$ROOT" GRMC_BACKUP_LOG="$TMP/backup.log" bash "$REPO/scripts/backup.sh"
assert_eq "keep=1 from the file" "1" "$(backups | wc -w | tr -d ' ')"
assert_eq "only the volume the file names, and no config.tgz" "MANIFEST SHA256SUMS narthextvdata.tgz postgres.sql.gz" "$(ls -A "$ROOT/$(backups)" | sort | names)"
rm "$REPO/secrets/backup.env"

echo "install-backup.sh"
cat >"$BIN/launchctl" <<'FAKE'
#!/usr/bin/env bash
echo "launchctl $*" >>"$FAKE_LAUNCHCTL_CALLS"
FAKE
printf '#!/usr/bin/env bash\necho Darwin\n' >"$BIN/uname"
chmod +x "$BIN/launchctl" "$BIN/uname"
export FAKE_LAUNCHCTL_CALLS="$TMP/launchctl-calls.log"; : >"$FAKE_LAUNCHCTL_CALLS"
install() { env PATH="$BIN:$PATH" HOME="$TMP/home" "$@" bash "$REPO/scripts/install-backup.sh"; }
PLIST="$TMP/home/Library/LaunchAgents/com.grmc.backup.plist"
docker_calls="$(wc -l <"$FAKE_DOCKER_CALLS" | tr -d ' ')"
assert_ok "installs" install
plist() { python3 -c "
import plistlib, sys
p = plistlib.load(open(sys.argv[1], 'rb'))
print(eval(sys.argv[2]))" "$PLIST" "$1"; }
assert_eq "the plist is valid and named" "com.grmc.backup" "$(plist "p['Label']")"
assert_eq "it runs backup.sh from this repo with bash" "/bin/bash $REPO/scripts/backup.sh" "$(plist "' '.join(p['ProgramArguments'])")"
assert_eq "nightly at 02:30 by default" "2 30" "$(plist "str(p['StartCalendarInterval']['Hour']) + ' ' + str(p['StartCalendarInterval']['Minute'])")"
assert_eq "it does not start a backup at install or login" "False" "$(plist "p.get('RunAtLoad', False)")"
assert_eq "it is loaded" "1" "$(grep -c "^launchctl load -w $PLIST$" "$FAKE_LAUNCHCTL_CALLS")"
assert_eq "installing does not start a backup" "$docker_calls" "$(wc -l <"$FAKE_DOCKER_CALLS" | tr -d ' ')"
assert_ok "a custom time" install GRMC_BACKUP_HOUR=08 GRMC_BACKUP_MINUTE=05
assert_eq "08:05 is read as decimal" "8 5" "$(plist "str(p['StartCalendarInterval']['Hour']) + ' ' + str(p['StartCalendarInterval']['Minute'])")"
assert_fails "an hour past 23 is refused" install GRMC_BACKUP_HOUR=24
assert_fails "a minute that is not a number is refused" install GRMC_BACKUP_MINUTE=half
assert_ok "uninstalls" env PATH="$BIN:$PATH" HOME="$TMP/home" bash "$REPO/scripts/install-backup.sh" --uninstall
assert_ok "the plist is gone" test ! -e "$PLIST"
assert_ok "and the backups are still there" test -d "$ROOT/$(backups)"
printf '#!/usr/bin/env bash\necho Linux\n' >"$BIN/uname"
assert_fails "refuses to install anywhere but macOS" install

echo
echo "passed=$PASS failed=$FAIL"
[ "$FAIL" -eq 0 ]
