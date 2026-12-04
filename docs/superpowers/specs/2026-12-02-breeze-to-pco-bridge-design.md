# Breeze → Planning Center bridge — design

Date: 2026-12-02. Status: draft for approval (builder check done).

## Why

The church is moving from Breeze to Planning Center (PCO). During the
transition people keep entering **events and registrations** in Breeze, but
new things — starting with the church website — are being built on PCO now,
so they don't have to be rebuilt when Breeze is switched off. PCO therefore
has to stay current with what's entered in Breeze until the switch-over is
finished. Events and registrations are the only data that needs to move.

## The constraint that shapes everything

PCO's public API cannot write either of the two things we need (checked
2026-12-01):

- **Calendar API is read-only for events** (events, instances, times, room
  bookings). PCO staff, May 2026: "our API doesn't support event creation"
  (github.com/planningcenter/developers/issues/1468, also #1481, #1278).
- **Registrations API is read-only** for signups, signup times,
  registrations and attendees. Staff, Nov 2026: "the public Registrations
  API is mostly read-only" (#1506, also #1149).
- PCO automations / People workflows only react to things already in PCO;
  none creates an event or signup. Zapier uses the same public API.
- **Calendar's iCal import** (admin, Events page) *does* create real Calendar
  events, but it is a one-time upload: it never updates or replaces existing
  events, re-uploading duplicates, and an upload can only be undone within
  48 hours.

So a fully automatic sync is not possible by any supported means. The design
automates everything up to the PCO write and makes the human part as small
and safe as possible.

## Approaches considered

1. **iCal hand-off + "missing in PCO" checker (chosen).** The helper reads
   Breeze and PCO, builds .ics files of only the events PCO doesn't have yet,
   and lists edits, deletions and registrations that need a hand fix. Fully
   supported, can't break PCO, retires cleanly after the transition. Costs a
   few minutes of admin time per run.
2. Automating PCO's web pages (browser robot / private endpoints). Fully
   automatic, but unsupported, breaks when PCO changes a page, risky around
   registration payments, possibly against PCO's terms. Rejected.
3. Reverse the direction (enter in PCO, copy back to Breeze). Ends the
   bridge sooner, but the user wants Breeze to stay the place data is entered
   during the transition. Rejected for now.

An unconfirmed lead — PCO may now accept form submissions through the API
(2026-06-04 version), which might allow Calendar *event requests* — is out of
scope; it can be explored later without changing this design.

## Goals

- A Breeze → PCO **calendar mapping** the user controls: each Breeze calendar
  maps to one PCO calendar target, or is ignored.
- **Bulk load:** one .ics per mapped calendar with every future Breeze event,
  for the first import.
- **Ongoing new events:** each run produces .ics files containing only Breeze
  events PCO doesn't have yet. Uploading them never creates duplicates.
- **Edits and removals:** a list of Breeze events that changed (name, date,
  time, location, description) or disappeared since they reached PCO, each
  with what changed and a link to the PCO event to fix by hand.
- **Registrations:** a list of Breeze registrations with no matching PCO
  signup, and of matched ones whose details differ, with links.
- A clear "all caught up" state when nothing is outstanding.

## Non-goals

- Writing to PCO in any way (impossible through the supported API; see above).
- People, groups, giving, attendance, or any data other than events and
  registrations.
- Copying registration *entries* (who registered) — only the signup itself
  (name, dates, description, capacity where Breeze has it) is checked.
- PCO → Breeze.
- Changing Social Posts' existing Breeze sync.

## Anti-goals

- **Duplicates in PCO.** The website will show whatever is in PCO; a
  duplicate event there is a public mistake. Anything the helper can't
  confidently say is missing from PCO must be shown as "needs a look", not
  put in an import file.
- **Silent misses.** If Breeze or PCO can't be read fully (error, too many
  rows, unreadable date), the run says so and produces no files, rather than
  treating unread events as missing or removed.
- **Becoming permanent.** It's a transition tool: no features that only make
  sense after Breeze is gone.

## Who uses it

The user (an admin in both Breeze and PCO). The PCO iCal import is
admin-only, so the person running this needs PCO organization-admin rights.

## How it works

### Where it lives

