# Breeze → PCO Bridge, Part 2 (people sync) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A People section in `apps/pco-bridge` that keeps Planning Center People in step with Breeze every 15 minutes: people, mapped profile fields, membership, emails/phones/addresses and households, Breeze always winning.

**Architecture:** A *people run* reads every Breeze person (all pages, or nothing is written), turns each into a **desired PCO state** through the user's field mapping (pure), diffs it against the **last state sent** for that person (pure) into a list of write operations, holds anything the safety stop flags, and applies the rest through a PCO write client, recording the new sent state after each person so an interrupted run resumes without re-sending. Linking Breeze people to existing PCO people (first run) is a separate pure matcher; nothing is written until the user presses **Start syncing**.

**Tech Stack:** same as Part 1 — TypeScript (commonjs, strict), Fastify 5, `pg`, `node:test`, plain HTML/JS with `shared/ui`.

**Spec:** `docs/superpowers/specs/2026-12-02-breeze-to-pco-bridge-design.md`, **Part 2 — People sync**. Part 1 code (`apps/pco-bridge/src/*`) is the base: reuse `breeze.ts`'s `get()` error rules, `pco.ts`'s paging/429 handling, `settings.ts`, `store.ts` patterns, `testutil.ts`.

## Global Constraints

- Breeze is read-only (GET). PCO People is the **only** thing written; Calendar/Registrations stay read-only.
- Never delete a PCO person. Archived/missing in Breeze → PCO `status: "inactive"`; back in Breeze → `"active"`.
- **Nothing is written to PCO until `people_syncing` = `"on"`**, set only by the user's **Start syncing** button.
- Incomplete Breeze read (any page error, unexpected shape, unreadable row) → the run writes nothing.
- Remove only multi-value entries (emails/phones/addresses) the helper sent or that matched Breeze when linked; never PCO-only ones. Never remove a PCO-only household member.
- Safety stop: flagged = any name change, any person set inactive; whole-run hold when a run would change **> 50** people or set **> 10** inactive. Settings `people_hold_people` (default 50), `people_hold_inactive` (default 10).
- Run every **15 minutes** + **Sync now**; one people run at a time (own busy flag, separate from Part 1's check).
- Breeze ≈ 20 requests/minute → ≥ 3.5 s between Breeze calls. PCO ≈ 100 / 20 s → honour 429 + `Retry-After` (reuse Part 1's rule: give up after 5 consecutive 429s, leaving the rest for the next run).
- Secrets never in routes, logs or errors (Part 1 rules). People data never in fixtures: Task 1 records **shapes only**.
- Live PCO testing only on one throwaway person/household named **`ZZ Test Bridge`**, deleted afterwards; never real people.
- Tests: same command as Part 1 (`TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/pcobridge …  npm test` in `apps/pco-bridge`). Add new tables to `testutil.ts`'s `TABLES`.

## Review Focus

- **Breeze returns a short page in the middle of a read** (e.g. a timeout trimmed to fewer rows) — must not read as "the rest were archived" and mass-inactivate. Task 2 test `a failed later page fails the whole read`; Task 8 test `a read with far fewer people than last time holds the run`.
- **An email that exists in PCO only (Church Center login)** — must survive every sync, including after the Breeze person's own email changes. Task 5 test `PCO-only email is never removed`.
- **Two Breeze people in one family sharing one email** (common for couples) — matching must not treat the shared email as a unique key. Task 6 test `shared family email alone is not a match`.
- **A run interrupted half-way (429s, crash)** — the next run continues and does not repeat writes already made. Task 8 test `resumes without re-sending`.
- **A mapping edit that touches every person** (e.g. mapping a new custom field) — goes to "Waiting for your OK" as a whole-run hold, not 600 writes. Task 8 test `mapping change over threshold holds the run`.

---

### Task 1: People probe and write check (needs the user)

**Files:**
- Create: `apps/pco-bridge/src/probe-people.ts`, `apps/pco-bridge/src/shape.ts`, `apps/pco-bridge/src/shape.test.ts`, `apps/pco-bridge/src/fixtures/people-*.json`
- Modify: spec — add "Probe findings (Part 2)".

**Interfaces:**
- Produces: `shapeOf(v: unknown): unknown` — replaces every string with a format tag (`"<email>"`, `"<phone>"`, `"<date YYYY-MM-DD>"`, `"<digits:N>"`, `"<text:N>"`), keeps keys, booleans, nulls, array structure (first 3 items only). Fixtures are `shapeOf` outputs, so they contain **no personal data**.
- Fixtures: `people-breeze-profile.json` (`/api/profile` field definitions — field names/types/options are org config, not personal: keep them **unshaped**), `people-breeze-list.json` (shape of `/api/people?details=1&limit=3`), `people-breeze-family.json` (shape of one person with family), `people-pco-person.json` (shape of `/people/v2/people?include=emails,phone_numbers,addresses,field_data,households&per_page=3`), `people-pco-field-definitions.json` (unshaped), `people-pco-writecheck.json` (results of the write check, no personal data).

- [ ] **Step 1: Failing test** `shape.test.ts`: `shapeOf hides values but keeps structure` — `shapeOf({ first_name: "Mary", email: "m@x.org", phone: "(616) 555-1234", birthdate: "1960-04-02", id: "12345", tags: ["a","b","c","d"], active: true, x: null })` deep-equals `{ first_name: "<text:4>", email: "<email>", phone: "<phone>", birthdate: "<date YYYY-MM-DD>", id: "<digits:5>", tags: ["<text:1>","<text:1>","<text:1>"], active: true, x: null }`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement `shape.ts`. **Step 4:** Run — PASS.
- [ ] **Step 5:** Write `probe-people.ts` (env: `BREEZE_SUBDOMAIN`, `BREEZE_API_KEY`, `PCO_APP_ID`, `PCO_SECRET`; flag `--write-check`). Read-only part: the fixtures above, plus a **count-only** summary printed to the terminal (number of Breeze people via paging `limit=500`; how many PCO people have `remote_id` set; for each PCO custom FieldDefinition, how many people have a value that is all digits — to find where the import put the Breeze id). Write-check part (only with `--write-check`), each step recorded as `{step, status, acceptedAttributes}`:
  1. `POST /people/v2/people` `{first_name:"ZZ Test", last_name:"Bridge"}`; 2. `PATCH` it with `remote_id`, `membership`, `status:"inactive"` then `"active"`, `birthdate`, `gender`, `nickname` — one attribute per request so each is recorded separately; 3. `POST …/emails`, `PATCH`, `DELETE`; same for `phone_numbers`, `addresses`; 4. `POST /people/v2/people/{id}/field_data` for one text custom field (id from FieldDefinitions); 5. `POST /people/v2/households` with the test person as member + primary contact, then `DELETE` it; 6. `DELETE` the test person. Always attempt step 6 in a `finally`.
- [ ] **Step 6: Ask the user** (1) to check PCO People → Workflows / Lists for automations that fire on new or changed people, and tell you; (2) to run the probe read-only, then with `--write-check`, in their own terminal (keys stay out of the conversation); (3) to confirm afterwards that no "ZZ Test Bridge" person remains in PCO.
- [ ] **Step 7:** Record "Probe findings (Part 2)" in the spec: Breeze person JSON keys for id, names, archived/status, family id + role, details keyed by field id; which profile field types hold emails/phones/addresses and their sub-keys; PCO: which attributes the write check accepted (`remote_id`, `membership`, `status`, others), where the Breeze id lives (remote_id or which FieldDefinition), PCO membership values in use, gender/marital/grade representation, whether `inactive` needs an `inactive_reason`. **Gate:** if `membership` is not writable, membership maps to a custom field (spec) — record it; if neither `remote_id` nor any custom field holds Breeze ids, stop and tell the user (first-run matching depends on it).
- [ ] **Step 8: Commit** `chore(pco-bridge): people probe, shapes and write-check findings`.

---

### Task 2: Schema and Breeze people reader

**Files:**
- Create: `apps/pco-bridge/src/people/types.ts`, `people/breeze-people.ts`, `people/breeze-people.test.ts`
- Modify: `apps/pco-bridge/src/schema.ts`, `testutil.ts` (`TABLES`)

**Interfaces:**
- Produces (`people/types.ts`):
  ```ts
  export interface Email { address: string; primary: boolean }
  export interface Phone { number: string; kind: string; primary: boolean }      // kind: "mobile" | "home" | "work" | "other"
  export interface Address { street: string; city: string; state: string; zip: string; kind: string; primary: boolean }
  export interface BreezePerson {
    breezeId: string; firstName: string; lastName: string;
    familyId: string | null; familyRole: "head" | "spouse" | "child" | "other" | null;
    fields: Record<string, string>;                 // breeze field id -> display value (pick-lists: the option text)
    emails: Email[]; phones: Phone[]; addresses: Address[];
  }
  export interface BreezeField { id: string; name: string; type: string; options: string[] }
  ```
- Produces (`people/breeze-people.ts`): `listPeople(cfg: BreezeCfg, deps: { fetchFn?; sleep? }): Promise<BreezePerson[]>` (pages `limit=500&offset=k&details=1`, ≥ 3.5 s apart, stops on a short page); `getPerson(cfg, breezeId, deps): Promise<BreezePerson | null>`; `listProfileFields(cfg, deps): Promise<BreezeField[]>`. Field keys per Task 1 findings.
- Schema (all later tasks use these names):
  ```sql
  person_links(breeze_id text PK, pco_id text UNIQUE NOT NULL, linked_at timestamptz NOT NULL DEFAULT now(),
               sent jsonb NOT NULL, missing_since timestamptz)         -- sent: SentState (Task 5)
  person_review(breeze_id text PK, kind text NOT NULL CHECK (kind IN ('candidates','breeze_only')),
                candidates jsonb NOT NULL DEFAULT '[]', decided text)  -- decided: null | 'skip'
  people_snapshot(breeze_id text PK, data jsonb NOT NULL)            -- last complete Breeze read (for counts and re-checks)
  field_map(breeze_field_id text PK, breeze_name text NOT NULL, target text NOT NULL DEFAULT 'skip')
  value_map(breeze_field_id text, breeze_value text, pco_value text NOT NULL, PRIMARY KEY (breeze_field_id, breeze_value))
  people_held(breeze_id text PK, reason text NOT NULL, ops jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())
  people_changes(id bigserial PK, at timestamptz NOT NULL DEFAULT now(), breeze_id text NOT NULL, name text NOT NULL,
                 what text NOT NULL, from_value text, to_value text)
  people_errors(breeze_id text PK, at timestamptz NOT NULL DEFAULT now(), message text NOT NULL)
  people_runs(id bigserial PK, started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, ok boolean,
              error text NOT NULL DEFAULT '', read_count integer, changed integer, held integer, held_all boolean NOT NULL DEFAULT false)
  family_links(breeze_family_id text PK, pco_household_id text NOT NULL, sent_members jsonb NOT NULL DEFAULT '[]', sent_primary text)
  ```
  `target` values: `skip`, `attr:<pco attribute>`, `custom:<FieldDefinition id>`, `membership`, `emails`, `phones`, `addresses`.

- [ ] **Step 1: Failing tests** (fake fetch serving data built from `people-breeze-list.json`'s **shape** with invented values): `listPeople reads all pages` (2 pages of 500 + 1 of 3 → 1003 people, 3 requests, sleeps between); `a failed later page fails the whole read` (page 2 → 500 ⇒ rejects); `a non-array page fails`; `a person without an id fails`; `emails, phones and addresses come out normalised` (exact values per Task 1 key names); `listProfileFields parses the fixture` (unshaped fixture ⇒ known count/first field).
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): people schema and Breeze people reader`.

---

### Task 3: PCO people client (read + write)

**Files:**
- Create: `apps/pco-bridge/src/people/pco-people.ts`, `people/pco-people.test.ts`
- Modify: `apps/pco-bridge/src/pco.ts` — export a `request(cfg, method, url, body, deps)` built from `getAll`'s auth/429/error rules, and have `getAll` use it (behaviour unchanged; Part 1 tests must stay green).

**Interfaces:**
- Produces:
  ```ts
  export interface PcoPerson { id: string; firstName: string; lastName: string; remoteId: string | null; status: string;
    membership: string | null; breezeIdField: string | null;   // value from the custom field Task 1 found, if that's where it lives
    emails: Array<Email & { id: string }>; phones: Array<Phone & { id: string }>; addresses: Array<Address & { id: string }>;
    householdIds: string[] }
  export function listPcoPeople(cfg: PcoCfg, deps?: PcoDeps): Promise<PcoPerson[]>
  export function listFieldDefinitions(cfg, deps?): Promise<Array<{ id: string; name: string; dataType: string; options: string[] }>>
  export function listMembershipTypes(cfg, deps?): Promise<string[]>      // per Task 1 (endpoint or distinct values)
  // Writes: each returns the created id where there is one; errors name the status and PCO's error title only.
  export function createPerson(cfg, attrs: Record<string, unknown>, deps?): Promise<string>
  export function patchPerson(cfg, id: string, attrs: Record<string, unknown>, deps?): Promise<void>
  export function addSub(cfg, personId: string, kind: "emails" | "phone_numbers" | "addresses", attrs: Record<string, unknown>, deps?): Promise<string>
  export function patchSub(cfg, personId: string, kind, subId: string, attrs, deps?): Promise<void>
  export function deleteSub(cfg, personId: string, kind, subId: string, deps?): Promise<void>
  export function setFieldDatum(cfg, personId: string, fieldDefinitionId: string, value: string, deps?): Promise<void>
  export function createHousehold(cfg, name: string, memberIds: string[], primaryId: string, deps?): Promise<string>
  export function addHouseholdMember(cfg, householdId: string, personId: string, deps?): Promise<void>
  export function removeHouseholdMember(cfg, householdId: string, personId: string, deps?): Promise<void>
  export function setHouseholdPrimary(cfg, householdId: string, personId: string, deps?): Promise<void>
  ```
  JSON:API bodies `{ data: { type, attributes, relationships? } }`; attribute names per Task 1's write check.

- [ ] **Step 1: Failing tests:** `listPcoPeople maps the shaped fixture` (inject invented values into the fixture shape); `patchPerson sends PATCH with a JSON:API body`; `write errors name status and PCO's title, never the secret` (422 with `{errors:[{title:"Invalid"}]}` ⇒ message `Planning Center refused (422): Invalid`); `writes wait on 429`; `Part 1 pco tests still pass` (run whole suite).
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS (whole suite).
- [ ] **Step 5: Commit** `feat(pco-bridge): PCO people client`.

---

### Task 4: Mapping → desired PCO state (pure)

**Files:**
- Create: `apps/pco-bridge/src/people/mapping.ts`, `people/mapping.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface FieldMap { breezeFieldId: string; breezeName: string; target: string }
  export type ValueMap = Map<string, Map<string, string>>;   // breezeFieldId -> breezeValue -> pcoValue
  export interface Desired {
    attrs: Record<string, string | null>;     // always: first_name, last_name, status ('active'), remote_id (if writable per Task 1)
    custom: Record<string, string>;           // FieldDefinition id -> value
    emails: Email[]; phones: Phone[]; addresses: Address[];
    warnings: string[];                       // e.g. 'Gender "M." has no PCO value mapped'
  }
  export function defaultFieldMap(fields: BreezeField[]): FieldMap[]   // obvious ones only (see below); everything else 'skip'
  export function desiredFor(p: BreezePerson, maps: FieldMap[], values: ValueMap): Desired
  ```
- Defaults: name parts always; Breeze email/phone/address field types → `emails`/`phones`/`addresses`; fields named (case-insensitive) `Birthdate`/`Birthday` → `attr:birthdate`, `Anniversary` → `attr:anniversary`, `Gender` → `attr:gender`, `Grade` → `attr:grade`, `Nickname` → `attr:nickname`, `Marital Status` → `attr:marital_status` (attribute names per Task 1), `Status`/`Member Status` → `membership`. **No `custom:` target is ever defaulted.**
- Pick-list values (any target whose Breeze field has `options`, and `membership`) go through `values`; an unmapped value **omits** that key from `attrs`/`custom` (PCO left unchanged) and adds a warning. Dates are normalised to `YYYY-MM-DD`; an unparseable date is omitted with a warning.

- [ ] **Step 1: Failing tests:** `defaults map the obvious fields and no custom ones`; `pick-list value maps through value_map`; `unmapped pick-list value is left out with a warning`; `membership maps through value_map`; `skip fields contribute nothing`; `dates normalise from Breeze's format` (format per Task 1, e.g. `"4/2/1960"` → `"1960-04-02"`); `emails/phones/addresses pass through with primary flags`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): people field mapping`.

---

### Task 5: Diff → operations (pure)

**Files:**
- Create: `apps/pco-bridge/src/people/diff.ts`, `people/diff.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** What the helper last wrote (or found matching at link time) for one person. Multi-values carry PCO ids. */
  export interface SentState {
    attrs: Record<string, string | null>; custom: Record<string, string>;
    emails: Array<Email & { id: string }>; phones: Array<Phone & { id: string }>; addresses: Array<Address & { id: string }>;
  }
  export type Op =
    | { kind: "patch"; attrs: Record<string, string | null> }
    | { kind: "custom"; fieldId: string; value: string }
    | { kind: "add"; sub: "emails" | "phone_numbers" | "addresses"; value: Email | Phone | Address }
    | { kind: "update"; sub: "emails" | "phone_numbers" | "addresses"; id: string; value: Email | Phone | Address }
    | { kind: "remove"; sub: "emails" | "phone_numbers" | "addresses"; id: string };
  export function diff(sent: SentState, want: Desired): Op[]
  export function sentAtLink(pco: PcoPerson, want: Desired): SentState
  export function applyOk(sent: SentState, op: Op, newId?: string): SentState   // the SentState after one op succeeded
  ```
- `sentAtLink`: `attrs`/`custom` = PCO's current values for the keys `want` has; multi-values = **only PCO entries equal to a wanted entry** (email: case-insensitive address; phone: digits only; address: normalised street+zip). So PCO-only entries are never in `sent`, and `diff` can never remove them.
- `diff`: one `patch` op with every changed attr; one `custom` per changed custom field; multi-values matched by the same keys — wanted-but-not-sent → `add`; sent with changed primary/kind → `update`; sent-but-no-longer-wanted → `remove`.

- [ ] **Step 1: Failing tests:** `no change, no ops`; `changed attrs are one patch`; `PCO-only email is never removed` (PCO has `login@x.org` not in Breeze; link, then Breeze changes its own email: ops = add new + remove old-Breeze-one only, never `login@x.org`); `email case changes are not a change`; `phone matched by digits`; `primary moves with Breeze` (update ops); `applyOk records the new id after add`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): people diff`.

---

### Task 6: Matching people (pure)

**Files:**
- Create: `apps/pco-bridge/src/people/match-people.ts`, `people/match-people.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PeopleMatch {
    links: Array<{ breezeId: string; pcoId: string; how: "breeze-id" | "name+contact" }>;
    candidates: Array<{ breezeId: string; pcoIds: string[] }>;   // -> person_review kind 'candidates'
    breezeOnly: string[];                                          // -> person_review kind 'breeze_only' (before syncing) or create (after)
    pcoOnlyCount: number;                                          // shown as info; never touched
  }
  export function matchPeople(breeze: BreezePerson[], pco: PcoPerson[], linkedBreeze: Set<string>, linkedPco: Set<string>): PeopleMatch
  ```
- Order: (1) Breeze id equals PCO `remoteId` or `breezeIdField` (whichever Task 1 found) and unique on both sides → link. (2) For the rest: normalised full name equal **and** (an email equal **or** a phone equal by digits), with exactly one PCO candidate that is also matched by only this Breeze person → link. A contact value shared by more than one Breeze person (a family email) does not count as evidence. (3) Anyone with a PCO person of the same normalised last name and (same first name or any shared contact) → `candidates`. (4) Otherwise `breezeOnly`.

- [ ] **Step 1: Failing tests:** `links on the stored Breeze id`; `duplicate stored ids on the PCO side are not linked` (both → candidates); `links on name plus email`; `shared family email alone is not a match` (Mary & John Smith share `smiths@x.org`; PCO has Mary only: Mary links only if name matches; John is not linked to Mary); `nickname vs first name goes to candidates` (Jon/Jonathan Smith with same email); `already linked people are skipped`; `pcoOnlyCount counts unlinked PCO people`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): people matching`.

---

### Task 7: Safety classification (pure)

**Files:**
- Create: `apps/pco-bridge/src/people/safety.ts`, `people/safety.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface Planned { breezeId: string; name: string; ops: Op[]; create: boolean }
  export function flagReason(p: Planned, sent: SentState | null): string | null   // "name change" | "set inactive" | null
  export function holdWholeRun(planned: Planned[], limits: { people: number; inactive: number }): string | null
  ```
- `flagReason`: `patch` op changing `first_name` or `last_name` from a non-empty sent value → `"name change"`; `patch` setting `status` to `"inactive"` → `"set inactive"`. Creates are never flagged individually.
- `holdWholeRun`: count of planned with ≥ 1 op (creates included) `> people` → `"<n> people would change at once"`; count setting inactive `> inactive` → `"<n> people would be set inactive at once"`.

- [ ] **Step 1: Failing tests:** `name change is flagged`; `filling an empty name is not`; `set inactive is flagged`; `51 changes holds the run, 50 doesn't`; `11 inactive holds the run`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): people safety stop`.

