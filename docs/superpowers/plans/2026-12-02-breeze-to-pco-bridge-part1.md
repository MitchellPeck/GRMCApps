# Breeze → PCO Bridge, Part 1 (events + registrations) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new hub app, "Breeze → PCO", that reads Breeze and Planning Center, hands the admin .ics files of only the Breeze events PCO doesn't have yet, and lists event edits/removals and registrations to fix by hand in PCO.

**Architecture:** A Fastify + Postgres app like `apps/approvals`. A *run* (daily + "Check now") reads Breeze and PCO into cache tables — only if every read completes — and auto-links exact matches. The page's lists are computed on request from the cache and link tables (pure functions), so every button's effect shows immediately. Nothing is ever written to Breeze or PCO.

**Tech Stack:** TypeScript (commonjs, strict), Fastify 5, `pg`, `node:test`, plain HTML/JS page with `shared/ui`.

**Spec:** `docs/superpowers/specs/2026-12-02-breeze-to-pco-bridge-design.md` (Part 1). Part 2 (people sync) gets its own plan after this one ships.

## Global Constraints

- App lives in `apps/pco-bridge`; hub slug `pco-bridge`, name `Breeze → PCO`, subdomain `pco`, icon `🔄`.
- Env: `PCOBRIDGE_DB_USER`, `PCOBRIDGE_DB_PASSWORD`, `PCOBRIDGE_DB_NAME` (db name `pcobridge`).
- Schema is `CREATE TABLE IF NOT EXISTS` DDL in `src/schema.ts`, run on boot (repo convention).
- Read-only toward Breeze and PCO: only `GET` requests in `breeze.ts` and `pco.ts`.
- Secrets (Breeze key, PCO secret) are stored in `settings`, never returned by any route, never in a log or error message (errors name the HTTP status only — copy `breeze.ts`'s rule).
- Defaults: horizon 12 months; timezone `America/New_York`; "sent but not found" after 7 days; daily run every 24 h.
- An incomplete read (any HTTP error, unexpected shape, Breeze's 500-row cap hit, an unreadable date, a PCO page chain that doesn't end) fails the whole run: caches are left as they were and downloads are refused until a run succeeds.
- .ics UID: `breeze-<instanceId>@pco-bridge.grmc.app`. Times written as UTC (`...Z`); all-day events as `VALUE=DATE`.
- Repeating Breeze events are exported per occurrence (no RRULE).
- Tests: `TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/pcobridge` (create the `pcobridge` DB in the same local test Postgres the other apps use), plus dummy `PCOBRIDGE_DB_USER/PASSWORD/NAME`. Run with `npm test` in `apps/pco-bridge`.

## Review Focus

- **A Breeze event whose name or time was edited after it was sent but before it was linked** — expect it to link on the *sent* UID / sent snapshot match, not to reappear as new (duplicate). Test in Task 6 (`matchEvents links a sent event by UID even after a Breeze rename`).
- **Two Breeze events with the same name and start (e.g. two rooms)** — expect neither to auto-link to a single PCO event; both go to Needs a look. Test in Task 6.
- **Daylight-saving boundaries** (an event at 1:30 am on Nov 1 2026, and one on Mar 8 2026) — local↔UTC conversion must round-trip. Test in Task 4.
- **Clicking Download twice quickly** — the second must not include the same events. Test in Task 9 (`second download right after the first has nothing new`).
- **An event that moves from a mapped calendar to an ignored one** — expect it to show as "removed from Breeze" only if it was linked/sent, never to error. Test in Task 8.

---

### Task 1: Scaffold the app, schema, settings, and infra wiring

**Files:**
- Create: `apps/pco-bridge/{package.json,tsconfig.json,Dockerfile}` (copy `apps/approvals`'s, rename; no `@fastify/multipart`)
- Create: `apps/pco-bridge/src/{config.ts,db.ts,schema.ts,settings.ts,index.ts,identity.ts}`
- Create: `apps/pco-bridge/src/settings.test.ts`
- Modify: `db/init/01-databases.sh` (add `create_app_db "$PCOBRIDGE_DB_NAME" "$PCOBRIDGE_DB_USER" "$PCOBRIDGE_DB_PASSWORD"`), `db/init/03-app-registry.sql` (row `('pco-bridge','Breeze → PCO','pco','🔄')`), `docker-compose.yml` (service `pco-bridge` modelled on `approvals`, image `ghcr.io/mitchellpeck/grmc-pco-bridge:latest`, router `pco-bridge`, Host `pco.${BASE_DOMAIN}`, and pass the three env vars to `db-init` and the `postgres` service where the other apps' are passed), `.env.example`, `scripts/sync-ui.sh` (add `apps/pco-bridge`), `DEPLOY.md` (add `cloudflared tunnel route dns grmc pco.grmc.app`).

**Interfaces:**
- Produces: `pool`, `ensureSchema()`; `SCHEMA_SQL`; `getSetting(db, key): Promise<string>`, `setSetting(db, key, value): Promise<void>`; `loadConfig(db): Promise<BridgeConfig>` where
  ```ts
  export interface BridgeConfig {
    breeze: { subdomain: string; apiKey: string } | null;   // null unless both set; subdomain via cleanSubdomain
    pco: { appId: string; secret: string } | null;
    timezone: string;        // setting "timezone", default "America/New_York"
    horizonMonths: number;   // setting "horizon_months", default 12, clamp 1..24
  }
  ```
  `getSettingsView(db)` → `{ hasBreeze, breezeSubdomain, hasPco, pcoAppIdHint /* first 6 chars + "…" */, timezone, horizonMonths }`.
- Setting keys: `breeze_subdomain`, `breeze_api_key`, `pco_app_id`, `pco_secret`, `timezone`, `horizon_months`.

Tables in `SCHEMA_SQL` (all later tasks use these names):

```sql
settings(key text PK, value text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())
calendar_map(breeze_calendar_id text PK, breeze_name text NOT NULL, target_label text NOT NULL DEFAULT '', ignored boolean NOT NULL DEFAULT true)
runs(id bigserial PK, started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, ok boolean, error text NOT NULL DEFAULT '')
breeze_events(instance_id text PK, series_id text NOT NULL, calendar_id text NOT NULL, name text NOT NULL,
  start_local text NOT NULL, end_local text, all_day boolean NOT NULL, location text NOT NULL DEFAULT '', description text NOT NULL DEFAULT '')
breeze_regs(instance_id text PK, name text NOT NULL, description text NOT NULL DEFAULT '', opens_at text, closes_at text, capacity integer)
pco_instances(id text PK, event_id text NOT NULL, name text NOT NULL, start_local text NOT NULL, all_day boolean NOT NULL, uid text)
pco_signups(id text PK, name text NOT NULL, description text NOT NULL DEFAULT '', opens_at text, closes_at text, capacity integer)
downloads(id bigserial PK, calendar_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), released_at timestamptz)
event_links(breeze_instance_id text PK, state text NOT NULL CHECK (state IN ('sent','linked')),
  download_id bigint REFERENCES downloads(id), sent_at timestamptz, pco_instance_id text, pco_event_id text,
  snapshot jsonb NOT NULL, linked_at timestamptz)
not_same(breeze_instance_id text, pco_instance_id text, PRIMARY KEY (breeze_instance_id, pco_instance_id))
reg_links(breeze_instance_id text PK, pco_signup_id text NOT NULL, snapshot jsonb NOT NULL)
```

`start_local`/`end_local` are wall-clock `YYYY-MM-DD HH:MM` in the configured timezone (all-day: `YYYY-MM-DD 00:00`).

- [ ] **Step 1: Write failing tests** in `settings.test.ts`: `schema runs twice without error`; `loadConfig defaults` (empty settings → `breeze: null, pco: null, timezone: "America/New_York", horizonMonths: 12`); `loadConfig rejects a bad subdomain` (`"evil.com/x"` → `breeze: null`); `settings view never contains the secret` (set `pco_secret`=`"s3cret-value"`, `breeze_api_key`=`"k3y"`; `JSON.stringify(view)` contains neither).
- [ ] **Step 2: Run `npm test`** — expect failures (modules missing).
- [ ] **Step 3: Implement** the files above. `index.ts` registers static + `/healthz`, calls `ensureSchema()`, listens on 3000 (routes come in Task 10).
- [ ] **Step 4: Run `npm test`** — expect PASS. Also `npm run build` clean.
- [ ] **Step 5: Commit** `feat(pco-bridge): scaffold app, schema and settings`.

---

### Task 2: Live probe and recorded fixtures (needs the user's keys)

The spec leaves four facts to be confirmed against the live systems. This task finds them and records fixtures; later tasks are written against those fixtures.

**Files:**
- Create: `apps/pco-bridge/src/probe.ts` (a CLI, not served), `apps/pco-bridge/src/fixtures/*.json`
- Modify: the spec — add a "Probe findings (Part 1)" section.

**Interfaces:**
- Produces: fixtures `breeze-calendars.json`, `breeze-events.json`, `breeze-event-detail.json`, `breeze-registration.json` (whatever endpoint holds it), `pco-event-instances.json` (with `include=event`), `pco-signups.json`.

- [ ] **Step 1:** Write `probe.ts`: reads `BREEZE_SUBDOMAIN`, `BREEZE_API_KEY`, `PCO_APP_ID`, `PCO_SECRET` from env; GETs Breeze `/api/events/calendars/list`, `/api/events?start=&end=&category_id=` (one calendar, 60 days), `/api/events/list_event?instance_id=<one>&details=1` (and any registration/form endpoint the Breeze API docs list for events), PCO `/calendar/v2/event_instances?include=event&per_page=5&where[starts_at][gte]=<today>`, `/registrations/v2/signups?per_page=5`; writes each JSON reply to `src/fixtures/`. **Never fetch registration entries (who registered)** — definitions only. Before writing, replace any email/phone/street values with `"redacted"`.
- [ ] **Step 2: Ask the user** to run it with their keys (`! cd apps/pco-bridge && npm run build && BREEZE_SUBDOMAIN=… BREEZE_API_KEY=… PCO_APP_ID=… PCO_SECRET=… node dist/probe.js`) and to tell you **what PCO's Events → Import iCal screen asks for** (calendar? owner? tags?).
- [ ] **Step 3:** Record in the spec's "Probe findings": Breeze event fields for end time, all-day, location, description; how an event's registration is exposed (endpoint + fields for name, description, open/close, capacity); PCO instance fields for name, starts_at, all_day, and whether an iCal UID is visible; signup fields; what the import screen asks for.
- [ ] **Step 4: Gate.** If Breeze's API does **not** tie a registration to its event, stop and bring it to the user (spec: "stop and bring that back"). Tasks 3, 7–9 registration parts wait.
- [ ] **Step 5: Commit** `chore(pco-bridge): probe and recorded fixtures` (fixtures + probe + spec findings).

---

### Task 3: Breeze read client

**Files:**
- Create: `apps/pco-bridge/src/types.ts`, `apps/pco-bridge/src/breeze.ts`, `apps/pco-bridge/src/breeze.test.ts`

**Interfaces:**
- Produces (`types.ts`):
  ```ts
  export interface BreezeEvent { instanceId: string; seriesId: string; calendarId: string; name: string;
    startLocal: string; endLocal: string | null; allDay: boolean; location: string; description: string }
  export interface BreezeRegistration { instanceId: string; name: string; description: string;
    opensAt: string | null; closesAt: string | null; capacity: number | null }
  export interface PcoInstance { id: string; eventId: string; name: string; startLocal: string; allDay: boolean; uid: string | null }
  export interface PcoSignup { id: string; name: string; description: string; opensAt: string | null; closesAt: string | null; capacity: number | null }
  export type EventSnapshot = Pick<BreezeEvent, "name" | "startLocal" | "endLocal" | "allDay" | "location" | "description">;
  export type RegSnapshot = Omit<BreezeRegistration, "instanceId">;
  export type FetchFn = typeof fetch;
  ```
- Produces (`breeze.ts`): `cleanSubdomain(raw): string | null`; `listCalendars(cfg, fetchFn?): Promise<{id: string; name: string}[]>`; `listEvents(cfg, calendarId, from: string, to: string, fetchFn?): Promise<BreezeEvent[]>`; `getRegistration(cfg, instanceId, fetchFn?): Promise<BreezeRegistration | null>` (shape per Task 2 findings).

- [ ] **Step 1: Failing tests** against the Task 2 fixtures via a fake `fetchFn`: `listEvents parses the recorded fixture` (first event's fields equal the fixture's values, `startLocal` matches `/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/`); `listEvents throws at 500 rows`; `listEvents throws on an undatable row`; `listEvents throws on a non-array 200`; `errors never contain the key` (fake returns 401; `String(err)` excludes the key); `getRegistration returns null for an event without one` and parses one that has one.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement**, starting from a copy of `apps/social-posts/src/breeze.ts` (keep its comments on why: slicing not parsing local text, the 500 cap, the subdomain check). Add the Task 2 fields.
- [ ] **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): Breeze read client`.

---

### Task 4: Time helpers and PCO read client

**Files:**
- Create: `apps/pco-bridge/src/time.ts`, `apps/pco-bridge/src/time.test.ts`, `apps/pco-bridge/src/pco.ts`, `apps/pco-bridge/src/pco.test.ts`

**Interfaces:**
- Produces (`time.ts`): `utcToLocal(iso: string, tz: string): string` (→ `YYYY-MM-DD HH:MM`); `localToUtc(local: string, tz: string): Date`; `todayLocal(tz: string, now?: Date): string` (`YYYY-MM-DD`); `addMonths(date: string, n: number): string`. Use `Intl.DateTimeFormat` offsets; no new dependency.
- Produces (`pco.ts`): `listInstances(cfg, fromLocal: string, toLocal: string, tz: string, fetchFn?): Promise<PcoInstance[]>` (GET `https://api.planningcenteronline.com/calendar/v2/event_instances?include=event&per_page=100&where[starts_at][gte]=<utc>&where[starts_at][lte]=<utc>`, Basic auth `appId:secret`, name from the included event, follows `links.next`); `listSignups(cfg, fetchFn?): Promise<PcoSignup[]>` (`/registrations/v2/signups?per_page=100`, unarchived per Task 2 findings); `pcoEventUrl(eventId): string` = `https://calendar.planningcenteronline.com/events/${eventId}`; `pcoSignupUrl(id): string` = `https://registrations.planningcenteronline.com/signups/${id}`. Field names per Task 2.

- [ ] **Step 1: Failing tests.** `time.test.ts`: `round-trips across DST` — for `America/New_York`, `utcToLocal(localToUtc("2026-11-01 01:30", tz).toISOString(), tz) === "2026-11-01 01:30"` and same for `"2026-03-08 03:30"` and `"2026-07-04 19:00"`; `localToUtc("2026-07-04 19:00","America/New_York").toISOString() === "2026-07-04T23:00:00.000Z"`. `pco.test.ts`: `listInstances follows next links` (fake serves 2 pages → combined length); `listInstances waits on 429` (first reply 429 with `Retry-After: 0`, then 200 → succeeds, 2 calls); `listInstances gives up after 5 consecutive 429s` (throws); `a page without data array throws`; `auth header is Basic`; `errors never contain the secret`.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): PCO read client and time helpers`.

---

### Task 5: .ics builder

**Files:**
- Create: `apps/pco-bridge/src/ics.ts`, `apps/pco-bridge/src/ics.test.ts`

**Interfaces:**
- Produces: `buildIcs(events: BreezeEvent[], tz: string, now?: Date): string`; `eventUid(instanceId: string): string` = `` `breeze-${instanceId}@pco-bridge.grmc.app` ``.

Rules: CRLF line endings; `BEGIN:VCALENDAR`, `VERSION:2.0`, `PRODID:-//GRMC//Breeze to PCO//EN`; per event `UID`, `DTSTAMP`, `SUMMARY`, `DTSTART`/`DTEND` (timed: UTC `YYYYMMDDTHHMMSSZ` via `localToUtc`; all-day: `;VALUE=DATE:YYYYMMDD`, DTEND = next day), `LOCATION` and `DESCRIPTION` only when non-empty. Missing end on a timed event → start + 1 hour (my call; record in spec if Task 2 shows Breeze always sends one). Escape `\` `;` `,` and newlines (`\n`); fold lines over 75 octets (UTF-8 aware) with CRLF + space.

- [ ] **Step 1: Failing tests:** `timed event` (contains `DTSTART:20260704T230000Z` for `2026-07-04 19:00` NY); `all-day event` (`DTSTART;VALUE=DATE:20261225`, `DTEND;VALUE=DATE:20261226`); `escapes` (`"Soup, Salad; Bread\nNotes"` → `Soup\, Salad\; Bread\nNotes`); `folds long UTF-8 lines` (no line > 75 bytes; unfolding reproduces the text); `uses CRLF only`; `UID is stable` (`eventUid("123") === "breeze-123@pco-bridge.grmc.app"`).
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): .ics builder`.

---

### Task 6: Matching (pure)

**Files:**
- Create: `apps/pco-bridge/src/match.ts`, `apps/pco-bridge/src/match.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function normName(s: string): string            // lowercase, strip punctuation, collapse whitespace, trim
  export function closeNames(a: string, b: string): boolean // equal normName, or one contains the other, or token Jaccard >= 0.5
  export interface MatchInput {
    breeze: Array<{ event: BreezeEvent; sentSnapshot: EventSnapshot | null }>; // only unlinked events (incl. sent)
    pco: PcoInstance[];                                                        // only PCO instances not already linked
    notSame: Set<string>;                                                      // `${breezeId}|${pcoId}`
  }
  export interface MatchResult {
    links: Array<{ breezeId: string; pcoId: string }>;
    nearMisses: Array<{ breezeId: string; candidates: PcoInstance[] }>;
  }
  export function matchEvents(input: MatchInput): MatchResult
  export function matchSignups(regs: BreezeRegistration[], signups: PcoSignup[], notSame: Set<string>): MatchResult
  ```

Algorithm (events), in order:
1. **UID:** a PCO instance whose `uid === eventUid(breezeId)` → link.
2. **Exact:** compare against the Breeze event's current fields *and* its `sentSnapshot` (so a Breeze edit after sending still links): `normName` equal and `startLocal` equal (all-day: same date and both all-day). Link only when the pairing is one-to-one (one PCO candidate, and that candidate is the exact candidate of only this Breeze event).
3. **Near miss:** for the rest, candidates = PCO instances on the same date with `closeNames`, or same `startLocal` with `closeNames`, excluding `notSame` pairs and ambiguous exact pairs from step 2. Non-empty → `nearMisses`.
Signups: exact = `normName` equal, one-to-one; near = `closeNames`.

- [ ] **Step 1: Failing tests:** `links on UID`; `links exact name+time ignoring case and punctuation` (`"Men's Breakfast"` vs `"mens breakfast"`); `does not link when names match but times differ` (→ near miss); `two same-name same-time Breeze events both go to near misses`; `matchEvents links a sent event by UID even after a Breeze rename`; `links a sent event by its sent snapshot when PCO dropped the UID`; `notSame pair is never offered`; `all-day matches by date only`; `closeNames("Christmas Eve Service","Christmas Eve Candlelight") === true`, `closeNames("Youth Night","Men's Breakfast") === false`; `matchSignups exact and near`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): event and signup matching`.

