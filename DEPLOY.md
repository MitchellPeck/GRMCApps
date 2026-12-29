# Deploying updates to the remote Mac

Images are built on **your Mac**, pushed to **GHCR** (GitHub Container Registry,
namespace `ghcr.io/mitchellpeck`), and the **other Mac** auto-pulls them via
Watchtower. App code updates are fully automatic; infra/config changes need a
`git pull` on the remote.

---

## Each time you want to ship an update (your Mac)

From the project folder:

```bash
docker compose build      # bake your latest code into images
docker compose push       # upload them to ghcr.io/mitchellpeck/grmc-*
```

That's it. Within ~2 minutes Watchtower on the other Mac pulls the new images
and restarts those apps. You do nothing on the other machine.

> Both Macs are Apple Silicon (arm64), so a plain `build` produces images that
> run on the remote as-is — no cross-architecture flags needed.

---

## One-time setup

### On your Mac (build/push side)
1. Log in to GHCR (only needed once; paste your PAT at the password prompt):
   ```bash
   docker login ghcr.io -u MitchellPeck
   ```
2. Make sure the four GHCR packages are allowed to exist — the first
   `docker compose push` creates them automatically as **private** packages.

### On the other Mac (the always-on host)

> Replacing an existing always-on Mac? Skip this and use *Moving the stack to
> a new Mac* below — it carries the data, secrets and tunnel over.

