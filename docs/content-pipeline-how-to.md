# Content Pipeline: how to use it

**Where:** social.grmc.app

The pipeline answers three questions: what are we posting, when, and what do
we need to capture to post it? Everything you see (dashboard, calendars,
board, event pages) is the same set of posts filtered different ways, so a
change made anywhere shows up everywhere.

## The pieces

- **Events and departments** group the work, for example *Kids Camp: GALAXY*
  (an event with dates) or *Youth Ministry* (ongoing). Every post series has
  one, and so do the weekly posts: Grace Notes, Sunday worship, Weekly blog
  and Podcast.
- **Posts** have a title, a publish date, platforms, an owner, a brief and a
  caption.
- **Media** is each thing a post needs captured: a photo, a video, an
  interview. Each has a gather date and the person capturing it.

## Where drafts come from

Each event, department and series has a **Drafting** section on its page:

- **Source:** where material comes from. None; a Mailchimp newsletter (say
  which by text in its subject, such as "grace notes", and which issue to
  use); Grace Notes on the church website; or a podcast episode from
  Buzzsprout.
- **Instructions:** what each post should do.
- **Background:** the event's notes, which Claude reads too.

**Draft with Claude** on any post uses its event's drafting. The editor shows
which issue or episode it will use. Click **Change** to pick another, or
**Paste content instead** if Mailchimp, the church website or Buzzsprout
isn't reachable. A post remembers the issue it was drafted from.

### Grace Notes on the church website

Grace Notes is written and sent from the church website now, so the
**Grace Notes (church website)** source reads the issue there. It works
before the issue goes out: the editor marks it **Not sent yet**, and Claude
is told not to describe it as already out.

- **Which issue:** the newest one dated on or before the Sunday after the
  post. A Wednesday post gets that Wednesday's issue. **Change** lists the
  recent issues to pick another.
- **What is read:** only the public version. Sections marked members-only on
  the website (the prayer list, the minister on call) never reach this app or
  Claude.
- **The link:** the website's Grace Notes page.

**Turning it on** (once):

1. The website's api has `SOCIAL_POSTS_SECRET` set and is deployed (see
   GRMC-Online's `docs/platform-setup.md`).
2. A hub administrator opens **Settings → Church website** and enters the
   api's address and that same key.
3. Open the Grace Notes series, **Edit the series → Drafting**, and change
   **Source** to **Grace Notes (church website)**. Posts already drafted from
   a Mailchimp issue keep theirs until you click **Change**.

If the editor says "The church website isn't connected", step 2 hasn't been
done. "The church website answered 401" means the two keys don't match.

A post, or a recurring post, can have its own instructions under **Drafting
for this post**. The Saturday invite works this way: its instructions write an
invite, and each week's brief holds that Sunday's service details.

**Earlier drafts** in the editor lists every draft of a post. **Restore**
brings one back.

The weekly posts are set up like this already:

- **Grace Notes:** the newsletter issue for that week.
- **Sunday worship:** the Saturday invite, from the brief.
- **Weekly blog:** the latest blog email.
- **Podcast:** episodes.

## Sunday recap from the sermon

A post can draft from the sermon itself. Set its **Source** to **A sermon
recording** — on the post (under **Drafting for this post**), on a recurring
post (so every week asks for one), or on an event.

1. Open the week's post and click **Upload the sermon recording**. Video or
   audio, up to 4 GB; it goes up in pieces, so keep the page open until the
   bar finishes.
2. It's transcribed on the church's server. A long sermon can take a while;
   you can close the post and come back. **Read the transcript** shows what
   it heard.
3. **Draft with Claude** writes from the transcript, in the house voice, the
   same everywhere or different for each platform.

The transcript is automatic, so names and verse references can be misheard;
check those before posting. Recordings stay on the church's server and are
only viewable when signed in.

To set this up once: **Recurring → New recurring post**, event **Sunday
worship**, repeats **every Sunday**, **Source for each post: A sermon
recording**, **Caption: Different for each platform**, and instructions such as
*"Recap the sermon's main idea in a way someone can carry into their week.
Quote one line that landed. Invite people back next Sunday."*

## Planning several posts at once

- **Podcast:** on its event page, **Plan posts from an episode**. Pick the
  episode, tick the angles, and you get one post per angle on its day. Then
  **Draft all with Claude**.
- **Series:** on its event page, **Plan posts with Claude**. Claude proposes
  titles and angles; you edit them, save, and draft.

## Settings

Keys for Anthropic, Mailchimp, the church website, Buzzsprout, Metricool and
image hosting, the
default post time, and the **house voice** (the rules every draft follows)
are in the **Settings** tab.

## Every week

1. **Open the Dashboard.** The navy band lists what's missing. Click a number
   to see exactly which posts or media it means.
2. **Plan new posts.** Click **New post**, or the **+** on a calendar day.
   Only a title and a publish date are required. After saving, list the media
   it needs, or tick **No media needed** for a text-only post.
3. **Schedule captures.** Switch the Calendar to **Capture dates**. Media with
   no day waits in the tray underneath; drag it onto the day it will be
   gathered. Give it a person in the post's media list.
4. **Move posts along.** On the **Board**, drag a card to the next column or
   pick its status on the card.