---

### Task 7: The run

**Files:**
- Create: `apps/pco-bridge/src/run.ts`, `apps/pco-bridge/src/run.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `listEvents`, `getRegistration`, `listInstances`, `listSignups`, `matchEvents`, `matchSignups`, `todayLocal`, `addMonths`.
- Produces: `runCheck(db: Pool, fetchFn?: FetchFn, now?: Date): Promise<{ ok: boolean; error: string; linked: number }>`; `lastRun(db): Promise<{ at: string; ok: boolean; error: string } | null>`.

Behaviour:
1. Insert a `runs` row. Refuse (ok:false, `"Breeze or Planning Center isn't set up"`) if either config is null.
2. Window: `todayLocal(tz)` → `addMonths(today, horizonMonths)`.
3. Read **everything first**: each non-ignored `calendar_map` calendar's events; `getRegistration` for each event's instance (only for events on mapped calendars, sequentially — Breeze allows ~20 req/min, so space calls ≥ 3 s apart via an injectable `sleep`); PCO instances in the window; PCO signups. Any throw → mark run failed with the message, **change no other table**, return.
4. In one transaction: replace `breeze_events`, `breeze_regs`, `pco_instances`, `pco_signups` contents; run `matchEvents` with unlinked Breeze events (+ their `sent` snapshot) and PCO instances not in `event_links.pco_instance_id`; upsert each link as `state='linked'`, `snapshot` = the Breeze event's **current** fields, `linked_at=now()`, keep `download_id`. Same for `matchSignups` → `reg_links` (snapshot = current reg).
5. Finish the `runs` row (ok, finished_at).

If calling `getRegistration` per event is too slow for the event count, note that it is the builder's call to restrict it to events whose Task 2 list reply flags a registration.

- [ ] **Step 1: Failing tests** (real test DB, fake fetch serving fixtures): `first run caches and auto-links exact matches`; `a failing PCO read leaves caches untouched` (seed caches, make PCO return 500 → caches unchanged, `lastRun.ok === false`); `a failing second calendar leaves caches untouched`; `ignored calendars are not read` (fake asserts no request with that `category_id`); `refuses without config`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): run reads both systems and links matches`.

