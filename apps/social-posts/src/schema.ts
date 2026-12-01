// DDL run on boot (idempotent). Mirrors the spec data model.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key         text PRIMARY KEY,
  value       text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS series (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  context     text NOT NULL DEFAULT '',
  cadence     text NOT NULL DEFAULT 'weekly',
  status      text NOT NULL DEFAULT 'active',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS series_posts (
  series_id  text NOT NULL REFERENCES series(id) ON DELETE CASCADE,
  post_idx   integer NOT NULL,
  date       text NOT NULL DEFAULT '',
  phase      text NOT NULL DEFAULT '',
  title      text NOT NULL,
  sub        text NOT NULL DEFAULT '',
  status     text NOT NULL DEFAULT 'pending',
  draft      text NOT NULL DEFAULT '',
  notes      text NOT NULL DEFAULT '',
  PRIMARY KEY (series_id, post_idx)
);

CREATE TABLE IF NOT EXISTS post_drafts (
  id          bigserial PRIMARY KEY,
  run         text NOT NULL,
  post_date   text NOT NULL DEFAULT '',
  key         text NOT NULL,
  text        text NOT NULL,
  status      text NOT NULL DEFAULT 'draft',
  created_by  text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS metricool_sends (
  id                bigserial PRIMARY KEY,
  source_type       text NOT NULL DEFAULT '',
  source_ref        text NOT NULL DEFAULT '',
  text              text NOT NULL,
  networks          text NOT NULL,
  image_ref         text NOT NULL DEFAULT '',
  r2_url            text NOT NULL DEFAULT '',
  scheduled_for     text NOT NULL,
  timezone          text NOT NULL,
  metricool_post_id text NOT NULL DEFAULT '',
  status            text NOT NULL DEFAULT 'sent',
  error             text NOT NULL DEFAULT '',
  created_by        text NOT NULL DEFAULT '',
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Content pipeline (docs/superpowers/specs/2026-10-20-content-pipeline-design.md).
-- Purely additive: nothing above is altered. Dates are plain calendar dates so
-- a post never slides a day through a timezone conversion.
CREATE TABLE IF NOT EXISTS events (
  id          text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'event' CHECK (kind IN ('event','department','series')),
  color       text NOT NULL DEFAULT '#092D3E',
  start_date  date,
  end_date    date,
  series_id   text UNIQUE REFERENCES series(id) ON DELETE SET NULL,
  owner_email text NOT NULL DEFAULT '',
  notes       text NOT NULL DEFAULT '',
  archived    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS content_items (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  title           text NOT NULL,
  event_id        text REFERENCES events(id) ON DELETE SET NULL,
  platforms       text[] NOT NULL DEFAULT '{}',
  publish_date    date,
  publish_time    time,
  status          text NOT NULL DEFAULT 'idea'
                  CHECK (status IN ('idea','planned','drafted','ready','scheduled','published','cancelled')),
  owner_email     text NOT NULL DEFAULT '',
  brief           text NOT NULL DEFAULT '',
  caption         text NOT NULL DEFAULT '',
  no_media_needed boolean NOT NULL DEFAULT false,
  series_id       text,
  post_idx        integer,
  draft_id        bigint REFERENCES post_drafts(id) ON DELETE SET NULL,
  draft_key       text NOT NULL DEFAULT '',
  created_by      text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (series_id, post_idx),
  FOREIGN KEY (series_id, post_idx) REFERENCES series_posts(series_id, post_idx) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS content_items_publish_date_idx ON content_items (publish_date);
CREATE INDEX IF NOT EXISTS content_items_event_idx ON content_items (event_id);
CREATE INDEX IF NOT EXISTS content_items_status_idx ON content_items (status);

CREATE TABLE IF NOT EXISTS media_assets (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  content_item_id text NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
  description     text NOT NULL,
  type            text NOT NULL DEFAULT 'photo'
                  CHECK (type IN ('photo','video','graphic','audio','interview','other')),
  gather_date     date,
  gather_location text NOT NULL DEFAULT '',
  assignee_email  text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'needed' CHECK (status IN ('needed','scheduled','captured','edited')),
  file_link       text NOT NULL DEFAULT '',
  notes           text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
-- Recurring posts: a template plus a repeat rule. The generator turns each
-- occurrence into an ordinary content item, so instances get their own media,
-- owner and status. Written as ALTERs so a database that already has the
-- pipeline tables picks the new columns up too.
CREATE TABLE IF NOT EXISTS recurrences (
  id              text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  title           text NOT NULL,
  brief           text NOT NULL DEFAULT '',
  event_id        text REFERENCES events(id) ON DELETE SET NULL,
  platforms       text[] NOT NULL DEFAULT '{}',
  publish_time    time,
  owner_email     text NOT NULL DEFAULT '',
  no_media_needed boolean NOT NULL DEFAULT false,
  media_template  jsonb NOT NULL DEFAULT '[]',
  draft_key       text NOT NULL DEFAULT '',
  freq            text NOT NULL CHECK (freq IN ('weekly','monthly_date','monthly_weekday')),
  every           integer NOT NULL DEFAULT 1 CHECK (every >= 1),
  weekdays        integer[] NOT NULL DEFAULT '{}',
  month_day       integer,
  nth             integer,
  weekday         integer,
  start_date      date NOT NULL,
  end_date        date,
  max_count       integer,
  active          boolean NOT NULL DEFAULT true,
  created_by      text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS recurrence_id text REFERENCES recurrences(id) ON DELETE SET NULL;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS occurrence_date date;
-- Set when one occurrence is edited on its own, so series-wide edits leave it be.
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS detached boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS content_items_occurrence_idx ON content_items (recurrence_id, occurrence_date);
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS from_template boolean NOT NULL DEFAULT false;

-- One caption for every platform, or a separate one each ({"instagram": "..."}).
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS caption_mode text NOT NULL DEFAULT 'same';
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS captions jsonb NOT NULL DEFAULT '{}';
-- A finished file picked from the Approvals app (its id there, and its title
-- at the time, so the row still reads sensibly if Approvals is unreachable).
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS approval_id integer;
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS approval_title text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS media_assets_gather_date_idx ON media_assets (gather_date);
CREATE INDEX IF NOT EXISTS media_assets_item_idx ON media_assets (content_item_id);
CREATE INDEX IF NOT EXISTS media_assets_status_idx ON media_assets (status);

-- Drafting profiles (docs/superpowers/specs/2026-10-20-pipeline-as-main-app-design.md):
-- an event's profile, and the overrides a recurring post or a post may carry.
ALTER TABLE events ADD COLUMN IF NOT EXISTS drafting jsonb NOT NULL DEFAULT '{}';
ALTER TABLE recurrences ADD COLUMN IF NOT EXISTS drafting jsonb NOT NULL DEFAULT '{}';
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS drafting jsonb NOT NULL DEFAULT '{}';
-- The source item a post was drafted from (a campaign, an episode, or pasted text).
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS source_ref jsonb;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS phase text NOT NULL DEFAULT '';
-- Draft history: which post a draft belongs to.
ALTER TABLE post_drafts ADD COLUMN IF NOT EXISTS content_item_id text;
CREATE INDEX IF NOT EXISTS post_drafts_item_idx ON post_drafts (content_item_id);

-- A file uploaded straight to a media item (stored in R2; file_link is its URL).
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS file_name text NOT NULL DEFAULT '';
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS file_type text NOT NULL DEFAULT '';

-- The post's Media field: "collect" items are things to gather (the checklist);
-- "attachment" items are files added straight to the post. Both carry an
-- order, which is the order a Metricool send uses.
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'collect';
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS position integer NOT NULL DEFAULT 0;
-- A recurring post's files (e.g. the same image every week), copied to each week.
ALTER TABLE recurrences ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]';

-- A recurring post decides whether each week's caption is the same everywhere
-- or different per platform.
ALTER TABLE recurrences ADD COLUMN IF NOT EXISTS caption_mode text NOT NULL DEFAULT 'same';

-- Sermon recordings: uploaded in pieces to the data volume, transcribed in the
-- background, and used as a drafting source.
CREATE TABLE IF NOT EXISTS sermons (
  id               text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  title            text NOT NULL,
  file_name        text NOT NULL,
  size             bigint NOT NULL,
  mime             text NOT NULL,
  status           text NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading','queued','transcribing','ready','error')),
  progress         text NOT NULL DEFAULT '',
  error            text NOT NULL DEFAULT '',
  duration_seconds numeric,
  transcript       text NOT NULL DEFAULT '',
  segments         jsonb NOT NULL DEFAULT '[]',
  created_by       text NOT NULL DEFAULT '',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- Why a Scheduled post hasn't become Published (e.g. Metricool's failure reason).
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS publish_check text NOT NULL DEFAULT '';

-- A podcast episode's audio, fetched from Buzzsprout, is a recording too: one per episode.
ALTER TABLE sermons ADD COLUMN IF NOT EXISTS episode_id text;
CREATE UNIQUE INDEX IF NOT EXISTS sermons_episode_idx ON sermons (episode_id) WHERE episode_id IS NOT NULL;
-- The finished file's SHA-256: the same video or audio coming again reuses its transcript.
ALTER TABLE sermons ADD COLUMN IF NOT EXISTS sha256 text;
CREATE INDEX IF NOT EXISTS sermons_sha256_idx ON sermons (sha256) WHERE sha256 IS NOT NULL;

-- Which Metricool posts belong to a pipeline post, per network. A post can be
-- sent more than once and each network has its own state, so the item's own
-- status isn't enough to say what Metricool holds.
CREATE TABLE IF NOT EXISTS metricool_links (
  content_item_id   text REFERENCES content_items(id) ON DELETE CASCADE,
  metricool_post_id text,
  network           text,
  scheduled_for     text,
  state             text CHECK (state IN ('draft','scheduled','published','failed','gone')),
  detail            text DEFAULT '',
  public_url        text DEFAULT '',
  text_hash         text DEFAULT '',
  last_seen_at      timestamptz,
  gone_at           timestamptz,
  PRIMARY KEY (metricool_post_id, network)
);
CREATE INDEX IF NOT EXISTS metricool_links_item_idx ON metricool_links (content_item_id);
ALTER TABLE metricool_links ADD COLUMN IF NOT EXISTS metricool_uuid text NOT NULL DEFAULT '';
ALTER TABLE metricool_links ADD COLUMN IF NOT EXISTS metricool_created text NOT NULL DEFAULT '';
-- When the link was made. Rows from before this column read as made when it was added, i.e. after every older send.
ALTER TABLE metricool_links ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS split_from text;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS split_at timestamptz;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS from_metricool boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS gn_contributors (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name text NOT NULL, email text NOT NULL DEFAULT '',
  token text NOT NULL UNIQUE, retired_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS gn_sections (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  title text NOT NULL, kind text NOT NULL CHECK (kind IN ('text','events','glance')),
  position integer NOT NULL, retired boolean NOT NULL DEFAULT false);
CREATE TABLE IF NOT EXISTS gn_section_owners (
  section_id text NOT NULL REFERENCES gn_sections(id) ON DELETE CASCADE,
  contributor_id text NOT NULL REFERENCES gn_contributors(id) ON DELETE CASCADE,
  PRIMARY KEY (section_id, contributor_id));
CREATE TABLE IF NOT EXISTS gn_issues (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  issue_date date NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'collecting' CHECK (status IN ('collecting','sent')),
  created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz);
ALTER TABLE gn_issues ADD COLUMN IF NOT EXISTS sheet_snapshot jsonb;
CREATE TABLE IF NOT EXISTS gn_pieces (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  issue_id text NOT NULL REFERENCES gn_issues(id) ON DELETE CASCADE,
  section_id text NOT NULL REFERENCES gn_sections(id),
  contributor_id text REFERENCES gn_contributors(id) ON DELETE SET NULL, -- item owner; NULL on text pieces
  event_id text REFERENCES events(id) ON DELETE SET NULL,
  title text NOT NULL DEFAULT '', body_html text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}', -- {when, place, cost, link, linkLabel, contact}
  image_url text NOT NULL DEFAULT '',
  status text NOT NULL CHECK (status IN ('carried','confirmed','changed','dropped','new')),
  position integer NOT NULL DEFAULT 0,
  carried_from text, content_hash text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS gn_pieces_issue_idx ON gn_pieces (issue_id);
CREATE TABLE IF NOT EXISTS gn_reminders (
  id bigserial PRIMARY KEY, issue_id text NOT NULL REFERENCES gn_issues(id) ON DELETE CASCADE,
  contributor_id text NOT NULL REFERENCES gn_contributors(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('monday','deadline','manual')),
  status text NOT NULL CHECK (status IN ('sent','failed','skipped')), error text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE gn_reminders ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX IF NOT EXISTS gn_reminders_auto_once ON gn_reminders (issue_id, contributor_id, kind) WHERE kind <> 'manual';
CREATE TABLE IF NOT EXISTS gn_letter_reviews (
  piece_id text PRIMARY KEY REFERENCES gn_pieces(id) ON DELETE CASCADE,
  suggestions jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE gn_letter_reviews ADD COLUMN IF NOT EXISTS versions jsonb;
ALTER TABLE gn_letter_reviews ADD COLUMN IF NOT EXISTS hand_edits jsonb; -- headline/closing/signer set by hand, kept across remakes
CREATE TABLE IF NOT EXISTS youtube_captions (
  video_id text PRIMARY KEY, track_kind text NOT NULL DEFAULT '', language text NOT NULL DEFAULT '',
  text text NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now()); -- the styled email versions, made once every suggestion is decided
ALTER TABLE events ADD COLUMN IF NOT EXISTS image_url text NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN IF NOT EXISTS review_note text NOT NULL DEFAULT '';

-- Breeze event sync and event checklists
-- (docs/superpowers/specs/2026-11-24-breeze-event-sync-design.md).
-- An event made by the sync keeps its Breeze ids; a repeating Breeze event
-- synced as one series row has breeze_instance_id NULL and an anchor date.
ALTER TABLE events ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';
ALTER TABLE events ADD COLUMN IF NOT EXISTS breeze_event_id text;
ALTER TABLE events ADD COLUMN IF NOT EXISTS breeze_instance_id text;
ALTER TABLE events ADD COLUMN IF NOT EXISTS breeze_calendar_id text;
ALTER TABLE events ADD COLUMN IF NOT EXISTS breeze_missing_since timestamptz;
-- Set by "Keep" on a removed-from-Breeze event, so the sync doesn't flag it again.
ALTER TABLE events ADD COLUMN IF NOT EXISTS breeze_kept boolean NOT NULL DEFAULT false;
ALTER TABLE events ADD COLUMN IF NOT EXISTS synced_at timestamptz;
ALTER TABLE events ADD COLUMN IF NOT EXISTS anchor_date date;
ALTER TABLE events ADD COLUMN IF NOT EXISTS anchor_instance_id text;
CREATE UNIQUE INDEX IF NOT EXISTS events_breeze_instance_idx ON events (breeze_instance_id) WHERE breeze_instance_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS events_breeze_series_idx ON events (breeze_event_id) WHERE source = 'breeze' AND breeze_instance_id IS NULL;
-- How each repeating Breeze event is handled, and who decided it.
CREATE TABLE IF NOT EXISTS breeze_series (
  breeze_event_id  text PRIMARY KEY,
  name             text NOT NULL,
  calendar_id      text NOT NULL,
  mode             text NOT NULL CHECK (mode IN ('series','each','ignore','single')),
  mode_source      text NOT NULL DEFAULT 'auto' CHECK (mode_source IN ('auto','rule','user')),
  became_series_at timestamptz,
  first_seen_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS checklist_rules (
  id           text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  match        text NOT NULL CHECK (match IN ('calendar','name')),
  calendar_id  text,
  name_pattern text NOT NULL DEFAULT '',
  effect       text NOT NULL DEFAULT 'add' CHECK (effect IN ('add','replace')),
  repeat_mode  text CHECK (repeat_mode IN ('series','each','ignore')),
  items        jsonb NOT NULL DEFAULT '[]',
  position     integer NOT NULL DEFAULT 0,
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- One row per Breeze copy of an event: the same Breeze event on several calendars is one Social Posts event.
-- events.breeze_* keep the first copy's ids so existing code keeps working.
CREATE TABLE IF NOT EXISTS breeze_links (
  id                 text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  event_id           text NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  breeze_event_id    text NOT NULL,
  breeze_instance_id text,
  calendar_id        text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS breeze_links_instance_idx ON breeze_links (breeze_instance_id) WHERE breeze_instance_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS breeze_links_series_idx ON breeze_links (breeze_event_id) WHERE breeze_instance_id IS NULL;
CREATE INDEX IF NOT EXISTS breeze_links_event_idx ON breeze_links (event_id);
ALTER TABLE breeze_series ADD COLUMN IF NOT EXISTS merged_into text; -- the primary series' breeze_event_id; NULL for a primary
INSERT INTO breeze_links (event_id, breeze_event_id, breeze_instance_id, calendar_id)
  SELECT id, breeze_event_id, breeze_instance_id, breeze_calendar_id FROM events
   WHERE source = 'breeze' AND breeze_event_id IS NOT NULL AND breeze_calendar_id IS NOT NULL
  ON CONFLICT DO NOTHING;
-- A graphic can belong to an event directly instead of a post: exactly one owner.
ALTER TABLE media_assets ALTER COLUMN content_item_id DROP NOT NULL;
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS event_id text REFERENCES events(id) ON DELETE CASCADE;
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS graphic_type text;
-- The offset a checklist rule made the item with, and whether its date was since moved by hand.
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS rule_days_before integer;
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS due_edited boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS media_assets_event_idx ON media_assets (event_id);
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS rule_days_before integer;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS due_edited boolean NOT NULL DEFAULT false;
-- Event groups: events that recur irregularly share one graphic per type and shared details.
CREATE TABLE IF NOT EXISTS event_groups (
  id         text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name       text NOT NULL,
  details    text NOT NULL DEFAULT '',
  date_tweak boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS event_group_names (
  group_id text NOT NULL REFERENCES event_groups(id) ON DELETE CASCADE,
  name_key text PRIMARY KEY
);
ALTER TABLE events ADD COLUMN IF NOT EXISTS group_id text REFERENCES event_groups(id) ON DELETE SET NULL;
ALTER TABLE events ADD COLUMN IF NOT EXISTS group_source text;
ALTER TABLE events ADD COLUMN IF NOT EXISTS group_excluded boolean NOT NULL DEFAULT false;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'events_group_source_chk') THEN
    ALTER TABLE events ADD CONSTRAINT events_group_source_chk CHECK (group_source IN ('name','hand'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS events_group_idx ON events (group_id);
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS group_id text REFERENCES event_groups(id) ON DELETE RESTRICT;
-- A group's graphics are never removed with it: a group that still has graphics can't be deleted.
-- Earlier builds made this foreign key ON DELETE CASCADE; swap it for RESTRICT once.
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'media_assets'::regclass AND contype = 'f'
              AND confrelid = 'event_groups'::regclass AND confdeltype <> 'r' LOOP
    EXECUTE format('ALTER TABLE media_assets DROP CONSTRAINT %I', r.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'media_assets'::regclass AND contype = 'f'
                    AND confrelid = 'event_groups'::regclass) THEN
    ALTER TABLE media_assets ADD CONSTRAINT media_assets_group_id_fkey
      FOREIGN KEY (group_id) REFERENCES event_groups(id) ON DELETE RESTRICT;
  END IF;
END $$;
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS date_tweak boolean NOT NULL DEFAULT false;
ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_owner_chk;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'media_assets_owner3_chk') THEN
    ALTER TABLE media_assets ADD CONSTRAINT media_assets_owner3_chk
      CHECK ((content_item_id IS NOT NULL)::int + (event_id IS NOT NULL)::int + (group_id IS NOT NULL)::int = 1);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS media_assets_group_idx ON media_assets (group_id);
`;
