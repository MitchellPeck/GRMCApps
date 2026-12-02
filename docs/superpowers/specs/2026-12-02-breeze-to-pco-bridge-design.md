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
- "Changed" = Breeze vs its own snapshot at linking; Done is trusted.
- Downloading an .ics marks its events sent; "Didn't import this file" undoes it.
- 12-month horizon.

## Left to the builder

- Exact Breeze fields for events and registrations (confirm against live API,
  record fixtures).
- What PCO's iCal import asks for, and whether imported events keep the UID.
- Schema details, page styling within `shared/ui`, test layout.

## Deploy notes

New app: new database (`db/init/01-databases.sh`), app registry row, compose
service + Traefik labels, `.env` entries for the DB user/password/name on the
host. No changes to existing apps' data.