---

### Task 8: Views (what the page shows)

**Files:**
- Create: `apps/pco-bridge/src/views.ts`, `apps/pco-bridge/src/views.test.ts`

**Interfaces:**
- Produces: `buildStatus(db: Pool, now?: Date): Promise<Status>`:
  ```ts
  export interface Status {
    lastRun: { at: string; ok: boolean; error: string } | null;
    canDownload: boolean;                                           // last run ok
    newEvents: Array<{ calendarId: string; breezeName: string; targetLabel: string; count: number }>;
    waiting: Array<{ downloadId: number; calendarId: string; createdAt: string; count: number }>;
    sentNotFound: Array<{ breezeId: string; name: string; startLocal: string; sentAt: string }>;
    changed: Array<{ breezeId: string; name: string; startLocal: string; removed: boolean;
                     diffs: Array<{ field: keyof EventSnapshot; from: unknown; to: unknown }>; pcoUrl: string | null }>;
    needsLook: Array<{ breezeId: string; name: string; startLocal: string;
                       candidates: Array<{ pcoId: string; name: string; startLocal: string; url: string }> }>;
    regsMissing: Array<{ breezeId: string; reg: BreezeRegistration; eventName: string }>;
    regsChanged: Array<{ breezeId: string; name: string; diffs: Array<{ field: keyof RegSnapshot; from: unknown; to: unknown }>; url: string }>;
    regsNeedsLook: Array<{ breezeId: string; name: string; candidates: Array<{ pcoId: string; name: string; url: string }> }>;
  }
  ```
  `newEventsFor(db, calendarId): Promise<BreezeEvent[]>` (shared with Task 9).

