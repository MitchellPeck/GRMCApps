# Event groups: one graphic and one set of details for events that repeat irregularly

Builds on `2026-11-24-breeze-event-sync-design.md` and `2026-11-26-breeze-dedupe-design.md`. App: `apps/social-posts`.

## Why

Some church events recur without a fixed pattern (a monthly gathering whose date moves around). Breeze doesn't link them, so each arrives in Social Posts as an unrelated one-off with its own checklist, including its own "make the graphic" task. In practice the user makes **one graphic and reuses it for every date**, at most tweaking the date on it, and the **details are the same** each time (description, links, notes). Today that means duplicate graphic tasks in reminders and retyping the same details per event, which is the "forgetting / noise" problem the Breeze sync exists to remove.

## Goals

- Events that belong together form a **group**. Each date stays its own event with its own posts.
- The group owns the **shared graphic(s)** and **shared details**; every date's event shows them and its posts use them. Edit once, every date gets it.
- The checklist and reminders carry **one graphic task for the group**, not one per date. Optionally (a per-group switch) each date also gets a small "update the date on the graphic" task.
- New dates join their group automatically and start with the shared graphic and details in place.

## Non-goals / anti-goals

- No automatic graphic editing (changing the date on the image is the user's job; we only remind).
- No fuzzy name matching beyond the existing match key.
- Never delete work the user did when events join a group.
- Not a replacement for Breeze's own repeating events in "one checklist for the whole series" mode; that keeps working as today.

## How events join a group (decided by the user: "by name, optional by hand")

- **By name, automatic.** Breeze events whose names match (same `matchKey`: trimmed, inner spaces collapsed, case ignored) but fall on **different dates** form a group once there are two or more of them. Later events with that name join it.
- **Breeze repeating events in "a checklist for every date" mode** group the same way: their per-date events share a name, so name matching covers them. *Our call:* events from a Breeze series in "one checklist for the whole series" mode are never grouped (that single event already is the shared checklist). If such a series is switched to "a checklist for every date", its new per-date events group by name like any others; the old series event stays as it is.
- **By hand.** On an event, "Add to a group" (pick an existing group or start one) and "Take out of group". Adding an event whose name differs from the group's makes that name an extra name for the group, so future events with that name join too. Taking an event out keeps it out for good: the sync never puts that event back in. Hand grouping works for manual (non-Breeze) events too; automatic grouping is Breeze events only.
- An archived event isn't added automatically. Past events count: a past date plus an upcoming one can form a group, so last time's graphic is reused.
- *Our call, precedence:* an event whose name matches several groups joins the oldest. Adding an extra name already used by another group is refused with a plain message. An event taken out by hand is never re-added, even if its name matches. Two same-name events forming a group join an existing group with that name instead of starting a new one.
- *Our call, lifecycle:* a group never dissolves on its own. It keeps its graphics and details with one or no events left (e.g. after take-outs, archiving, or a dedupe merge); a group with no events is hidden from lists but its page still works.

## What a group holds

- Name (from the first event; editable), its extra names, and the list of its dates (its events).
- **Shared details**: one free-text field like an event's notes (description, links, notes). It is used wherever an event's notes are used today, notably as the context for drafting captions (`drafting.ts`): the group's details come first, then the event's own notes.
- **Shared graphics**: graphic items owned by the group (a third owner for `media_assets`, beside a post and an event; exactly one owner).
- **"Update the date on each graphic"** switch, off by default.

## Checklist behaviour for grouped events

- Post items from the rules are created per date, as today.
- Graphic items from the rules go to the **group**: at most one group graphic per graphic type. If the group already has one of that type (open or done), nothing new is created; otherwise one is created. When members' rules disagree on days-before for a type, the earliest resulting due date wins. A group graphic's due date is the rule's days-before counted back from the group's **next upcoming date**, and it moves to the following date as dates pass while it's still open; with no upcoming date it keeps its last due date.
- A done group graphic stays done: it is made once and reused for every later date. (Confirmed by the user.) Groups whose graphic shows the date use the switch below.
- If the switch is on, each date also gets a graphic task "Update the date on the graphic" of the same type, due by the rule's days-before for that date. *Our call:* turning the switch on adds these tasks to upcoming dates only; turning it off removes the untouched ones and leaves touched ones.
- Posts whose rule graphic was attached to them (`forPost`) show the group graphic instead, looked up when shown (no stored link). *Builder's call:* how "Send to Metricool" picks up the group graphic's file for a post.

## When events join a group that already have checklists

The user's live data already holds such events with per-date graphic tasks. When an event joins a group (automatically or by hand), its **untouched** graphic tasks from the rules move to the group: the first becomes the group graphic if the group lacks one of that type, the rest are removed. Untouched uses the same strict test as the dedupe merge (status not past "scheduled", no file, no notes, no assignee, date not edited by hand, made by a rule); with the same row locking so an edit made at that moment wins. **Touched graphic tasks are never deleted.** *Our call:* if the group has no graphic of that type yet, the first touched one *moves* to the group (with its file, notes and status) and becomes the group graphic; otherwise it stays on its event as it is. A rule-made graphic being attached to a post (`forPost`) doesn't make it touched. Event notes are not moved; the event keeps its own notes alongside the group details.

## Where it shows

- **Group page** (`#group/<id>`): name, extra names, the dates (each linking to its event, with a "take out" action), the shared details editor, the shared graphics (same editing as event graphics), and the date switch.
- **Event page**: "Part of <group>" with a link, the group details and graphics shown read-only above the event's own, and Add to / Take out of group.
- **Dashboard, reminders email, Claude Desktop**: group graphics appear in overdue / due-soon like event graphics, named with the group, linking to the group page. *Builder's call:* how the events list shows grouped events (e.g. a group row that expands).
- MCP `list_events` / `list_media` include the group id and name.

## Approaches considered

- **A. A group that owns the shared material (chosen).** One place to edit details and graphics; one graphic task. More to build: a new page and a third graphic owner.
- B. Copy forward from the last date. New dates start with copies of the previous date's graphic and details. Cheaper, but edits only flow forward and there's no view of the group as a whole. Rejected because the user wants details shared, not copied.

## Left to the builder

- Table shapes (a groups table, an extra-names list, `events.group_id`, `media_assets.group_id`, a way to remember "taken out by hand").
- Events-list presentation of groups; Metricool file pick-up for a post using a group graphic.
- Plain-words copy for the new buttons and the group page.

## Deploy notes

- Back up the host DB first: schema change, and the first sync after deploy forms groups and removes untouched per-date graphic tasks.
- After the first sync, look through the new groups; take out any event that was grouped by name but isn't really the same thing.
- The first sync groups more than new dates: Breeze events set to one event per date (each date its own event) and past events that share a name with an upcoming one group too. For each new group, look at its graphic (its due date and whether the right one was kept) and decide on the "Update the date on each graphic" switch.
- To stop a name grouping events, remove that name on the group page (or take out the last event in the group with that name, which removes it too). Events already in the group stay; take them out one by one if they don't belong.
- Rolling back to the code before this feature needs the DB backup restored: the old code re-adds a check that a graphic belongs to a post or an event, which fails once any graphic belongs to a group.
- The Sync now message now says how many events it grouped ("Grouped N events."), so a first sync that reports a number is expected.
- Taking an event out of a group does not bring back the graphic task it gave up when it joined. If the event still needs its own graphic, add one on the event page.
- Hand actions (add to a group, take out of a group, the update-the-date switch) wait briefly if a Breeze sync is running, then go through.
