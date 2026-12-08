# Grace Notes posts drafted from the website's issue — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Social Posts can draft a post from a Grace Notes issue on the church website (draft, scheduled or sent), read through a keyed route on the website's api.

**Architecture:** The website api (`GRMC-Online/apps/api`, Fastify) gets two bearer-guarded GET routes that list recent issues and return one issue's public edition as plain text, using the existing `renderEdition(issue, "public")`. Social Posts (`GRMCApps/apps/social-posts`) gets a small client module, a new drafting source kind `gracenotes`, two technical settings, and UI for both.

**Tech Stack:** GRMC-Online: TypeScript, Fastify, vitest, pnpm. Social Posts: TypeScript, Fastify, `pg`, `node --test`, plain-JS front end (`src/public/pipeline.js`).

**Spec:** `GRMCApps/docs/superpowers/specs/2026-12-08-grace-notes-from-website-design.md`

**Two repos.** Task 1 is in `/Users/mitchellpeck/WebstormProjects/GRMC-Online`; Tasks 2–4 are in `/Users/mitchellpeck/WebstormProjects/GRMCApps`. Work on a branch in a worktree in each (GRMC-Online's main has an unrelated uncommitted change to `apps/api/.env.example`: leave it alone). Read each repo's `CLAUDE.md` first.

## Global Constraints

- Only the **public edition** leaves the website: a section marked members-only never appears in a response.
- `SOCIAL_POSTS_SECRET` is 16+ characters. Unset: the routes answer 404. Wrong or missing bearer: 401. Compared with the existing `bearerMatches` (`apps/api/src/media/cron.ts`).
- Canceled issues are never listed. The list is the newest 12 by issue date.
- An unfinished issue still answers 200; a section with nothing in it is left out.
- The key and an issue's words are never logged, in either repo. Responses are never cached (`Cache-Control: no-store`).
- Social Posts cuts the text at 8,000 characters.
- No schema change in either repo.
- Test content is invented (no real names, prayer requests or addresses).
- Social Posts: the address and key are technical settings, changed only by a hub administrator, never sent back to the browser.
- Exact copy: source label **Grace Notes (church website)**; not-connected error **The church website isn't connected. Go to Settings.**; failed read **The church website answered {status}.**

## Review Focus

1. The issue is mid-edit: a linked section lacks its facts, or the cover has no photo. Expected: 200 with the rest of the text (Task 1 test).
2. The text carries email furniture (unsubscribe placeholder, "view in browser", footer address). Expected: none of it reaches Claude (Task 1 test).
3. The website is down, slow or answers HTML. Expected: one plain error in the source panel within 10 seconds, never a hang or a JSON parse stack (Task 2 test).
4. Two issues share an issue date (one canceled and restarted, or a failed one beside its retry). Expected: canceled is absent; of the rest the newest-changed is picked (Task 1 list order + Task 2 pick test).
5. The address is saved with a trailing slash or without `https://`. Expected: it still works, or the save says what's wrong (Task 3 test).

---

### Task 1: Website api — the keyed read

**Repo:** `GRMC-Online`

**Files:**
- Create: `apps/api/src/grace-notes/social-posts.ts`
- Modify: `apps/api/src/env.ts` (add `SOCIAL_POSTS_SECRET` beside `CRON_SECRET`, same preprocess and `min(16)`)
- Modify: `apps/api/src/app.ts` (register after `graceNotesCronRoutes`; add `socialPosts?: SocialPostsRouteOptions` to the app options)
- Modify: `apps/api/src/grace-notes/drafts.ts` (add `recentIssues`)
- Modify: `apps/api/.env.example`, `docs/platform-setup.md` (Grace Notes section: what the secret is for, a `curl` check)
- Test: `apps/api/test/grace-notes-social-posts.test.ts`

**Interfaces:**
- Produces (HTTP, consumed by Task 2):
  - `GET /social-posts/grace-notes` → `200 { issues: SiteIssue[] }`
  - `GET /social-posts/grace-notes/:id` → `200 { issue: SiteIssue & { text: string } }`, `404` for an unknown, malformed or canceled id
  - `SiteIssue = { id: string; title: string; issueDate: string /* YYYY-MM-DD */; status: "draft" | "scheduled" | "sending" | "sent" | "failed"; goesOutAt: string | null /* ISO; sentAt when sent, scheduledAt when scheduled */; url: string /* `${WEB_URL}/grace-notes` */ }`
- Produces (code):
  - `recentIssues(limit = 12): Promise<GraceNoteDraftSummary[]>` in `drafts.ts`: `status <> 'canceled'`, `order by issue_date desc, updated_at desc`.
  - `socialPostsRoutes(app: FastifyInstance, opts?: SocialPostsRouteOptions)` where `SocialPostsRouteOptions = { secret?: string | undefined; list?: () => Promise<GraceNoteDraftSummary[]>; get?: (id: string) => Promise<GraceNoteDraft | null>; text?: (issue: GraceNoteDraft) => Promise<string> }` (the last three replace the reads in tests, as the cron routes' `run` does).
  - `issueText(issue: GraceNoteDraft): Promise<string>`: `renderEdition(issue, "public", undefined, "send")`, then its `text` with the email's furniture removed (anything before the first section and from the footer on; no `UNSUBSCRIBE_PLACEHOLDER`).

- [ ] **Step 1: Write the failing tests** in `apps/api/test/grace-notes-social-posts.test.ts`. Build the app the way `events-cron.test.ts` does, passing `socialPosts` options. Cases:

```ts
it("is off (404) without a secret", …)                        // opts.secret undefined → both routes 404
it("answers 401 to a missing or wrong bearer", …)             // no header, "Bearer wrong-secret-000000"
it("lists issues with when they go out", …)
// list stub returns a sent one (sentAt set), a scheduled one (scheduledAt set), a draft
// → goesOutAt is sentAt / scheduledAt / null; url ends "/grace-notes"; cache-control "no-store"
it("returns one issue's text", …)                             // get + text stubs → issue.text === "Coming up\nPotluck, Dec 13"
it("answers 404 to an unknown id and to a canceled issue", …) // get → null; get → { status: "canceled" }
```

Plus, against the real renderer (use `setGraceNotesSendDepsForTests` as `grace-notes-send.test.ts` does):

```ts
it("leaves members-only sections and email furniture out of the text", …)
// issue with a public text section "Potluck on the 13th" and a membersOnly section "Pray for Invented Person"
// → text contains "Potluck on the 13th"; not "Invented Person"; not UNSUBSCRIBE_PLACEHOLDER; not /unsubscribe/i
it("still answers for an unfinished issue", …)
// one section with words, one empty text section, one events section with no items → resolves, text has the words
```

- [ ] **Step 2: Run them, see them fail**

Run: `pnpm -F @grmc/api test -- grace-notes-social-posts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement** `recentIssues`, `issueText`, `socialPostsRoutes`, the env var and the registration. Guard exactly as `/cron/grace-notes` does. Set `Cache-Control: no-store` on both. On a render error for one issue, log `{ err }` only (no title, no words) and answer 503.

- [ ] **Step 4: Run the tests and the route list**

Run: `pnpm -F @grmc/api test -- grace-notes-social-posts cron-schedules && pnpm -F @grmc/api typecheck && pnpm -F @grmc/api lint`
Expected: PASS. (If `cron-schedules.test.ts` lists every registered route, add the two there as not-cron.)

- [ ] **Step 5: Docs and commit**

```bash
git add apps/api docs/platform-setup.md
git commit -m "feat(api): Social Posts can read Grace Notes issues with a key"
```

---

### Task 2: Social Posts — the website client

**Repo:** `GRMCApps` (`apps/social-posts`)

**Files:**
- Create: `src/site-issues.ts`
- Test: `src/site-issues.test.ts`

**Interfaces:**
- Consumes: Task 1's routes and `SiteIssue`. Settings keys `site_api_url`, `site_api_key` (written by Task 3; read here with `getSetting`).
- Produces:
  - `interface SiteIssue { id: string; title: string; issueDate: string; status: string; goesOutAt: string | null; url: string; isDraft: boolean; dateLine: string }`
  - `type FetchFn = typeof fetch`
  - `cleanApiUrl(raw: string): string` — trims, adds `https://` when no scheme, drops trailing slashes; `""` for empty; throws `Error("That isn't a web address.")` when it can't be parsed or isn't http(s).
  - `siteDateLine(i: { issueDate: string; status: string; goesOutAt: string | null }, tz?: string): string` — `"Issue Dec 9, 2026 · draft"`, `"… · scheduled to send Dec 9, 2026"`, `"… · sent Dec 9, 2026"`; `failed` reads as `draft`. Use `formatMonthDayYear` from `./dates`.
  - `pickSiteIssue(issues: SiteIssue[], postDate: string | null): SiteIssue | null` — `issues` newest first; the first whose `issueDate` is on or before `cutoffDate("followingSunday", postDate)`; else `issues[0]`; `null` when empty. (`cutoffDate` moves here from `pipeline/sources.ts` if importing it would make a cycle; otherwise import it.)
  - `listSiteIssues(pool: Pool, fetchFn?: FetchFn): Promise<SiteIssue[]>`
  - `getSiteIssueText(pool: Pool, id: string, fetchFn?: FetchFn): Promise<{ issue: SiteIssue; text: string }>` — text cut at 8,000.
  - `isDraft` is true for `draft` and `failed` only (matching `isDraftStatus` in `mailchimp.ts`, where a scheduled campaign isn't a draft).

- [ ] **Step 1: Write the failing tests** (`node:test`, a stub `fetchFn`, and a stub pool or the pattern the other tests use for settings):

```ts
test("an address is tidied", () => {
  assert.equal(cleanApiUrl(" api.grmc.app/ "), "https://api.grmc.app");
  assert.equal(cleanApiUrl("https://api.grmc.app///"), "https://api.grmc.app");
  assert.equal(cleanApiUrl(""), "");
  assert.throws(() => cleanApiUrl("ftp://x"), /isn't a web address/);
});
test("one honest date line", () => {
  assert.equal(siteDateLine({ issueDate: "2026-12-09", status: "draft", goesOutAt: null }), "Issue Dec 9, 2026 · draft");
  assert.equal(siteDateLine({ issueDate: "2026-12-09", status: "scheduled", goesOutAt: "2026-12-09T23:00:00Z" }), "Issue Dec 9, 2026 · scheduled to send Dec 9, 2026");
  assert.equal(siteDateLine({ issueDate: "2026-12-02", status: "sent", goesOutAt: "2026-12-02T23:00:00Z" }), "Issue Dec 2, 2026 · sent Dec 2, 2026");
});
test("the issue for a post's week", () => {
  // newest first: Dec 16 (draft), Dec 9 (draft), Dec 9 (failed, older), Dec 2 (sent)
  // post Wed Dec 9 → the first Dec 9; post Sat Dec 12 → Dec 9; post Dec 16 → Dec 16;
  // no date → Dec 16; post 2026-01-01 → Dec 16 (nothing old enough: newest); [] → null
});
test("not connected", …)   // no site_api_url or no site_api_key → rejects "The church website isn't connected. Go to Settings."
test("the key goes as a bearer, to the saved address", …) // stub sees `${url}/social-posts/grace-notes`, Authorization "Bearer <key>"
test("a refusal is shown as itself", …) // 401 → "The church website answered 401."; 404 on one issue → "That issue is gone from the church website."
test("an answer that isn't JSON, or no answer", …) // HTML body → "The church website answered 200, but not with an issue."; fetch throws/aborts → "The church website didn't answer."
test("text is cut at 8,000 characters", …)
```

- [ ] **Step 2: Run, see them fail**

Run (in `apps/social-posts`): `npm test`
Expected: FAIL to compile (`./site-issues` missing).

- [ ] **Step 3: Implement `src/site-issues.ts`.** Every request has a 10-second timeout (`AbortSignal.timeout(10000)`). Never include the key or the response body in an error message.

- [ ] **Step 4: Run the tests**

Run: `npm test`
Expected: PASS, all suites.

- [ ] **Step 5: Commit**

```bash
git add apps/social-posts/src/site-issues.ts apps/social-posts/src/site-issues.test.ts
git commit -m "feat(social-posts): read Grace Notes issues from the church website"
```

---

### Task 3: Social Posts — the source kind, its route and its settings

**Files:**
- Modify: `src/pipeline/drafting.ts` (`SOURCE_KINDS`, `SourceRef.kind`, `parseSource` message, `parseSourceRef` list)
- Modify: `src/pipeline/prompt.ts` (`SourceContent.kind`; wherever the prompt words a Mailchimp source, word `gracenotes` the same way, as "this week's Grace Notes")
- Modify: `src/pipeline/sources.ts` (`resolveSource`)
- Modify: `src/routes/pipeline.ts` (new route beside `/api/pipeline/sources/campaigns`)
- Modify: `src/settings.ts`, `src/routes/settings.ts`, `src/settings-access.ts`
- Test: `src/pipeline-drafting.test.ts`, `src/pipeline-sources.test.ts`, `src/settings-access.test.ts`, `src/settings.test.ts`, `src/pipeline-prompt.test.ts`

**Interfaces:**
- Consumes: Task 2's `listSiteIssues`, `getSiteIssueText`, `pickSiteIssue`, `cleanApiUrl`, `SiteIssue`.
- Produces:
  - Source kind `"gracenotes"` (config is just `{ kind: "gracenotes" }`; a stray `subjectContains`/`cutoff` is dropped). Ref kind `"gracenotes"` with `id`, `title`, `url`, `date`.
  - `resolveSource` returns `{ kind: "gracenotes", id, title, url, date: issueDate, dateLine, content: text, isDraft }`. A stored ref's `id` wins; otherwise `pickSiteIssue(await listSiteIssues(pool), postDate)`. No issues at all: throw `Error("The church website has no Grace Notes issues yet.")`. Place the branch after the `source.kind === "none"` line, like Mailchimp, so "don't use the event's source" still wins.
  - `GET /api/pipeline/sources/issues` → `{ ok: true, issues: SiteIssue[] }` (inside the same `guard`).
  - Settings fields: request `siteApiUrl` → key `site_api_url` (`"setup"`), request `siteApiKey` → key `site_api_key` (`"secret"`), both in `TECHNICAL_FIELDS`. View: `siteApiUrl: string`, `hasSiteApi: boolean` (both set). The save runs `cleanApiUrl` and answers its error; `normalized()` in `settings-access.ts` uses it too, so an unchanged address isn't counted as a change by a non-administrator.

- [ ] **Step 1: Write the failing tests**

```ts
// pipeline-drafting.test.ts
test("the website's Grace Notes is a source with no options", () => {
  assert.deepEqual(parseSource({ kind: "gracenotes", subjectContains: "x", cutoff: "latest" }), { ok: true, value: { kind: "gracenotes" } });
  assert.deepEqual(parseSourceRef({ kind: "gracenotes", id: "abc", title: "Grace Notes", date: "2026-12-09" }),
    { ok: true, value: { kind: "gracenotes", id: "abc", title: "Grace Notes", date: "2026-12-09" } });
  assert.equal(parseSourceRef({ kind: "gracenotes" }).ok, false, "needs an id");
});
// pipeline-sources.test.ts (resolveSource takes a fetch stub through a new last optional parameter, or the module's own test hook: pick one and use it in both tests)
test("a Grace Notes post drafts from that week's website issue", …) // post 2026-12-09 → the Dec 9 issue's text, isDraft true, dateLine "Issue Dec 9, 2026 · draft"
test("a picked issue wins over the week's", …)                       // ref { kind: "gracenotes", id: "dec2" } → fetches /…/dec2
test("'none' on the post still outranks a stored issue", …)          // source { kind: "none" }, ref gracenotes → null
// settings-access.test.ts
test("the website's address and key are technical", …)               // a non-administrator changing siteApiUrl or siteApiKey is refused with TECHNICAL_ONLY_ERROR; resending the saved address with a trailing slash is not a change
// settings.test.ts
test("the view never carries the website key", …)                    // hasSiteApi true, siteApiUrl shown, no key anywhere in the JSON
// pipeline-prompt.test.ts
test("a website issue is presented like a newsletter", …)            // prompt includes the issue title, its dateLine and its text
```

- [ ] **Step 2: Run, see them fail** — `npm test`, expected FAIL (type errors on `"gracenotes"`).

- [ ] **Step 3: Implement.** Update the `parseSource` error to "Source must be none, Mailchimp, Grace Notes on the church website, Buzzsprout, an uploaded video or a YouTube video."

- [ ] **Step 4: Run the tests** — `npm test`, expected PASS, all suites.

- [ ] **Step 5: Commit**

```bash
git add apps/social-posts/src
git commit -m "feat(social-posts): Grace Notes on the church website is a drafting source"
```

---

### Task 4: Social Posts — the page, and the how-to

**Files:**
- Modify: `src/public/pipeline.js` (~1023 the source `<select>`; ~1044 the profile save; ~1775 the source panel's marks; ~1905 `showSourceChoices`; ~2352 the Settings cards; ~2409 the page's `TECHNICAL_FIELDS` list)
- Modify: `docs/content-pipeline-how-to.md`, `DEPLOY.md` (the go-live steps below)
- Test: whichever existing test reads `pipeline.js` as text for wording (search the tests for `pipeline.js`); if none does, add `src/site-issues-page.test.ts` that reads the file and asserts the strings below.

**Interfaces:**
- Consumes: `GET /api/pipeline/sources/issues`, settings view `siteApiUrl` / `hasSiteApi`, request fields `siteApiUrl` / `siteApiKey` (Task 3).

- [ ] **Step 1: Write the failing test** asserting `pipeline.js` contains: `opt('gracenotes', 'Grace Notes (church website)'`, `/api/pipeline/sources/issues`, `name="siteApiUrl"`, `name="siteApiKey"`, and that `'siteApiUrl'` and `'siteApiKey'` are in its `TECHNICAL_FIELDS` array.

- [ ] **Step 2: Run, see it fail** — `npm test`.

- [ ] **Step 3: Implement.**
  - The source select gains **Grace Notes (church website)** directly after "A Mailchimp newsletter". Choosing it hides the `data-dr="mailchimp"` fields and saves `{ kind: 'gracenotes' }`.
  - `showSourceChoices('gracenotes')` lists issues: label `title + (isDraft ? ' (not sent)' : '') + ' — ' + dateLine`, ref `{ kind: 'gracenotes', id, title, url, date: issueDate }`. Everywhere the panel offers "pick another" for `mailchimp`, offer it for `gracenotes` too. The existing "Not sent yet" mark already keys off `isDraft`.
  - Settings: a card **Church website** after the Mailchimp card: "Address of the website's api" (`siteApiUrl`, placeholder `https://api.grmc.app`) and "Key" (`siteApiKey`, with the same `keyHint(s.hasSiteApi, 'A key')` the others use), hint: "Lets Draft with Claude read this week's Grace Notes from the church website. Only the public version is read."
  - `docs/content-pipeline-how-to.md`: a short section on the new source and on switching the Grace Notes series to it (open the series → drafting → Source → Grace Notes (church website)).
  - `DEPLOY.md`: go-live order — website deployed with `SOCIAL_POSTS_SECRET` set; this app built and pushed; a hub administrator enters the address and the same key; switch the series' source. No database change.

- [ ] **Step 4: Run the tests** — `npm test`, expected PASS.

- [ ] **Step 5: See it in the app.** Run Social Posts locally against a local GRMC-Online api with `SOCIAL_POSTS_SECRET` set and one invented draft issue: set the two settings, switch a test series to the new source, open a post dated this Wednesday, confirm the panel shows the issue with "Not sent yet", pick another issue, and press Draft with Claude (or confirm the prompt preview carries the text if no Anthropic key is set). Then clear the key and confirm the panel says "The church website isn't connected. Go to Settings."

- [ ] **Step 6: Commit**

```bash
git add apps/social-posts/src/public/pipeline.js apps/social-posts/src/*.test.ts docs/content-pipeline-how-to.md DEPLOY.md
git commit -m "feat(social-posts): choose the church website's Grace Notes as a source, and connect it in Settings"
```