Rules:
- **New:** cached Breeze events on non-ignored calendars, with no `event_links` row and no near-miss candidates (computed with `matchEvents` over the caches).
- **Waiting:** `sent` links grouped by `download_id` where the download isn't released.
- **Sent not found:** `sent` links with `sent_at` older than 7 days.
- **Changed:** `linked` links whose snapshot start is today or later, where the cached Breeze event's fields differ from `snapshot` (field by field). **Removed:** linked or sent links with no cached Breeze event and snapshot start today or later.
- Registrations likewise from `breeze_regs` / `reg_links` / `pco_signups`.
- Every list empty → the page says "Nothing to do"; that's Task 11.

- [ ] **Step 1: Failing tests:** `new excludes linked, sent and near-miss events`; `changed lists per-field diffs` (time 08:00 → 08:30); `removed shows when the Breeze event is gone`; `past linked events are not listed`; `an event moved to an ignored calendar shows as removed only if it was linked or sent`; `sent older than 7 days shows as sent-not-found`; `canDownload is false after a failed run`; `registration missing / changed / needs-look`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): status views`.

---

### Task 9: Actions

**Files:**
- Create: `apps/pco-bridge/src/actions.ts`, `apps/pco-bridge/src/actions.test.ts`

**Interfaces:**
- Consumes: `newEventsFor`, `buildIcs`, `lastRun`, `loadConfig`.
- Produces (each returns `{ ok: true, ... } | { ok: false; error: string }`):
  - `createDownload(db, calendarId): { ok: true; filename: string; ics: string; downloadId: number }` — refuses if `!lastRun.ok` ("Check again first — the last check didn't finish") or nothing new ("Nothing new to import"). In one transaction with `SELECT … FOR UPDATE` on the `calendar_map` row (so two clicks can't both read the same events): insert `downloads`, insert `event_links` `state='sent'`, `snapshot` = current fields, `sent_at=now()`. Filename `breeze-<slugified breeze calendar name>-<YYYY-MM-DD>.ics`.
  - `releaseDownload(db, downloadId)` — "Didn't import this file": deletes that download's still-`sent` links, sets `released_at`.
  - `sendAgain(db, breezeId)` — deletes a `sent` link (it reappears under New).
  - `sameEvent(db, breezeId, pcoId)` — links with snapshot = current Breeze fields.
  - `differentEvent(db, breezeId, pcoId)` — inserts `not_same`.
  - `markDone(db, breezeId)` — changed: snapshot = current Breeze fields; removed: delete the link.
  - `sameSignup`, `differentSignup`, `markRegDone` — the registration equivalents (`not_same` reused with a `reg:` prefix on the breeze id).

- [ ] **Step 1: Failing tests:** `download marks events sent and returns valid ics` (contains each UID); `second download right after the first has nothing new`; `two concurrent downloads don't share events` (`Promise.all` of two → union has no duplicate UIDs); `download refused after a failed run`; `release puts events back under new`; `markDone on a removed event deletes the link`; `markDone on a changed event clears the diff`; `different removes the candidate from needs-look`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): actions`.

