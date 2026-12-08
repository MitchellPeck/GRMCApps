# Grace Notes posts drafted from the website's issue — design

**Date:** 2026-12-08 · **Status:** approved (2026-12-08)

Touches two repos: `GRMC-Online` (`apps/api`) and `GRMCApps` (`apps/social-posts`).

## Why

Grace Notes is now written and sent from the church website (GRMC-Online, with Resend). Social Posts
still drafts the Wednesday "Grace Notes" post from Mailchimp, which will stop receiving issues. The
post is drafted before the issue goes out at 6 PM, so Social Posts has to read the issue while it is
still being written.

**Success:** on Wednesday he opens the Grace Notes post, presses Draft with Claude, and the draft is
about this week's issue as it stands on the website, sent or not.

## Goals

- A post can draft from a website issue that is a draft, scheduled or sent.
- The right week's issue is picked without him choosing; he can pick another.
- Only words that may be public reach Social Posts.

## Non-goals

- Social Posts reading its events from the website (the rest of "part 3").
- Removing the Mailchimp source (the weekly blog still uses it) or the old collecting code.
- Writing anything back to the website.

## Anti-goals

- A members-only section (above all the prayer list) leaves the website.
- An unfinished issue makes drafting fail instead of drafting from what's there.
- The key or an issue's words end up in a log.

## Approaches

**Chosen: a keyed read on the website's api** (his call: "a connection to the api to get the
drafts"). The api already makes a public edition of any issue (`renderEdition(issue, "public")`,
which leaves out sections marked members-only), so the rule about what is public stays in one place.

Not chosen:

- **Social Posts reads the website's database.** No api change, but it puts a key to the whole
  database, prayer list included, on the Mac host, and Social Posts would have to copy the rules for
  turning sections into words and for what is members-only.
- **The website sends each issue to Social Posts when it's saved.** Social Posts isn't open to the
  internet apart from a few routes, the copy can go stale, and it's more to run.

## The design

### Website (`GRMC-Online/apps/api`)

- New setting `SOCIAL_POSTS_SECRET` (16+ characters). Unset: the routes answer 404. Wrong or missing
  bearer: 401. Same pattern as the `/cron/*` routes, compared in constant time.
- `GET /social-posts/grace-notes`: the newest 12 issues from `grace_note_drafts` (every status except
  canceled), newest issue date first. Each: `id`, `title`, `issueDate`, `status`, `goesOutAt` (when it
  was sent or is scheduled, else null), `url` (the site's `/grace-notes` page).
- `GET /social-posts/grace-notes/:id`: the same fields plus `text`: the **public edition** as plain
  text, sections in order, each under its heading. Unknown id: 404.
- An unfinished issue still answers: a section with nothing in it yet is left out.
- Never cached, and the words are never logged.

### Social Posts (`GRMCApps/apps/social-posts`)

- A new source kind, **Grace Notes (church website)**, beside "A Mailchimp newsletter" in a series'
  or event's drafting settings. It has no options.
- **Which issue:** the newest one dated on or before the Sunday after the post's date. This is the
  rule the Grace Notes series uses now, but by the issue's own date instead of when a campaign was
  created. With no date on the post: the newest.
- The editor's source panel shows the issue as it does a campaign: title, one honest date line
  ("Issue Dec 9, 2026 · draft" / "scheduled to send…" / "sent…"), the existing not-sent-yet notice,
  and a list to pick another issue. A picked issue is stored on the post and wins, as now.
- **Settings → technical setup** (hub administrators only): the website api's address and the key,
  stored like the other keys. Not set: the source says "The church website isn't connected. Go to
  Settings."
- The website refusing or failing shows as itself ("The church website answered 401"), not as an
  empty list.
- Text is cut at 8,000 characters (Mailchimp was 4,000, but that included header and footer).
- The Grace Notes series is switched to the new source **by hand**, in its drafting settings, once
  the website side is live. Its instruction "End with the archive link" keeps working: the link is
  the site's Grace Notes page.

### Order

1. Website: build, set `SOCIAL_POSTS_SECRET`, deploy.
2. Social Posts: build, deploy, enter the address and key in Settings, switch the series' source.

No schema change in either repo (the source is stored in existing JSON; the settings are rows in the
settings table).

## Constraints

- GRMC-Online's `CLAUDE.md` rules; test content is invented.
- Social Posts' Claude call is unchanged: the issue is data, never instructions.

## Left to the builder

The exact route paths and setting names; how the public edition becomes plain text; the client
module's shape in Social Posts; the plan's task order within each repo.

## Calls made without asking (please check)

- Only the public edition leaves the website; members-only sections never do.
- The series is switched by hand, not automatically at deploy.
- The post's link is the site's `/grace-notes` page, not a page for that one issue.
- Canceled issues aren't offered.
- The MCP connector for Claude Desktop is left alone.