A new app in this repo, `apps/pco-bridge` ("Breeze → PCO" in the hub),
built like the other apps: Fastify + Postgres, its own database created in
`db/init/01-databases.sh`, registered in `db/init/03-app-registry.sql`,
behind `hub-forward-auth`, plain HTML/JS page with `shared/ui`. It does not
share a database with Social Posts.

The Breeze client is copied from `apps/social-posts/src/breeze.ts` (apps
don't share code beyond `shared/ui`) and extended to read the fields an .ics
needs: end time, all-day flag, location, description, repeating-series id.
The builder must confirm those field names against the live Breeze API and
keep recorded fixtures for tests, as the Breeze sync and Metricool work did.

### Settings

- Breeze subdomain + API key (same handling as Social Posts: stored in the
  app's `settings` table, shown as a hint, never echoed or logged).
- PCO personal access token (application id + secret) for the user's PCO
  account; Basic auth to `api.planningcenteronline.com`. Read-only use.
- The **calendar mapping**: for each Breeze calendar (listed live from
  Breeze), a PCO target or "ignore". The PCO target is what the admin selects
  when importing an .ics into PCO — the builder must check in PCO what an
  iCal import asks for (calendar/owner/tags) and model the target on that.
- A horizon for "future events" (default 12 months).

### Matching Breeze events to PCO events

The helper keeps its own table of links: Breeze instance id ↔ PCO event
instance id, plus the Breeze fields as they were when linked (to detect
later edits).

- When the helper writes an event into an .ics (on **Download .ics**), it
  records it as **sent** (not yet linked), with the .ics UID it used (stable,
  derived from the Breeze instance id). Marking on download, not on a later
  confirmation, is deliberate: forgetting to confirm would put the same
  events in the next file and duplicate them in PCO. If a downloaded file was
  never imported, a "Didn't import this file" button on that download
  releases its events for the next file.
- Each run reads PCO events in the horizon and links each *sent* event to a
  PCO event with the same name and start time on the mapped target. A sent
  event is never put in another file while unlinked; after 7 days unlinked it
  shows as "sent but not found in PCO — was the file imported?" with a
  button to send it again.
- Breeze events that existed in PCO **before** the helper (hand-entered; the
  user says there's barely anything in PCO yet, so this is a handful, and no
  bulk-linking tools are needed) are linked the same way on the first run: same name + same start time →
  linked; name matches but time doesn't, or time matches and name is close →
  "needs a look" with a one-click "these are the same" link button.
- The builder should check whether PCO keeps the iCal UID on imported events
  (visible via the API); if it does, match on that first.

**What "changed" means** *(my call)*: Breeze now compared with the Breeze
snapshot taken when the event was linked — not Breeze compared with PCO.
Comparing across the two systems would leave rows that never clear
(description formatting, locations as PCO rooms, time zones). **Done** takes a
new snapshot, so the row clears; it is trusted, not re-checked against PCO.
A Breeze event that disappears from Breeze (in the horizon, on a calendar
that was read fully) shows as "removed from Breeze". Hand-entered PCO events
linked on the first run start from a snapshot taken at linking, so
differences that already existed then are not flagged — the linking step
shows both side by side so the user can spot them.

### Repeating events

Breeze repeating events are exported as individual instances (one VEVENT per
occurrence within the horizon), not as RRULEs. Reason: matching and edit
detection then work per occurrence, and a changed or cancelled single
occurrence in Breeze is handled like any other edit. Downside: PCO sees them
as separate events rather than a series. *(Builder's call to revisit if PCO
import handles RRULE + per-occurrence exceptions well and the matching can
still be done per instance.)*

### Registrations

In Breeze, registrations are attached to events (the event's Registration
tab) — the user confirmed this. Registrations therefore follow their event:
only events on mapped calendars within the horizon are checked. The builder
must find how Breeze's API exposes an event's registration (and confirm the
fields against the live API). If the API turns out not to tie a registration
to its event, stop and bring that back before building this section. Each
Breeze registration is matched to a PCO Registrations signup by name (with a
manual "these are the same" link, as for events). The page lists:

- Breeze registrations with no PCO signup → "create this signup in PCO",
  with the details to copy (name, event dates, description, open/close dates,
  capacity if available).
- Linked ones whose details now differ → what changed.

### A run

Runs on demand from the page ("Check now") and once a day automatically.
Each run reads every mapped Breeze calendar and PCO in the horizon, then
updates four lists. Nothing is written anywhere except the helper's own
database.

### The page

```
Breeze → PCO                               Last checked: today 9:02  [Check now]

New events to import (7)
  Worship (→ PCO "Sunday Services")    3 events   [Download .ics]
  Youth   (→ PCO "Youth")              4 events   [Download .ics]
  Sent, waiting to appear in PCO: 5   (Nov 30 download)  [Didn't import this file]

Changed in Breeze — fix in PCO (2)
  Men's Breakfast, Dec 13   time 8:00 → 8:30          [Open in PCO]  [Done]
  Advent Concert, Dec 20    removed from Breeze       [Open in PCO]  [Done]

Registrations to set up in PCO (1)
  Youth Winter Retreat      not in PCO   [Show details]   [Link to existing…]

Needs a look (1)
  "Christmas Eve Service" Dec 24 7pm — PCO has "Christmas Eve Candlelight" 7pm
                                                    [Same event] [Different]

Calendar mapping ▸   Settings ▸
```

- **Download .ics** gives only the events that aren't in PCO and haven't been
  sent; downloading marks them sent. The first run (bulk load) uses the same
  screen — it's just a bigger number.
- **Done** on an edit means "I fixed it in PCO"; it re-snapshots the Breeze
  event and clears the row (see "What 'changed' means").
- Each section shows "Nothing to do" when empty.

### Notification

None in this version — the user opens the page. (Easy to add the existing
Monday/Thursday email pattern later.)

## What the user decided

- Only events and registrations need to move; Breeze stays the place they're
  entered during the transition.
- Calendar mapping drives which Breeze calendars go where.
- Approach: iCal hand-off + missing-in-PCO checker; no unsupported automation.
- Registrations are attached to events in Breeze, and follow their event's
  calendar mapping.
- PCO has barely anything in it yet, so the first run is essentially a bulk
  import.

## Calls I made (correct any)

- Separate app in this repo, not part of Social Posts.
- PCO personal access token, read-only.
- Repeating events exported per occurrence.
- Match on name + start time, with manual linking for near misses.
- Once a day plus on demand; no email.
- Matching looks at all PCO events, not only the mapped target (the import target may not be readable as a calendar through the API); the target label is shown to the admin for the import step.
- "Changed" = Breeze vs its own snapshot at linking; Done is trusted.
- Downloading an .ics marks its events sent; "Didn't import this file" undoes it.
- 12-month horizon.

## Left to the builder

- Exact Breeze fields for events and registrations (confirm against live API,
  record fixtures).
- What PCO's iCal import asks for, and whether imported events keep the UID.
- Schema details, page styling within `shared/ui`, test layout.

## Deploy notes

New app; no changes to existing apps' data, so no DB backup is needed for it.
Order matters (Watchtower alone can't create a new service):

1. **Host `.env`** (the always-on Mac): add
   `PCOBRIDGE_DB_NAME=pcobridge`, `PCOBRIDGE_DB_USER=pcobridge_user`,
   `PCOBRIDGE_DB_PASSWORD=<openssl rand -hex 24>`. (If skipped, db-init now
   skips this app instead of failing, and only this app fails to start.)
2. **Build Mac:** `docker compose build pco-bridge && docker compose push pco-bridge`
   (creates the private GHCR package `grmc-pco-bridge`).
3. **Host:** `git pull && docker compose -f docker-compose.yml -f docker-compose.remote.yml up -d`
   (auto-deploy does this once `main` moves) — creates the database, the hub
   registry row and the container.
4. **Host, once:** `cloudflared tunnel route dns grmc pco.grmc.app`.
5. **Hub:** grant "Breeze → PCO" to the user on `/admin/users`.
6. **In the app:** Settings → Breeze subdomain + API key, PCO app id + secret.
   Calendars & locations → map each Breeze calendar to a PCO calendar (if the
   PCO list is empty or errors, `/calendar/v2/calendars` needs checking — it
   wasn't probed). Press **Check now**, name the Breeze locations, then check
   again before the first download.
7. **Bulk load:** for each calendar, Download .ics → PCO Calendar → Events →
   Import iCal, choosing the **same PCO calendar**, owner, visibility, tags.
   The next check should move every row from "waiting" to matched; anything
   left after 7 days shows as "sent but not found".
8. Sort the Breeze forms (Counts / Doesn't count).

---

# Part 2 — People sync

Added 2026-12-02, approved by the user in conversation; builder check done.

## Why

Same transition: Breeze stays where people data is entered; PCO must keep
up so things built on PCO see current people. The last PCO People CSV import
was about two months ago, so PCO is already stale.

## What the user decided

- Sync **people, profile fields, and membership status** from Breeze to PCO.
- **Breeze always wins.** There's barely any editing in PCO and the user is
  not worried about losing PCO-side edits to mapped fields.
- **Attendance is out of scope.** (PCO has no writable attendance API: staff,
  github.com/planningcenter/developers/issues/817; Check-Ins help says
  attendance can't be imported.)
- Approach below approved as proposed.

## Goals

- PCO stays within ~15 minutes of Breeze for mapped people data.
- The first run links Breeze people to the PCO people from the earlier import
  without creating duplicates.
- The user controls which Breeze fields go to which PCO fields, and which
  Breeze status maps to which PCO membership type.

## Non-goals

- PCO → Breeze, attendance, giving, groups, tags/lists.
- Deleting anyone in PCO.

## Anti-goals

- **Duplicate people in PCO** (a wrong match or a missed match on the first
  run). Unclear matches are never guessed.
- **Mass damage from a bad mapping or a bad Breeze read.** Large or unusual
  change sets stop for approval; an incomplete Breeze read writes nothing.

## Approaches considered

1. **Poll Breeze, diff, push changes through PCO's People API (chosen).**
   Automatic, writes only what changed.
2. Re-running PCO's CSV import periodically — manual, creates duplicates,
   can't update cleanly. Rejected.
3. A third-party connector — PCO has no Breeze connector. Rejected.

## How it works

Lives in the same `apps/pco-bridge` app, as a **People** section with its own
tables. Uses the same Breeze key; the PCO token must have People write access
(Part 1 only reads, Part 2 writes People).

### A run

- Every 15 minutes, plus "Sync now". Only one run at a time.
- Reads **all** people from Breeze (paged; Breeze has no "changed since"
  filter; ~20 requests/minute limit — the builder sizes paging to fit).
- For each linked person, compares the mapped values with the **last values
  sent** (stored per person) and writes only the differences to PCO.
- PCO limit is ~100 requests / 20 s per user and can tighten dynamically; the
  client honours `Retry-After` / 429 and spreads writes. A run that can't
  finish resumes on the next run; it never re-sends what already succeeded.
- If any Breeze page fails, returns an unexpected shape, or the total looks
  truncated, the run writes nothing and shows the error.

### First run: matching

- **The user confirmed the earlier CSV import carried each person's Breeze
  ID into PCO.** The builder must find which field holds it (`remote_id` or a
  custom field) and match on it first: Breeze id = PCO's stored id → linked.
  Only people left over are matched by name + (email or phone). Exactly one clear match → linked. Anything else (two candidates,
  name only, email only, a person on only one side) → **Needs a look**, with
  both records side by side and "Same person" / "Create new in PCO" /
  "Skip" buttons.
- **Nothing is written to PCO until the user has reviewed the first match
  list and pressed "Start syncing".**
- After that, a Breeze person with no link is created in PCO (unless it
  clearly matches an unlinked PCO person, which goes to Needs a look).
- The builder should store the Breeze id on the PCO person if PCO allows it
  (`remote_id`, reported PATCH-able in 2019 — confirm), in addition to the
  helper's own link table.

### Field mapping

- A page listing Breeze's profile fields (read live from Breeze's profile
  field list) with, for each, a PCO target: a built-in PCO field (name parts,
  nickname, emails, phones, address, birthdate, anniversary, gender, grade,
  marital status, …), a PCO custom field (FieldDefinition, listed live), or
  "skip". Sensible defaults for the obvious ones; nothing custom is mapped
  until the user picks.
- Value lists (gender, marital status, grade, custom pick-lists) are mapped
  value by value; an unmapped value is left unchanged in PCO and listed as a
  warning, not guessed.
- **Membership:** each Breeze status value → a PCO membership type, or
  "leave alone". The builder must confirm `membership` is writable via the
  People API on the user's account; if not, membership goes to a custom
  field and the user is told.
- Changing the mapping marks affected people for re-send on the next run
  (subject to the safety stop).

### Who is synced *(my call)*

All Breeze people who aren't archived are matched and, if unmatched after
review, created. Archived Breeze people are **never created** in PCO; if
already linked, they're set inactive (see below). No status is excluded by
default; a setting can exclude chosen Breeze statuses from creation.

### Multi-value fields (emails, phones, addresses) *(my call)*

Breeze wins for values it owns: the helper adds and updates Breeze's
emails/phones/addresses in PCO and sets the primary flag to Breeze's, and it
**removes only values it put there itself** (or that matched Breeze when the
person was linked). Values that exist only in PCO — for example an email a
member added in Church Center and logs in with — are left alone. This needs
a per-value record of what was sent.

### Families → households

Breeze families map to PCO households: Breeze's members are kept in the
household, Breeze's head is the primary contact, and a person moving family
in Breeze moves household in PCO. Household members who exist only in PCO
(no Breeze link) are left where they are.
The builder should confirm field names against the live Breeze API.

### Archived / deleted in Breeze

Person's PCO status set to **inactive**; never deleted. Reappearing in Breeze
sets them active again.

### Safety stop *(my call on the mechanics)*

Only the flagged changes wait; everything else keeps syncing. Flagged: any
name change, and any person being set inactive. If a single run would change
more than 50 people or set more than 10 inactive, that whole run's changes
wait instead (a sign of a bad read or bad mapping). Thresholds are settings.
Held changes are shown on the page; on approval they're re-checked against
Breeze's current values before being written.

### The page

```
People  — last synced 9:15 (12 changes)   [Sync now]   Syncing: on

Needs a look (3)
  Breeze: Jon Smith, jon@x.org   PCO: Jonathan Smith, jon@x.org
                          [Same person] [Create new in PCO] [Skip]
Waiting for your OK (0)
Recent changes  ▸   (person, field, old → new, time)
Errors (0)
Field mapping ▸   Membership mapping ▸
```

## Calls I made (correct any)

- Same app as Part 1; People write access on the PCO token.
- 15-minute polling (Breeze can't report changes).
- Match on name + email/phone; everything else to Needs a look.
- Breeze wins for mapped multi-value fields, including removals.
- Inactive, never delete.
- Safety stop holds only flagged people; whole run waits only past 50 people / 10 inactive.
- Archived Breeze people never created in PCO.
- Remove only multi-value entries the helper sent; PCO-only emails/phones/addresses and household members are kept.
- No email notifications.

## Testing against live PCO

The user allows test writes on the live PCO account (PCO has no sandbox).
Rules: before the first write, check PCO People for workflows/list
automations that react to new or changed people and tell the user what
would fire; use one clearly named throwaway person/household (e.g. "ZZ Test
Bridge") and delete it when done; never touch real people while testing.

## Left to the builder

- Breeze people API shapes (profile fields, families, status, archived) —
  confirm live, record fixtures.
- PCO write details: which People endpoints/attributes accept writes
  (membership, remote_id, field data, household membership) — confirm on the
  user's account before building each mapping.
- Schema, paging, retry/backoff, page styling.

## Build order

Part 1 (events + registrations) first, then Part 2, unless the user says
otherwise.

## Probe findings (Part 1), 2026-12-02

From the read-only probe (fixtures in `apps/pco-bridge/src/fixtures/`):

- **Breeze events** (`/api/events?…&details=1`): `id` (instance), `event_id`
  (series), `name`, `category_id` (calendar; Main = `0`), `start_datetime` /
  `end_datetime` local text `YYYY-MM-DD HH:MM:SS`, `details.input_all_day`
  (`"0"`/`"1"`), `details.location_ids_json` (location **ids only**). The API
  returns **no event description**. Without `category_id` it returns Main only.
- **Breeze registrations:** forms (`/api/forms/list_forms`) carry only id,
  name, slug, folder, archived, created — **nothing ties a form to an event**,
  and the event replies have no registration field. (Form field lists can
  contain people's names; not kept as fixtures.)
- **PCO event instances** (`/calendar/v2/event_instances?include=event`):
  `starts_at`/`ends_at` UTC, `all_day_event`, `location` text, `canceled`,
  `church_center_url`; name on the included Event. Filter
  `where[calendar_ids]=` exists, so matching can be per mapped calendar. **No
  iCal UID is exposed**, so matching uses the sent snapshot + name/time.
- **PCO signups:** none exist yet; fields per the API meta (name, plus
  `signup_times`, `next_signup_time` includes).
- **PCO iCal import screen** asks for: Event Owner, Church Center visibility
  (Published/Unpublished), **Calendar**, Tags. Imported events are
  auto-approved.

### Decisions after the probe (2026-12-02)

- **Registrations = Breeze forms the user marks as counting** (user chose
  this). The page lists active Breeze forms not yet sorted ("counts" / "doesn't
  count"); each counting form with no PCO signup of a matching name is a to-do
  with a link to the Breeze form (`https://<sub>.breezechms.com/form/<url_slug>`);
  exact name match links automatically, close names go to Needs a look, and
  "Link to existing…" links by hand. Forms have only a name, so there is no
  "registration changed" list.
- **Calendar mapping targets a real PCO calendar** (chosen from PCO's list);
  PCO events are read per mapped calendar and matching only considers that
  calendar. This replaces the "match across all PCO events" call. Canceled
  PCO instances count as absent.
- **Locations:** Breeze gives ids only; the page lists each location id seen
  with a name box. Named locations go into the .ics and the change check.
- **No descriptions** (Breeze's API has none).

## Probe findings (Part 2), 2026-12-02

Counts and shapes only (fixtures `people-*.json` hold no personal data):

- **Breeze:** 1,082 people. `/api/people?details=1` rows: `id`, `first_name`,
  `last_name`, `nick_name`, `middle_name`, `maiden_name`, `details` keyed by
  profile field id, and `family` (array of `{person_id, family_id, role_name,
  role_id, details{first_name,last_name}}`). Field value forms: pick-lists
  (`multiple_choice`) `{value, name}` (name = option text); dates `M/D/YYYY`;
  birthdate under `details.date`; grade under `details.grade`; emails
  `[{address, is_primary, field_type}]`; phones `[{phone_number, phone_type}]`;
  addresses `[{street_address, city, state, zip, is_primary}]`. Profile
  (`/api/profile`): sections → fields `{field_id, name, field_type, options[]}`;
  Status is `multiple_choice` with Member, Guest, Child, Extended Family, Wish To
  Join, Add to Newsletter, Guest Minister. No marital-status or anniversary field.
- **PCO:** 1,605 people; **1,077 have `remote_id` = a Breeze id** (all 1,077
  match a current Breeze person). No custom field holds Breeze ids. Membership in
  use: Member 11, Guest 3, none 1,591.
- **Write check** on a throwaway person (created and deleted): accepted
  `remote_id`, `membership`, `status` inactive/active (no reason needed),
  `birthdate`, `anniversary`, `gender` ("Male"), `nickname`, `grade`; phone
  numbers and addresses add/patch/delete (`street_line_1`, `city`, `state`,
  `zip`, `location`, `primary`); field data add/delete; household create
  (people + primary_contact) and delete; person delete. **Refused:**
  `marital_status` ("cannot be assigned"). **Emails not verified** — PCO refused
  the `example.com` test domain; verify in the final live test.

## Deploy notes (Part 2 — people)

Same app, new tables only (created on boot). People data starts flowing into
PCO, so:

1. **Back up the host database** before deploying (Part 2 writes to PCO, and
   its link table is what keeps that safe).
2. **PCO token:** a personal access token acts as the person who made it —
   that person needs People **editor** rights in PCO. The same token as Part 1.
3. Deploy as usual (push `main`; auto-deploy pulls and restarts the app). No
   `.env` change.
4. Open **People**. A read-only sync runs within 2 minutes of boot and every
   15 minutes after; press **Sync now** to see it immediately. Expected from
   the probe: ~1,077 people linked by their stored Breeze id, a handful in
   **Needs a look**, ~528 PCO-only people left alone.
5. Check **Field mapping** (defaults: Status → Membership, Gender, Age →
   Birthdate, Grade, Email, Phone, Address) and **Values** — choose a PCO
   membership for each Breeze status you want carried over (PCO currently uses
   Member and Guest), and list statuses never to create (e.g. Add to Newsletter).
6. Work through **Needs a look** (Same person / Create new / Skip).
7. **Start syncing, then the live test on one person first.** In Breeze create
   a person named **ZZ Test Bridge** with an email, phone and address; Sync now
   → Needs a look → **Create new in PCO**; Start syncing; Sync now. The first
   synced run stops with "N people would change at once" — nothing is written.
   In "Waiting for your OK", press **Approve on ZZ Test Bridge only**: it is
   created in PCO with its email, phone and address (the first real email
   write — check it in PCO). Change its email in Breeze, Sync now, Approve it
   again → PCO follows. Archive it in Breeze, Sync now → it waits as "set
   inactive" → Approve → inactive in PCO. Delete it in both systems.
8. **Approve all.** Read "Waiting for your OK" (membership, birthdates,
   phones, addresses for ~1,000 people), then **Approve all**; the next sync
   (or Sync now) writes exactly that plan — anything that changed since needs
   a new OK. Expect several minutes (PCO's rate limit, plus a check of each
   person's existing emails/phones/addresses so nothing is duplicated). If the
   run is interrupted it carries on at the next sync without asking again.
   Name changes and inactivations stay held one by one even inside an
   approved run.
9. **Pause** stops writes between people, and cancels a pending Approve all.

## Photos (approved 2026-12-03)

Breeze profile photos are copied to the linked PCO person's avatar. A separate
pass, not part of the people plan, so hundreds of photos never trigger the
50-person hold (considered: photos as ordinary plan changes — rejected for that
reason).

- Breeze wins: its photo replaces PCO's, including one a member chose. A photo is
  never cleared; people with only a Breeze placeholder are left alone.
- **Copy photos for everyone** does the first copy and turns on automatic copying
  of new and changed photos after each sync. Only runs while syncing is on.
- Breeze: the people list's `path`, served publicly from `files.breezechms.com`.
  PCO: upload to `upload.planningcenteronline.com/v2/files`, then PATCH `avatar`.
- **Not yet tried against real PCO.** After deploying, use **Copy one** on ZZ Test
  Bridge (with a photo in Breeze) and check PCO before copying everyone.

## Birthdays, adults and children (2026-12-03)

- **Birthday bug:** `details.date` is Breeze's copy of some date field (Date Added),
  not the birthday; it was written to PCO as everyone's birthdate. The birthday is
  `details.birthdate` (Breeze names the field "Age"). "Fix everyone's birthday"
  makes PCO match Breeze, removing the PCO birthday of people who have none in Breeze
  (the old value stays in `people_changes`). The regular sync never clears a birthday.
- **Adult/child:** user-defined rules (Breeze field is value → child/adult, first
  match wins) set PCO `child` and the household role. Nothing is set until saved.
- **Households:** one the earlier import made is now reused when it holds at least
  two of the family. Before, a household missing one member was duplicated;
  duplicates already made are not cleaned up.
- **Household adults:** rules give Adult, Other adult or Child and can use any Breeze
  field, age included. Adult is PCO's `parent_guardian` with a child at home, else `adult`. Roles not yet written are kept in `people_roles_due` and retried. Household
  adults come first when choosing a primary contact.
- **Duplicate households:** found by name and shared members. Exact ones (same name and
  everyone already in the kept household, or the very same people) can be merged all at
  once; the rest one by one, or "Keep both". A duplicate is deleted only after PCO shows
  everyone in the kept household. The sync also adopts a household holding one family
  member and nobody else, and never one that belongs to another Breeze family.
- **Two profiles for one person:** in households of the same name, people of the same name
  count as the same, so these are exact duplicates. The merged household keeps the profile
  the sync uses; the other is listed for merging in PCO (its API can't merge profiles).
- **PCO's household role limits**, recorded in `fixtures/people-pco-roles.json`: a home
  without children can't be all parents/guardians, and setting one adult there turns the
  others into "other adult". `household-roles.test.ts` replays the recording.
- **Adult/child set by hand in PCO stands:** if PCO differs from what the sync last set, a
  person changed it, so neither the update button nor the background sync changes it back.
  It moves again only when the rules' answer for that person changes.