---

### Task 8: The people run

**Files:**
- Create: `apps/pco-bridge/src/people/run-people.ts`, `people/run-people.test.ts`
- Modify: `testutil.ts` — a `peopleWorld` fake (Breeze people pages, PCO people, and a write log that assigns ids)

**Interfaces:**
- Consumes: Tasks 2–7.
- Produces: `runPeople(db: Pool, deps?: RunDeps): Promise<{ ok: boolean; error: string; changed: number; held: number; heldAll: boolean }>`; `isPeopleRunning(): boolean`; `approveHeld(db, breezeId, deps?)`; `discardHeld(db, breezeId)`; `approveRun(db)` (clears `held_all` so the next run applies); `resolveReview(db, breezeId, action: { same: string } | { create: true } | { skip: true }, deps?)`.

Behaviour, in order:
1. Insert a `people_runs` row; refuse if a run is going (`"A people sync is already running"`), if config is missing, or if Part 2 settings are missing.
2. Read **all** Breeze people (Task 2) — any failure ⇒ finish not-ok, write nothing. **Shrink guard:** if `people_snapshot` has rows and the read has fewer than 90 % of them ⇒ finish not-ok with `"Breeze returned far fewer people than last time (<n> vs <m>) — nothing was changed"`.
3. Replace `people_snapshot`.
4. **Linking** (only for Breeze people with no `person_links` row and no decided review): if any exist, read PCO people (Task 3) and `matchPeople`. Links → insert `person_links` with `sent = sentAtLink(pco, desiredFor(...))`. Candidates → upsert `person_review` (`candidates`). Breeze-only → before syncing: `person_review` (`breeze_only`); after syncing: create in PCO (step 6) unless already in review.
5. If `people_syncing` ≠ `"on"`: finish ok with `changed: 0`. **Nothing below runs.**
6. Plan: for each linked person present in Breeze, `diff(sent, desiredFor(...))`; for each linked person **missing** from the read, a `patch {status:"inactive"}` (set `missing_since`); a person back in Breeze with sent `status:"inactive"` gets `status:"active"`. Breeze-only after syncing → `create` planned, **except** people whose membership-mapped Breeze field value is in setting `people_skip_statuses` (JSON array of Breeze values, default `[]`; edited on the Membership mapping panel) — those are never created (spec "Who is synced").
7. `holdWholeRun` → if it returns a reason and the last `people_runs` row wasn't approved for it: store every planned person in `people_held` with that reason, set `held_all`, finish ok. Otherwise per person: `flagReason` ⇒ `people_held` (skip writing); else apply ops in order via Task 3; after **each successful op** update `person_links.sent` with `applyOk` (so a crash/429 mid-person resumes cleanly), and log a `people_changes` row (`what` = field/sub name, from/to). On an op error: record `people_errors`, stop that person, continue with others. Creates: `createPerson` with desired attrs, then the add/custom ops, then insert `person_links`.
8. Finish with counts.