1. Have this repo cloned and a filled-in `.env` (same as your Mac's).
2. Create Watchtower's GHCR credentials file (Docker Desktop keeps your
   `docker login` token in the macOS keychain, which the Watchtower container
   can't read — so it needs its own copy):
   ```bash
   mkdir -p secrets
   AUTH=$(printf 'MitchellPeck:YOUR_PAT_HERE' | base64)
   printf '{\n  "auths": { "ghcr.io": { "auth": "%s" } }\n}\n' "$AUTH" > secrets/ghcr-auth.json
   ```
   (`secrets/` is gitignored, so this never leaves the machine.)
3. Start the stack **with both compose files** so Watchtower runs too:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.remote.yml up -d
   ```

### Cloudflare Tunnel (remote access from anywhere)

The tunnel lets every `*.grmc.app` host be reached from anywhere with no inbound
ports and no VPN. It runs only on the always-on Mac (it's defined in
`docker-compose.remote.yml`). One-time setup, on that Mac:

1. Authenticate cloudflared (opens a browser; pick the `grmc.app` zone):
   ```bash
   cloudflared tunnel login
   ```
2. Create the tunnel — note the UUID it prints, and the `<UUID>.json` it writes
   (usually under `~/.cloudflared/`):
   ```bash
   cloudflared tunnel create grmc
   ```
3. Put the credentials where the container expects them (gitignored):
   ```bash
   mkdir -p secrets
   cp ~/.cloudflared/<UUID>.json secrets/cloudflared-creds.json
   ```
4. Set the UUID in `cloudflared/config.yml` (replace `<TUNNEL_UUID>`).
5. Point the app hosts at the tunnel — this creates **proxied** CNAMEs and is
   what makes them reachable from the internet:
   ```bash
   cloudflared tunnel route dns grmc hub.grmc.app
   cloudflared tunnel route dns grmc whoami.grmc.app
   cloudflared tunnel route dns grmc social.grmc.app
   cloudflared tunnel route dns grmc approvals.grmc.app
   cloudflared tunnel route dns grmc minutes.grmc.app
   cloudflared tunnel route dns grmc expenses.grmc.app
   cloudflared tunnel route dns grmc tv.grmc.app
   cloudflared tunnel route dns grmc previews.grmc.app
   cloudflared tunnel route dns grmc pco.grmc.app
   ```
6. In the Cloudflare dashboard, **delete the old `A  *.grmc.app → <LAN IP>`
   record** (the new per-host CNAMEs take over; the wildcard A is the LAN-only
   path being retired).
7. Start/refresh the stack so cloudflared comes up:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.remote.yml up -d
   ```

Verify (from a device **off** the LAN/VPN, e.g. a phone on cellular): load
`https://hub.grmc.app`, sign in with Google, then open `https://whoami.grmc.app`.
Check the tunnel with `docker compose logs -f cloudflared` (should show it
registered and serving connections).

> The DNS-01 wildcard cert keeps working exactly as before — it's now also the
> origin cert cloudflared validates. Google OIDC is unchanged (same hostnames).

---

## When you change infra, not app code

**Watchtower only updates app _images_ — it cannot apply compose changes.** New
services, a changed image or port, new env vars, new `db/init/` scripts,
`traefik/dynamic/` edits: none of these reach the host until someone re-applies
the compose files there. (This is exactly why adding the `whisper` service broke
transcription: Watchtower updated the `meeting-minutes` app to point at
`whisper:9000`, but the `whisper` container itself was never created — only a
`compose up` does that.)

So after any infra change, the host must run:

```bash
# on the always-on Mac
git pull
docker compose -f docker-compose.yml -f docker-compose.remote.yml up -d
```

### Automate it (so you don't have to be onsite)

`scripts/auto-deploy.sh` does exactly the above, but only when the deploy branch
actually moved. Install it once on the host as a launchd agent so compose
changes apply themselves within a few minutes — no need to be in front of the
machine:

```bash
# on the always-on Mac, once
./scripts/install-autodeploy.sh            # runs every 5 min; RunAtLoad too
# GRMC_DEPLOY_INTERVAL=120 ./scripts/install-autodeploy.sh   # custom cadence
./scripts/install-autodeploy.sh --uninstall
```

It fast-forwards `main`, `docker compose pull`s, and `up -d`s (removing
orphans). It's a LaunchAgent (not a system daemon) on purpose: Docker Desktop
runs in your user session, so the Mac must be set to **auto-login** for the
agent — and Docker — to be running after a reboot. Logs land in
`auto-deploy.log` (and `auto-deploy.launchd.log`) at the repo root.

> Watchtower and auto-deploy are complementary: Watchtower ships app-image
> updates fast (every 2 min); auto-deploy applies structural compose changes.
> All long-running services also carry `restart: unless-stopped`, so a crash or
> a Docker/host restart brings them back on its own.

---

## Signed identity headers

The hub tells each app who is asking through `X-Auth-*` headers. With a shared
secret set, the hub also signs them (`X-Auth-Signature`, `X-Auth-Timestamp`),
and an app can refuse anything that did not come through the hub's sign-in, so
another container on the Docker network cannot simply claim to be someone.

There are two settings in the host's `.env`, and they go in **in two steps**:

- `AUTH_HEADER_SECRET` — the shared secret. With it set, the hub signs. Nothing
  is refused yet.
- `AUTH_HEADER_ENFORCE=1` — the apps refuse unsigned or wrongly signed requests
  (401). Only turn this on once step 1 is confirmed working.

With neither set, everything behaves exactly as it did before.

**Step 1 — sign (safe, nothing is refused).**

1. Merge to `main`. Auto-deploy applies the compose and Traefik changes.
2. Build and push the hub, all six apps (approvals, expenses, meeting-minutes,
   narthex-tv, pco-bridge, social-posts) and whoami, the usual way. Wait for
   Watchtower to pick them up.
3. On the always-on Mac, add the secret to `.env` and re-apply (`.env` is not
   in git, so auto-deploy will not do this for you):

   ```bash
   openssl rand -hex 32          # paste the result into .env as AUTH_HEADER_SECRET=...
   docker compose -f docker-compose.yml -f docker-compose.remote.yml up -d
   ```

4. Check: open `https://whoami.<BASE_DOMAIN>` signed in. It should show
   `"signed": true`. If it shows `false`, stop here: the hub image is old, the
   secret did not reach the hub, or Traefik has not reloaded
   `traefik/dynamic/middlewares.yml`.

**Step 2 — enforce.**

1. Add `AUTH_HEADER_ENFORCE=1` to `.env` and run the same `up -d`.
2. Check each app opens and saves; that the narthex TV still plays (the player
   page and `/api/player/*` carry their own token and are left open, as is the
   playout port on `127.0.0.1:3010`); and that the Social Posts links that carry
   a token still answer (the Claude connector `/mcp/…` and the calendar feed
   `/ical/…`; both answer 410 once Social Posts is read-only, see "Social has
   moved to the platform").

**Going back:** remove the `AUTH_HEADER_ENFORCE` line and run `up -d` again.

Things to know:

- Enforce **without** a secret refuses every signed-in request (401). Set the
  secret first.
- Changing the secret: change it in `.env`, `up -d`. The hub and the apps
  restart together, so there is at most a few seconds of 401s.
- A signature is good for five minutes, so the host's clock matters only if the
  containers disagree with each other, which on one machine they do not.
- An app that is still on an old image ignores both settings.

---

## Approvals has moved to the platform

Sign-off now lives in the GRMC Online admin (its runbook: `docs/platform-setup.md`
section 25 in that repo). Three settings in `.env` on the always-on Mac move
this stack over. With none of them set, everything here behaves as before.

Do these after the platform's own steps (database, api and admin deployed, the
hub's requests copied across), and after the images built from this change have
reached the host.

1. In the admin's Team -> Service access, issue two credentials of kind Hub with
   "Read approved graphics (Narthex TV, Social Posts)": one for Narthex TV, one
   for Social Posts. Each is shown once.
2. In `.env` on the always-on Mac (and nowhere else):

   ```bash
   PLATFORM_APPROVALS_URL=https://api.grmc.app/service/approvals/approved
   NARTHEXTV_PLATFORM_APPROVALS_TOKEN=<Narthex TV's credential>
   SOCIALPOSTS_PLATFORM_APPROVALS_TOKEN=<Social Posts' credential>
   APPROVALS_READ_ONLY=1
   ```

   Inside each container the token is `PLATFORM_APPROVALS_TOKEN`; the compose
   file hands each app its own.
3. Apply it (new env vars need a `compose up`, Watchtower can't do this):

   ```bash
   git pull
   docker compose -f docker-compose.yml -f docker-compose.remote.yml up -d
   ```

4. Check: in Narthex TV, "Add from Approvals..." lists the approved
   graphics and one imports; in Social Posts, a post's "Add from Approvals"
   lists them and an attached one shows its thumbnail; the old Approvals app
   shows its "moved" banner, still lists old requests, and offers no forms.

What to expect:

- A copied request keeps its number, so graphics already attached in Social
  Posts still show. New ones on the platform start at 100000.
- The platform's list is every approved graphic, whoever is asking: the
  credential is the app's, not the person's (the old app's list was the same for
  every signed-in person).
- If the platform can't be read (it is down, or a credential was revoked), the
  apps say they couldn't reach Approvals, as they do today when the old app is
  down. They never show an empty list instead, and never fall back to the old
  app by themselves.
- `PLATFORM_APPROVALS_URL` must be a plain `https://` address. Anything else is
  refused with a message naming the variable, and the token is not sent.
- The tokens are secrets: they live only in `.env` (so they are in the
  backup's `config.tgz` with the rest of it). To replace one, revoke it in Team, issue another,
  edit `.env` and run the `compose up` again.

**Going back:** remove (or comment out) `PLATFORM_APPROVALS_URL` and
`APPROVALS_READ_ONLY` in `.env` and run the same `compose up`. The apps read the
old Approvals app again and it accepts changes again. Requests made on the
platform in between are not in the old app.

---

## Social has moved to the platform

Social Posts now lives in the GRMC Online admin, in its Social section (the
day's whole order, with the copy of the old app's posts before and after, is
GRMC Online's `docs/platform-setup.md` section 35, "The cut-over"). One setting
in `.env` on the always-on Mac freezes the old app. With it unset, the app
behaves exactly as before.

With `SOCIALPOSTS_READ_ONLY=1`:

- every request that isn't a read (GET, HEAD, OPTIONS) answers 403 with one
  sentence saying Social has moved; so do the YouTube sign-in link and its
  callback, which store a token on a GET;
- none of the app's clocks starts (repeating posts, the publish check with its
  Metricool sync, the Breeze sync, the Monday/Thursday digest), and the
  one-time catch-ups at start-up don't run either: the app neither sends,
  syncs nor emails;
- the calendar feeds (`/ical/…`) and the Claude connector (`/mcp/…`), and the
  reads that hand out their links, answer 410;
- the page shows a banner saying Social is now in the GRMC Online admin, and
  offers no New post button. Everything it holds can still be looked at.

To freeze it, after the image built from this change has reached the host:

1. In `.env` on the always-on Mac (and nowhere else):

   ```bash
   SOCIALPOSTS_READ_ONLY=1
   ```

   The compose file hands it to the `social-posts` service as
   `SOCIALPOSTS_READ_ONLY`.
2. Apply it (a new env var needs a `compose up`, Watchtower can't do this):

   ```bash
   git pull
   docker compose -f docker-compose.yml -f docker-compose.remote.yml up -d social-posts
   ```

3. Check: `docker compose logs social-posts` says "read-only
   (SOCIALPOSTS_READ_ONLY=1): no catch-ups and no clocks"; the page shows the
   "moved" banner; saving anything says Social has moved; a calendar link
   answers 410.

**Going back:** remove (or comment out) `SOCIALPOSTS_READ_ONLY` in `.env` and
run the same `compose up`. The clocks start again, and its next Metricool sync
reads the planner, which is the truth for everything sent from either side. The
platform's own going-back steps (`SOCIAL_SENDS` off first) are in its runbook:
two systems never send at once.

The Grace Notes remnant (the contributor pages under `/gn/`, their 15-minute
clock and the Grace Notes tab) is gone from this app; its `gn_*` tables are
left in the `socialposts` database and go with it.

---

## Backups

`scripts/backup.sh` takes a full backup of the running stack on the always-on
Mac: every database (`pg_dumpall` inside the postgres container), a tarball of
each data volume (`minutesdata`, `narthextvdata`, `socialpostsdata`,
`letsencrypt`), and `config.tgz` (`.env`, `secrets/`, the tunnel config). Each
run is one dated folder with a `SHA256SUMS`; the stack keeps running.

> A backup holds every secret and all the data. Keep the folder private, and
> only send it off the machine to somewhere encrypted.

```bash
# on the always-on Mac
./scripts/backup.sh                      # take one now
./scripts/backup.sh --verify ~/GRMCApps-backups/20261204-023000   # re-check one
./scripts/install-backup.sh              # every night at 02:30 (launchd)
# GRMC_BACKUP_HOUR=4 GRMC_BACKUP_MINUTE=15 ./scripts/install-backup.sh
./scripts/install-backup.sh --uninstall
```

Like auto-deploy it is a LaunchAgent, so the Mac must be logged in and Docker
running. Logs land in `backup.log` at the repo root.

Settings go in `secrets/backup.env` (gitignored; `KEY=value` lines, read as
text) or in the environment:

| Setting | Default | What it does |
| --- | --- | --- |
| `GRMC_BACKUP_DIR` | `~/GRMCApps-backups` | where backups go |
| `GRMC_BACKUP_KEEP` | `14` | how many to keep (the newest is always kept) |
| `GRMC_BACKUP_KEEP_DAYS` | `0` | also remove backups older than this many days (0 = off) |
| `GRMC_BACKUP_VOLUMES` | the four above | which volumes to save |
| `GRMC_BACKUP_CONFIG` | `1` | `0` leaves `.env` and `secrets/` out |
| `GRMC_BACKUP_OFFSITE_CMD` | none | a command run after each good backup |

**A backup on the same disk is not a backup.** Set `GRMC_BACKUP_OFFSITE_CMD` to
copy each one off the machine. The command gets `GRMC_BACKUP_PATH` (the new
folder), `GRMC_BACKUP_NAME` and `GRMC_BACKUP_ROOT`. For example, with an rclone
*crypt* remote set up on the host (`rclone config`; its credentials stay in
rclone's own config, never in this repo), this line in `secrets/backup.env`:

```
GRMC_BACKUP_OFFSITE_CMD=rclone copy "$GRMC_BACKUP_PATH" "offsite-crypt:grmcapps/$GRMC_BACKUP_NAME"
```

If the off-machine copy fails, the local backup is kept and the run ends with
an error in `backup.log`. Nothing alerts you, so look at the log now and then,
and do a test restore of the database once in a while.

### Restoring from a backup

This puts the host back to how it was when the backup was taken. Everything
written since is lost. On a new Mac, do "Prepare the new Mac" below first.

```bash
cd ~/GRMCApps
B=~/GRMCApps-backups/20261204-023000        # the backup to restore

# 1. Check it is whole.
./scripts/backup.sh --verify "$B"

# 2. Stop the stack.
docker compose -f docker-compose.yml -f docker-compose.remote.yml down

# 3. Config (only if .env / secrets are missing or wrong on this machine).
tar -xzf "$B/config.tgz" -C .

# 4. Databases. Start postgres alone, then load the dump.
docker compose up -d postgres
docker compose exec -T postgres sh -c 'until pg_isready -U "$POSTGRES_USER"; do sleep 1; done'
gunzip -c "$B/postgres.sql.gz" | docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres'

# 5. Data volumes (replaces what is in each).
source scripts/lib/migrate-lib.sh
P="$(compose_project_name "$PWD")"
for v in minutesdata narthextvdata socialpostsdata letsencrypt; do
  docker volume rm "${P}_${v}" 2>/dev/null || true
  volume_restore "$P" "$v" "$B/$v.tgz"
done

# 6. Start everything.
docker compose -f docker-compose.yml -f docker-compose.remote.yml up -d
```

About step 4: the dump drops and recreates each database and role, so it works
on a fresh `pgdata` volume and over an existing one. Two errors are expected
and harmless: `current user cannot be dropped` and `role "postgres" already
exists`. Anything else, stop and read it. If the postgres password in the
restored `.env` differs from the one the volume was created with, the dump sets
it to the backup's.

Then sign in at the hub and open each app. Meeting recordings, TV media and
sermon recordings should be there.

---

## Moving the stack to a new Mac

Everything that makes the always-on Mac *the* host is either gitignored
(`.env`, `secrets/`), an uncommitted local edit (`cloudflared/config.yml`
carries the real tunnel UUID), or a Docker volume (`pgdata` — every app's
database; `minutesdata` — meeting recordings; `socialpostsdata` — sermon recordings for Social Posts; `narthextvdata` — the narthex TV's
uploaded media; `letsencrypt` and `whisperdata` — regenerable, but cheap to
carry). Nothing in Cloudflare, Google or GHCR is tied
to the machine: the tunnel follows its credentials file, the DNS routes point
at the tunnel, and the OAuth client only knows the hostnames. So a move is
"snapshot those pieces, restore them on the new Mac, wipe the old one". Two
scripts do it. Expect a few minutes of downtime while the bundle moves.

### 0. Prepare the new Mac

- Install Docker Desktop, open it once, and turn on *Settings → General → Start
  Docker Desktop when you sign in*.
- Clone the repo into a folder named **`GRMCApps`** — Traefik expects the Compose
  project name `grmcapps`, which Compose derives from the folder name:
  ```bash
  git clone https://github.com/MitchellPeck/GRMCApps.git GRMCApps
  ```
- Make it a real always-on host: automatic login for this user (Docker Desktop
  and the auto-deploy agent run in the user session), no sleep, and a DHCP
  reservation / static IP as before. In Docker Desktop → *Resources*, give it
  the cores/memory the old Mac had — `WHISPER_THREADS` in `.env` assumes them.
- Nothing else: no `cloudflared` CLI, no Cloudflare or Google changes.

### 1. On the old Mac — export

```bash
./scripts/migrate-export.sh              # writes ~/grmc-migration-<stamp>.tar
# ./scripts/migrate-export.sh --out /Volumes/USB/grmc.tar   # elsewhere
```

It first checks this really is the always-on Mac (`.env`, `secrets/`, a real
tunnel UUID in `cloudflared/config.yml`), then removes the auto-deploy agent,
takes a `pg_dumpall --clean` (kept as a fallback), **stops the stack** —
downtime starts here — tars the four volumes, and bundles them with `.env`,
`secrets/` and the tunnel config. A `<bundle>.sha256` sidecar is written next to
it. Nothing is deleted: to roll back, `docker compose -f docker-compose.yml -f
docker-compose.remote.yml start` and `./scripts/install-autodeploy.sh` (the
script prints exactly that if it fails after the stop).

The bundle contains secrets and all app data. Move it — and the `.sha256` —
privately (scp, AirDrop, a USB drive; FAT32 sticks can't hold files over 4 GB).
While it is being written the old Mac needs free space for about twice the
compressed data.

### 2. On the new Mac — import

```bash
cd GRMCApps
./scripts/migrate-import.sh ~/grmc-migration-<stamp>.tar
```

It verifies the bundle against its `.sha256` (if you copied it), refuses to run
over an existing install (`--force` overrides, for a redo — it asks before
deleting this Mac's volumes), and refuses a bundle from a different CPU
architecture (the copied Postgres data directory is not portable). Then, in an
order where nothing irreversible happens before the network steps succeed: it
restores `.env` / `secrets/` / the tunnel config, logs the `docker` CLI into
GHCR with the PAT already in `secrets/ghcr-auth.json` (a fresh host can't pull
the private images otherwise — and without a successful pull Compose would
quietly *build* the apps from source instead), pulls every image, restores the
volumes, `compose up`s with both files, installs the auto-deploy agent, and
waits for `https://hub.<BASE_DOMAIN>` to answer through the tunnel. If it fails
before the volumes are restored it puts the checkout back so a plain re-run
works; after that point re-run with `--force`.

Verify from a phone **off** Wi-Fi: open the hub, sign in with Google, open
whoami and Meeting Minutes and check the data is there. That exercises the
tunnel, TLS, OIDC and the restored volumes in one go.

If Postgres refuses to start from the copied volume (it shouldn't — same
architecture, same major version, clean shutdown), fall back to the SQL dump in
the bundle: start a fresh cluster and load the dump into it. The dump was taken
with `--clean --if-exists`, so it drops and recreates every app database and
role before loading — that is what lets it replace what `db/init/` seeded on
the fresh cluster (roles, databases, the hub schema and its `apps` rows) instead
of colliding with it. The only errors you should see are about the superuser
itself: "current user cannot be dropped" and "role \"postgres\" already exists".

```bash
C="docker compose -f docker-compose.yml -f docker-compose.remote.yml"
$C down && docker volume rm grmcapps_pgdata
$C up -d --wait postgres                          # fresh init (only postgres, so nothing holds the DBs open)
tar -xOf ~/grmc-migration-<stamp>.tar '*/pg_dumpall.sql.gz' | gunzip \
  | $C exec -T postgres sh -c 'psql -U "$POSTGRES_USER"'
$C up -d
```

### 3. On the old Mac — purge

Only once step 2 is verified:

```bash
./scripts/migrate-export.sh --purge
```

It checks whether anything is serving the hub (and warns loudly if not — at
that point it would be deleting the last copy), asks for confirmation, then
removes the containers, images and volumes, `.env`, `secrets/`, the agent, any
`~/grmc-migration-*.tar` bundles, and the docker CLI's GHCR login, and resets
`cloudflared/config.yml`. After that the folder can go, and Docker Desktop too
if nothing else uses it. A bundle written elsewhere with `--out` is yours to
delete.

### What does not change

The Cloudflare tunnel and DNS, the Google OAuth client, the GHCR packages, and
the build-and-push flow from your Mac. Watchtower resumes on the new host with
the same credentials file.

---

## Handy checks

```bash
docker compose logs -f watchtower     # on the remote: watch auto-updates happen
docker compose ps                     # see what's running
```