---

### Task 10: Routes

**Files:**
- Create: `apps/pco-bridge/src/routes/{status.ts,settings.ts}`, `apps/pco-bridge/src/routes.test.ts`
- Modify: `apps/pco-bridge/src/index.ts`

**Interfaces:**
- Routes (Fastify plugins taking `{ db: Pool; fetchFn?: FetchFn }`, like social-posts):
  - `GET /api/status` → `Status`
  - `POST /api/check` → runs `runCheck` (409 `"A check is already running"` if one is in progress — module-level busy flag shared with the daily clock)
  - `POST /api/downloads` `{calendarId}` → `text/calendar; charset=utf-8` with `Content-Disposition: attachment; filename="…"`; 409 + `{error}` on refusal
  - `POST /api/downloads/:id/release`, `POST /api/events/:breezeId/send-again`, `POST /api/events/:breezeId/same` `{pcoId}`, `POST /api/events/:breezeId/different` `{pcoId}`, `POST /api/events/:breezeId/done`, and `/api/regs/:breezeId/{same,different,done}`
  - `GET /api/settings` → `getSettingsView`; `PUT /api/settings` `{breezeSubdomain?, breezeApiKey?, pcoAppId?, pcoSecret?, timezone?, horizonMonths?}` (blank key fields mean "keep"; timezone validated with `Intl.DateTimeFormat`)
  - `GET /api/calendars` → live Breeze calendars merged with `calendar_map` (`{id, name, targetLabel, ignored}`); a Breeze error → 502 `{error}` plus the saved rows; `PUT /api/calendars` `[{id, name, targetLabel, ignored}]` upserts.