`approveHeld(breezeId)`: re-read that person from Breeze (`getPerson`), recompute ops against current `sent`, apply them, delete the held row. `resolveReview`: `same` → link (as step 4) using that PCO person; `create` → create now if syncing, else mark for creation on Start; `skip` → `decided='skip'`.

- [ ] **Step 1: Failing tests:** `before Start syncing nothing is written` (write log empty, links and reviews filled); `links on stored Breeze id on the first run`; `after Start syncing only differences are written`; `a failed Breeze page writes nothing`; `a read with far fewer people than last time holds the run` (snapshot 100, read 80 ⇒ not ok, no writes); `missing person is held as set inactive`; `name change is held, others apply`; `mapping change over threshold holds the run` (60 people get a new custom value ⇒ `heldAll`, 0 writes; after `approveRun`, next run writes 60); `resumes without re-sending` (fake PCO 429s ×5 after 3 writes ⇒ run stops; next run's write log has no repeats of the first 3); `approveHeld re-reads Breeze before writing` (Breeze changed again ⇒ the newer value is written); `PCO-only email survives a full sync`; `review: Same person links; Skip is remembered`; `a skipped status is never created`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): people run`.

---

### Task 9: Households

**Files:**
- Create: `apps/pco-bridge/src/people/households.ts`, `people/households.test.ts`
- Modify: `people/run-people.ts` (call after person ops, same hold/resume rules)

**Interfaces:**
- Produces: `planHouseholds(people: BreezePerson[], links: Map<string, string /*pcoId*/>, families: Map<string, { householdId: string; sentMembers: string[]; sentPrimary: string | null }>): HouseholdOp[]` (pure) and `applyHouseholdOps(db, cfg, ops, deps)`.
  ```ts
  export type HouseholdOp =
    | { kind: "create"; familyId: string; name: string; memberPcoIds: string[]; primaryPcoId: string }
    | { kind: "add"; familyId: string; householdId: string; pcoId: string }
    | { kind: "remove"; familyId: string; householdId: string; pcoId: string }   // only ids in sentMembers
    | { kind: "primary"; familyId: string; householdId: string; pcoId: string };
  ```
- Only Breeze families with ≥ 2 **linked** members get a household. Name = head's last name + " Household" (PCO's convention). Primary = Breeze head (role `head`), else the first adult by Breeze order. `remove` only for PCO ids the helper added (`sent_members`) — PCO-only members are never removed. A person moving family = `remove` from the old (if sent) + `add` to the new.
- First link of an existing PCO household: if all linked members of a Breeze family already share exactly one PCO household, adopt it into `family_links` with `sent_members` = those linked members (no ops).

