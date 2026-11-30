# Event Groups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Events that recur irregularly form a group that owns one shared graphic per type and shared details, so the user makes the graphic once and every date reuses it.

**Architecture:** New `event_groups` + `event_group_names` tables, `events.group_id`, and a third owner for `media_assets` (`group_id`). All group logic lives in a new `src/pipeline/groups.ts`: joining an event "absorbs" its untouched rule-made graphics into the group; a name-based `autoGroup` runs inside the Breeze sync's save transaction after the dedupe merge; group graphic due dates follow the group's next upcoming date. Gaps, digest, MCP, caption drafting and the UI read group graphics and details.

**Tech Stack:** TypeScript, Fastify 5, `pg`, `node:test` (compiled by `tsc`, run from `dist`), vanilla JS client `src/public/pipeline.js`.

**Spec:** `docs/superpowers/specs/2026-11-30-event-groups-design.md` (builds on `2026-11-24-breeze-event-sync-design.md`, `2026-11-26-breeze-dedupe-design.md`)

## Global Constraints

- All paths are under `apps/social-posts/`.
- Tests: `TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/socialposts SOCIALPOSTS_DB_USER=x SOCIALPOSTS_DB_PASSWORD=x SOCIALPOSTS_DB_NAME=x npm test` (baseline: run it first and record the count). Focused: `npm run build` then same env + `node --test --test-concurrency=1 dist/<file>.test.js`.
- Schema changes are idempotent statements appended to `src/schema.ts`; they run on every boot. Any new table referencing `events` must be added to the DROP/TRUNCATE lists in test files that reset tables.
- Name match key: `matchKey` from `src/pipeline/breeze-dedupe.ts` (trim, collapse inner spaces, lower-case). No other fuzziness.
- Nothing the user worked on is ever deleted. "Untouched graphic" = made by a rule (`rule_days_before IS NOT NULL`), `kind <> 'attachment'`, status `needed` or `scheduled`, `NOT due_edited`, `file_link = ''`, `notes = ''`, `assignee_email = ''`, `gather_location = ''`, `approval_id IS NULL`. Rows are locked `FOR UPDATE` (events, then media, ordered by id) before the untouched test, as `mergeDuplicates` does.
- Dates are local `YYYY-MM-DD` strings; never parse through `Date`. Date shifts are direct SQL, never `updateMedia` (which marks dates hand-edited).
- One group graphic per (group, graphic type). A done group graphic stays done (made once).
- Events from a Breeze series in "one checklist for the whole series" mode (a `source='breeze'` event with a series link, i.e. `breeze_instance_id IS NULL`) are never grouped automatically.
- User-facing copy: plain words.

## Review Focus