- `index.ts`: register routes; daily clock: `setInterval(…, 24*60*60*1000).unref()` plus one run 60 s after boot, using the same busy flag; log only `{ok, linked}` or the error.

- [ ] **Step 1: Failing tests** (`app.inject`): `status returns lists`; `download returns text/calendar with attachment filename`; `download 409 when nothing new`; `check returns 409 while a check is running`; `settings GET never contains secrets`; `PUT settings with blank key keeps the old key`; `PUT settings rejects a bad timezone`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): routes and daily check`.

---

### Task 11: The page

**Files:**
- Create: `apps/pco-bridge/src/public/{index.html,app.js,app.css}` (assets from `shared/ui` via `scripts/sync-ui.sh` / Dockerfile)

Layout per the spec's sketch: header with "Last checked …" and **Check now**; sections New events to import (per calendar: `"<Breeze name> (→ PCO "<target label>") N events [Download .ics]"`, then waiting rows with **Didn't import this file**), Sent but not found (**Send again**), Changed in Breeze — fix in PCO (diff text `"time 8:00 → 8:30"`, `"removed from Breeze"`, **Open in PCO**, **Done**), Registrations to set up in PCO (**Show details** expands name/description/open/close/capacity to copy; **Link to existing…**), Needs a look (**Same event** / **Different**); each empty section shows "Nothing to do". Banner when the last check failed: "The last check didn't finish: <error>. Downloads are off until a check succeeds." Two panels: **Calendar mapping** (per Breeze calendar: "Ignore" checkbox + PCO target text box) and **Settings** (keys show "saved" hints, never values). Use `grmc.css` classes and `grmc-nav.js` like the other apps; follow `frontend-design` only within that system.

- [ ] **Step 1:** Build the page; download via `fetch` → `blob` → object URL click, showing the 409 message as a toast on refusal.
- [ ] **Step 2: Verify in a browser** against a local run (`docker compose up pco-bridge postgres db-init` or `npm start` with a local DB) using the Task 2 fixtures served by a stub, or the user's real keys: every section renders, each button changes the list without a reload, an empty state shows "Nothing to do". Screenshot for the user.
- [ ] **Step 3: Commit** `feat(pco-bridge): page`.

---

### Task 12: Deploy notes and end-to-end check

**Files:**
- Modify: the spec's "Deploy notes"; `DEPLOY.md` if Task 1 didn't cover it.

- [ ] **Step 1:** Full `npm test` and `npm run build` in `apps/pco-bridge` — all PASS; `docker compose config` parses.
- [ ] **Step 2:** Spec deploy notes: host `.env` gets `PCOBRIDGE_DB_*` (generate the password with `openssl rand -hex 24`); `docker compose … up -d` on the host (new service + db-init; Watchtower alone won't create it); `cloudflared tunnel route dns grmc pco.grmc.app`; grant the app to the user on the hub's `/admin/users`; enter keys, map calendars, **Check now**, then do the bulk import calendar by calendar and confirm the next check links them all.
- [ ] **Step 3: Commit** `docs(pco-bridge): deploy notes`.