- [ ] **Step 1: Failing tests:** `new family of two creates one household with the head as primary`; `existing shared PCO household is adopted, no ops`; `moving a person removes and adds`; `PCO-only household member is never removed`; `single-member family gets no household`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement and wire into the run. **Step 4:** Run — PASS.
- [ ] **Step 5: Commit** `feat(pco-bridge): households`.

---

### Task 10: People routes and page

**Files:**
- Create: `apps/pco-bridge/src/routes/people.ts`, `apps/pco-bridge/src/people/people-status.ts`, `people/people-status.test.ts`, `routes-people.test.ts`
- Modify: `src/index.ts`, `src/public/{index.html,app.js,app.css}`

**Interfaces:**
- `peopleStatus(db): Promise<PeopleStatus>` = `{ syncing: boolean; lastRun; running; counts: { breeze, linked, pcoOnly }; needsLook: [{ breezeId, breeze: {name, emails, phones}, candidates: [{ pcoId, name, emails, phones, url }] }]; breezeOnly: [{ breezeId, name }]; held: [{ breezeId, name, reason, summary: string[] }]; heldAll: string | null; recent: people_changes last 50; errors; warnings: string[] }`. PCO person URL `https://people.planningcenteronline.com/people/AC<id>` (confirm format in Task 1).
- Routes: `GET /api/people/status`; `POST /api/people/sync` (409 when running); `POST /api/people/start` (sets `people_syncing=on`; refuses while any `person_review` is undecided — message `"Finish Needs a look first"`); `POST /api/people/pause`; `POST /api/people/review/:breezeId` `{same?: pcoId, create?: true, skip?: true}`; `POST /api/people/held/:breezeId/{approve,discard}`; `POST /api/people/held/approve-run`; `GET/PUT /api/people/fields` (live Breeze profile fields + PCO targets: built-ins, FieldDefinitions, `membership`); `GET/PUT /api/people/values/:breezeFieldId` (options ↔ PCO values; membership values from `listMembershipTypes`). Saving a mapping writes `field_map`/`value_map` only; the next run's diff naturally re-sends (and the whole-run hold catches big changes).
- Page: a **People** tab per the spec sketch — header line `People — last synced … (n changes)`, **Sync now**, `Syncing: on/off` with **Start syncing** / **Pause**; sections Needs a look (side-by-side, **Same person** / **Create new in PCO** / **Skip**), Waiting for your OK (per person **Approve** / **Discard**, and a whole-run banner with **Approve all**), Recent changes, Errors, Warnings; sub-panels **Field mapping** and **Membership mapping**. Before syncing is on, a banner: "Nothing is written to Planning Center until you press Start syncing."