## Recurring posts

Anything posted on a rhythm, like a weekly devotional or a monthly volunteer
thank-you, can repeat. Go to **Recurring → New recurring post** (or click
**Make it repeat** while creating a post). Choose weekly on certain days, every
few weeks, monthly on a date ("the 1st") or monthly on a weekday ("the last
Sunday"), and list any media to capture each time, for example *"Sanctuary
photo, 1 day before"*.

The next 8 weeks of posts appear on the calendar as ordinary posts, so each one
can have its own caption, media and owner. Paging the calendar further ahead
adds more.

- **Changing one post:** edit it and save with **This post only**.
- **Changing all of them:** pick **This and later posts in the series**, or
  open **Edit the series**. Posts someone has already drafted or finished are
  never overwritten.
- **Skipping a week:** open that post and click **Skip this date**.
- **Pausing or stopping:** pause it on the Recurring tab, or **End series** in
  its editor. Upcoming posts nobody started are removed; everything else stays.

The Wednesday Grace Notes, Saturday invite and Friday blog are already set up
this way, so their slots sit on the calendar weeks ahead, ready to draft with
Claude when the week comes.

## The post editor

It's the same editor wherever you open a post, and a new post works just like
a saved one. You can list its media before you've even saved it.

**Captions.** Choose **Same everywhere** for one caption on every platform, or
**Different for each** for an Instagram, Facebook and X tab, each with its own
text. Each counter shows the length the way that platform counts it (X counts
any link as 23 characters) and turns red when you're over.

**Draft with Claude** writes from the title, brief and the event's notes. With
different captions, it writes one for each platform the way that platform
reads: link in bio on Instagram, the full link on Facebook, and 280 characters
at most on X. Review, then save.

**Instagram needs an image.** Ticking "No media needed" turns Instagram off, and
a text-only post can't be sent there.

**Send to Metricool** opens the send box with the date, time and platforms
filled in. With different captions, each platform's text is sent as its own
post. If the post has a file from Approvals, it's already chosen as the image.
Once it's sent, the post moves to Scheduled.

## Media

Each post has two lists:

- **Media:** the files that go out with the post. Add them with **Add from
  Approvals** or **Upload**; a file you collect (below) appears here too. Use
  the arrows to set the order. **Send to Metricool** sends every file, in
  this order, so several images become a carousel; untick any in the send box.
- **To collect:** things someone still has to gather, with who and when.

A recurring post can carry its own files under **Media for every post**, for
example the same image each week. Each week gets a copy and can swap it for
that week only; changing the series' file updates the weeks nobody has
changed.

### To collect

Each thing a post needs has a **Collected** box: tick it when you have it. No
link is needed. To attach the finished file, click **Choose from Approvals**
and pick anything that's been signed off, **Upload a file** (a photo or video,
up to 100 MB), or paste a link to it. An uploaded file gets a link that's
hard to guess but public: anyone who has the link can open it. For sensitive
photos, such as children at camp, use Approvals or a shared drive instead. A
media item with its file attached shows as **Final file**.

## My work

The **My work** tab shows the posts you own and the media you're capturing. It
also lists captures nobody has taken yet; click **I'll take it** to claim one.

At the bottom is a link for your phone's calendar ("add calendar from URL" in
Apple or Google Calendar). Your capture days then appear there and update as
plans change. Anyone with the link can see the schedule, so keep it within the
team; **Reset the link** makes a new one and stops the old one working.

## Next year's event

On an event's page, **Duplicate** copies it with every post and media item to
new dates, for example Kids Camp 2026 into 2027. The copies start as ideas,
with nothing captured.

## Statuses

| Post | Means |
| --- | --- |
| Idea | A topic and a date, nothing more |
| Planned | Brief written (a post moves here on its own when it gets a brief) |
| Drafted | Caption written, by hand or with Draft with Claude (moves here on its own) |
| Ready | Caption approved and all media captured |
| Scheduled | Queued in Metricool (set automatically when you send it from the editor) |
| Published | Live (set automatically, see below) |
| Cancelled | Off the calendars, kept for history |

Posts move forward on their own, but never backward, and a status you pick
yourself always wins. A post that got to **Scheduled** becomes **Published** once
it has gone out:

- Sent from the editor: the app asks Metricool every 30 minutes, or straight
  away when you click **Check what's published** on the Board. If Metricool
  couldn't post it (an expired login, a rejected image), the post stays
  Scheduled and its card says why. Fix it in Metricool, then pick the status by
  hand or check again.
- Marked Scheduled by hand: it becomes Published once its date and time have
  passed.

Media goes **Needed → Scheduled → Collected → Final file**. Setting a gather
date makes it Scheduled on its own; attaching the file from Approvals (or a
link) makes it Final. A post can't be marked **Ready** until all of its media
is collected; the editor tells you what is still missing.

## Good to know

- The filters at the top (event, platform, status, owner) stay set as you
  move between screens. **Clear filters** resets them.
- If media is set to be gathered after its post goes out, it turns red and
  shows up on the dashboard.
- Every draft of a post is kept: open **Earlier drafts** in its editor to
  bring one back.
- A media item's file can come from Approvals, be uploaded (photos and videos up to 100 MB), or be a pasted link.