1. An event joining a group whose graphic the user already started (file attached) → that graphic is kept, moved to the group if the group lacks the type, never deleted (Task 2 test `a touched graphic moves to a group that lacks its type`).
2. A past event plus an upcoming one with the same name → they group and the group graphic is due before the upcoming date, not in the past (Task 3 test `a past and an upcoming date group; the graphic is due before the upcoming one`).
3. An event taken out by hand → the next sync doesn't put it back (Task 3 test `an event taken out stays out after sync`).
4. The dedupe merge running on two same-date events where one was hand-added to a group → not merged (Task 3 test `hand grouping counts as touched for the dedupe merge`).
5. Two same-name events on the same date (dedupe's job) plus one on another date → dedupe merges first, then one group of two dates forms (Task 3 test `dedupe runs before grouping`).

---

### Task 1: Schema, group records, group-owned graphics

**Files:**
- Modify: `src/schema.ts`; `src/pipeline/repo.ts` (MEDIA_SELECT, MediaRow mapping, event view); test reset lists in `src/*.test.ts`
- Create: `src/pipeline/groups.ts`
- Test: `src/event-groups.test.ts`

**Interfaces:**
- Produces schema: `event_groups (id text PK default gen_random_uuid()::text, name text NOT NULL, details text NOT NULL DEFAULT '', date_tweak boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`; `event_group_names (group_id text NOT NULL REFERENCES event_groups(id) ON DELETE CASCADE, name_key text PRIMARY KEY)`; `events.group_id text REFERENCES event_groups(id) ON DELETE SET NULL`, `events.group_source text CHECK (group_source IN ('name','hand'))`, `events.group_excluded boolean NOT NULL DEFAULT false`; `media_assets.group_id text REFERENCES event_groups(id) ON DELETE CASCADE`, `media_assets.date_tweak boolean NOT NULL DEFAULT false`; owner constraint replaced by `media_assets_owner3_chk`: exactly one of `content_item_id`, `event_id`, `group_id` is non-null (drop `media_assets_owner_chk` if present, add the new one in a DO block if absent).
- Produces in `groups.ts`:
  ```ts
  export interface GroupRow { id: string; name: string; details: string; dateTweak: boolean; names: string[]; createdAt: string }
  export async function createGroup(db: Db, name: string): Promise<GroupRow>          // also inserts matchKey(name) into event_group_names
  export async function getGroup(db: Db, id: string): Promise<Result<{ group: GroupRow; events: EventRow[]; media: MediaRow[] }>>
  export async function listGroups(db: Db): Promise<Array<GroupRow & { eventCount: number; nextDate: string | null }>>  // groups with ≥1 non-archived event
  export async function updateGroup(db: Db, id: string, patch: { name?: string; details?: string }): Promise<Result<GroupRow>>
  export async function addGroupName(db: Db, id: string, name: string): Promise<Result<true>>  // refuses "That name already belongs to the group “X”."
  export async function groupForName(db: Db, name: string): Promise<string | null>  // oldest group owning matchKey(name)
  export async function createGroupMedia(db: Db, groupId: string, input: MediaInput): Promise<Result<{ media: MediaRow }>>
  ```
- MediaRow gains `groupId: string | null`, `groupName: string`; `onEvent` stays true only for event-owned rows. Event view gains `groupId`, `groupName`, `groupDetails`.

- [ ] **Step 1: Failing tests** in `src/event-groups.test.ts` (reset tables like `src/breeze-sync.test.ts`):
  - `a group owns its names and a graphic` — `createGroup(pool, "Men's  Breakfast")` → `names` equals `["men's breakfast"]`; `createGroupMedia` with `{ description: "IG feed", type: "graphic", graphicType: "ig-feed" }` → `getGroup` media length 1 with `groupId` set and `groupName` "Men's  Breakfast".
  - `a media row has exactly one owner` — inserting a media row with both `event_id` and `group_id` throws.
  - `addGroupName refuses a name another group has` — two groups; adding group A's name to B → `ok: false`, error mentions A's name.
  - `groupForName picks the oldest group` — two groups sharing no names, add the same extra name to the older only → returns older; unknown name → null.
  - `listGroups hides groups with no live events` — group with no events → absent.
- [ ] **Step 2: Run, verify fail.**
- [ ] **Step 3: Implement** schema, `groups.ts`, repo changes (MEDIA_SELECT LEFT JOINs `event_groups g ON g.id = ma.group_id`; event selects add group fields).
- [ ] **Step 4: Full suite passes.**
- [ ] **Step 5: Commit** `feat(groups): event groups with shared details and group-owned graphics`

---

### Task 2: Joining, leaving, and the date switch

**Files:**
- Modify: `src/pipeline/groups.ts`
- Test: `src/event-groups.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:
  ```ts
  export async function joinGroup(c: PoolClient, groupId: string, eventId: string, source: "name" | "hand", today: string): Promise<void>
  export async function addToGroup(db: Pool, eventId: string, target: { groupId: string } | { newName: string }, today: string): Promise<Result<GroupRow>>  // hand; adds the event's name as an extra group name if it differs (refusal → no change)
  export async function takeOutOfGroup(db: Db, eventId: string): Promise<Result<true>>  // group_id NULL, group_excluded true; recreates nothing
  export async function setDateTweak(db: Pool, groupId: string, on: boolean, today: string): Promise<Result<true>>
  export async function refreshGroupDueDates(c: Db, groupId: string | null, today: string): Promise<number>  // null = all groups
  ```

Behaviour of `joinGroup` (one transaction owned by caller; lock rows first): set `group_id`, `group_source`; then for each **rule-made graphic** on the event (event-owned or on its posts), ordered by `gather_date`, then id:
1. Group has no graphic of that `graphic_type` → move it to the group (`group_id` set, `event_id`/`content_item_id` NULL) whether touched or not.
2. Else, untouched and `group.date_tweak` and the event's date ≥ today and the event has no date-tweak task of that type yet → keep it on the event (move post-owned ones to the event), set `date_tweak = true`, description `Update the date on the graphic`.
3. Else untouched → delete it.
4. Else (touched) → leave it.
When a moved/kept rule graphic's `rule_days_before` is larger than the group graphic's of that type and the group graphic is untouched, raise the group graphic's `rule_days_before` to it (earliest due wins). End with `refreshGroupDueDates(c, groupId, today)`.

`refreshGroupDueDates`: for each open (status `needed`/`scheduled`), not `due_edited` group graphic with `rule_days_before`: `gather_date = next_date - rule_days_before`, where `next_date` = earliest `start_date >= today` among the group's non-archived events; no upcoming date → unchanged.

`setDateTweak(on)`: on → each upcoming (≥ today), non-archived event gets a date-tweak graphic per group graphic type it lacks, `rule_days_before` = the group graphic's, `gather_date = event date - rule_days_before`, status per existing date→status rule. Off → delete untouched date-tweak tasks; keep touched.

- [ ] **Step 1: Failing tests** (build events with `createEvent` + `applyChecklist` from `checklist-repo.ts` using a rule with a post and an ig-feed graphic `forPost: 0`, daysBefore 10):
  - `joining moves the first graphic to the group and removes the rest` — two events (2026-12-10, 2027-01-14) join → group has 1 ig-feed graphic; events have 0 graphics; each still has its post; `count("media_assets")` = 1.
  - `a touched graphic moves to a group that lacks its type` — event's graphic has `file_link` set; join → that row (same id) now has `group_id`, file kept.
  - `a touched graphic stays when the group already has one` — second event's graphic has notes → still on its event after join.
  - `the group graphic is due before the next upcoming date` — today 2026-12-01, events 2026-11-20 and 2026-12-20 → group graphic `gather_date` = 2026-12-10; after `refreshGroupDueDates` with today 2026-12-21 and a third event 2027-01-20 → 2027-01-10; status done → unchanged.
  - `date switch adds and removes date tasks` — on → each upcoming event has one graphic with `date_tweak` true, description "Update the date on the graphic"; a past event gets none; mark one with notes; off → only the noted one remains.
  - `joining with the switch on keeps a date task instead of deleting` — switch on, then join a third upcoming event → it has one date-tweak graphic.
  - `takeOutOfGroup marks the event excluded` — `group_id` null, `group_excluded` true; group graphics unchanged.
  - `addToGroup with a different name adds an extra name; a clash is refused` — add "Mens Breakfast March" to group "Men's Breakfast" → names include its key; adding an event whose name belongs to another group → `ok: false`, event not joined.
- [ ] **Step 2: Run, verify fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Full suite passes.**
- [ ] **Step 5: Commit** `feat(groups): join, take out, and the update-the-date switch`

---

### Task 3: Automatic grouping in the Breeze sync

**Files:**
- Modify: `src/pipeline/groups.ts` (add `autoGroup`), `src/pipeline/breeze-sync.ts` (call it; report count), `src/pipeline/breeze-dedupe.ts` (TOUCHED), `src/public/pipeline.js` (sync message)
- Test: `src/event-groups.test.ts` or `src/breeze-sync.test.ts` (sync-driven cases)

**Interfaces:**
- Consumes: Tasks 1–2; `matchKey`; `syncBreeze` save transaction (dedupe `mergeDuplicates` runs first).
- Produces: `export async function autoGroup(c: PoolClient, today: string): Promise<{ joined: number; created: number }>`; `SyncReport.grouped: number` (events that joined a group this run).

`autoGroup`: candidates are non-archived events with `group_id IS NULL`, `NOT group_excluded`, `source = 'breeze'`, and no series link (exclude events having a `breeze_links` row with `breeze_instance_id IS NULL`). For each candidate (ordered by `start_date`, `created_at`): if `groupForName(name)` → `joinGroup(..., "name")`. Remaining candidates bucketed by `matchKey(name)`: a bucket with ≥2 events on ≥2 distinct dates → `createGroup(name of its oldest event)` and join all. Runs in `syncBreeze`'s save transaction after the clusters are saved, followed by `refreshGroupDueDates(c, null, today)`.

Dedupe: add `OR e.group_source = 'hand' OR e.group_excluded` to `TOUCHED` in `breeze-dedupe.ts`.

Sync message: append "Grouped N events." when `grouped > 0` (same pattern as the merge sentence).

- [ ] **Step 1: Failing tests** (fake Breeze feed as in `breeze-sync.test.ts`; calendar rule with an ig-feed graphic, daysBefore 10):
  - `same-name events on different dates form one group with one graphic` — three instances of "Men's Breakfast" with different series ids on 12-05, 01-09, 02-13 → 3 events, all same `group_id`, 1 group graphic, 0 event graphics, `report.grouped` = 3.
  - `a new date joins the existing group with no new graphic` — next sync adds 03-12 → 4 events in group, still 1 group graphic.
  - `a past and an upcoming date group; the graphic is due before the upcoming one` — today 12-01; events 11-07 (made earlier) and 12-12 → group graphic due 12-02.
  - `an event taken out stays out after sync` — `takeOutOfGroup`, sync → still `group_id` null.
  - `a series-mode Breeze event is never grouped` — weekly series in mode series plus a one-off with the same name → series event `group_id` null.
  - `hand grouping counts as touched for the dedupe merge` — two same-name same-date events, one `addToGroup` by hand → after sync both still exist.
  - `dedupe runs before grouping` — copies on cal 10 and 20 on 12-05 plus one on 01-09 → 2 events, one group.
- [ ] **Step 2: Run, verify fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Full suite passes.**
- [ ] **Step 5: Commit** `feat(groups): Breeze events with the same name group automatically`

---

### Task 4: Gaps, reminders, Claude Desktop, drafting, posts

**Files:**
- Modify: `src/pipeline/rules.ts` (GapMedia), `src/pipeline/repo.ts` (`dashboardGaps`, `listMedia` filters, `getContent`), `src/pipeline/digest.ts`, `src/mcp.ts`, `src/pipeline/caption.ts` (`resolveForDraft`), `src/pipeline/planning.ts`, Metricool send media (`src/metricool-media.ts` / its caller in `src/routes/metricool.ts`)
- Test: existing test files for each (`src/rules.test.ts` or wherever `computeGaps` is tested, `src/digest.test.ts`, `src/caption*.test.ts`, `src/metricool-media.test.ts`)

**Interfaces:**
- Consumes: Task 1 MediaRow `groupId`/`groupName`.
- Produces: `GapMedia.onGroup: boolean`, `GapMedia.groupLive: boolean` (group has a non-archived event dated ≥ today); a group graphic is alive iff `groupLive`.

Behaviour:
- Group graphics appear in `overdue-media` and `due-soon-media` like event graphics. Dashboard and digest name them with the group name and link to `#group/<id>`.
- `listMedia({ eventId })` also returns the event's group's graphics (so the event page and Claude see them); add `groupId` filter.
- MCP `list_events` includes `groupId`, `groupName`; `list_media` includes `groupId`, `groupName`.
- Caption drafting and series planning context: group `details`, then a blank line, then the event's own `notes` (either may be empty; no stray blank lines).
- A post of a grouped event: its detail (`getContent`) lists the group's graphics after its own media, marked as from the group; "Send to Metricool" uses the group graphics' files when the post has no file of its own.

- [ ] **Step 1: Failing tests:**
  - `a group graphic past due shows as overdue while the group has an upcoming event` (pure `computeGaps`) and `…not once every event is archived`.
  - digest test: an overdue group graphic appears with the group name.
  - `resolveForDraft uses group details then event notes` — context equals `"Shared details\n\nEvent notes"`; with empty event notes equals `"Shared details"`.
  - `listMedia for an event includes its group's graphics`.
  - Metricool media test: a post with no file of its own on a grouped event gets the group graphic's file.
- [ ] **Step 2: Run, verify fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Full suite passes.**
- [ ] **Step 5: Commit** `feat(groups): group graphics in reminders, Claude and drafting`

---

### Task 5: Routes and screens

**Files:**
- Modify: `src/routes/pipeline.ts` (new routes), `src/public/pipeline.js`, its CSS if separate
- Test: `src/breeze-routes.test.ts` or a new `src/group-routes.test.ts` (route-level)

**Interfaces:**
- Consumes: Tasks 1–2 functions.
- Produces routes: `GET /api/pipeline/groups`, `GET /api/pipeline/groups/:id`, `PATCH /api/pipeline/groups/:id` (`{ name?, details?, dateTweak? }` — dateTweak calls `setDateTweak`), `POST /api/pipeline/groups/:id/names` (`{ name }`), `POST /api/pipeline/groups/:id/media` (same body as event media), `POST /api/pipeline/events/:id/group` (`{ groupId }` or `{ newName }`), `DELETE /api/pipeline/events/:id/group`. All return `{ ok, ... }` / `{ ok: false, error }` like existing routes; `today` from the same local-date helper the other routes use.

Screens:
- `#group/<id>`: name (editable), extra names (add), dates list linking `#event/<id>` each with "Take out", shared details editor (same control as event notes), shared graphics (same graphic editing as the event page's Graphics section), switch "Update the date on each graphic" with one line of help.
- Event page: when grouped, a "Part of <group>" block with link, the group details and graphics read-only above the event's own, and "Take out of group"; when not grouped, "Add to a group" (pick from `GET /groups` or type a new name).
- Events list: grouped events show the group name; clicking it opens the group (keep it to that; no expand/collapse).

- [ ] **Step 1: Failing route tests:** create/get/patch a group; `POST /events/:id/group` with `newName` → event grouped; a name clash returns `ok: false` with the plain message; `DELETE /events/:id/group` → excluded; `PATCH dateTweak: true` creates date tasks.
- [ ] **Step 2: Run, verify fail.**
- [ ] **Step 3: Implement** routes and screens.
- [ ] **Step 4: Full suite passes.**
- [ ] **Step 5: Commit** `feat(groups): group page and grouping on the event page`

---

### Task 6: Browser check and deploy notes

**Files:**
- Modify: `docs/superpowers/specs/2026-11-30-event-groups-design.md` (Deploy notes)

- [ ] **Step 1:** Build, copy `src/public` to `dist/public`, run the app against a scratch DB with a fake Breeze (as the dedupe browser check did): three same-name events on different dates with a graphic rule → Sync now says "Grouped 3 events."; the group page shows one graphic and the three dates; editing details shows on each event page; the switch adds date tasks; "Take out of group" on one event, sync again → it stays out; the dashboard lists an overdue group graphic linking to the group.
- [ ] **Step 2:** Deploy notes: the Sync now message mentions grouping; taking an event out doesn't bring back the graphic task it gave up (add one on the event if needed).
- [ ] **Step 3:** Full suite passes.
- [ ] **Step 4: Commit** `docs: event groups deploy notes`