- [ ] **Step 1: Failing tests:** `status before start shows review lists and syncing off`; `start refuses with undecided reviews`; `start then sync writes`; `sync 409 while running`; `fields PUT rejects unknown targets`; `status never includes keys`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement routes + page. **Step 4:** Run — PASS; browser-check the People tab against a fixture-backed preview (as Part 1 Task 11) and screenshot.
- [ ] **Step 5: Commit** `feat(pco-bridge): people page`.

---

### Task 11: Clock, deploy notes, live end-to-end on the test person

**Files:**
- Modify: `src/index.ts` (15-minute people clock: `setInterval(…, 15*60*1000).unref()`, first run 2 minutes after boot, own busy flag, log counts only), spec "Deploy notes (Part 2)".

- [ ] **Step 1:** Full suite + `docker build -f apps/pco-bridge/Dockerfile .` — PASS.
- [ ] **Step 2:** Deploy notes: PCO token must be able to write People (a personal access token acts as the user — they need People editor rights); back up the host DB (new tables only, but people data now flows); order: enter mapping → Check → review Needs a look → **Start syncing**; first synced run expectations (how many writes, held items); how to Pause.
- [ ] **Step 3: With the user**, a live end-to-end on a Breeze test person named `ZZ Test Bridge` (they create it in Breeze): sync links/creates it in PCO, change its email in Breeze → appears in PCO within one run, archive it in Breeze → held as "set inactive" → approve → inactive in PCO; then delete it in both systems.
- [ ] **Step 4: Commit** `docs(pco-bridge): people deploy notes`.
