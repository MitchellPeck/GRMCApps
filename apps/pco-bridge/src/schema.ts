// DDL run on boot (idempotent). See the design spec, Part 1.
// start_local/end_local are wall-clock "YYYY-MM-DD HH:MM" in the configured timezone.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key        text PRIMARY KEY,
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS calendar_map (
  breeze_calendar_id text PRIMARY KEY,
  breeze_name        text NOT NULL,
  pco_calendar_id    text NOT NULL DEFAULT '',
  pco_calendar_name  text NOT NULL DEFAULT '',
  ignored            boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS runs (
  id          bigserial PRIMARY KEY,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  ok          boolean,
  error       text NOT NULL DEFAULT '',
  -- The calendar mapping this check read (see mappingKey); a later change disables downloads.
  mapping     text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS breeze_events (
  instance_id text PRIMARY KEY,
  series_id   text NOT NULL,
  calendar_id text NOT NULL,
  name        text NOT NULL,
  start_local text NOT NULL,
  end_local   text,
  all_day      boolean NOT NULL,
  location_ids text[] NOT NULL DEFAULT '{}'
);

-- Breeze gives location ids only; the user names each one once.
CREATE TABLE IF NOT EXISTS breeze_locations (
  location_id text PRIMARY KEY,
  name        text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS breeze_forms (
  form_id    text PRIMARY KEY,
  name       text NOT NULL,
  slug       text NOT NULL,
  created_on text NOT NULL
);

-- No row = not yet sorted by the user.
CREATE TABLE IF NOT EXISTS form_choices (
  form_id text PRIMARY KEY,
  counts  boolean NOT NULL
);

CREATE TABLE IF NOT EXISTS pco_instances (
  id          text PRIMARY KEY,
  event_id    text NOT NULL,
  calendar_id text NOT NULL,
  name        text NOT NULL,
  start_local text NOT NULL,
  all_day     boolean NOT NULL,
  url         text NOT NULL
);

CREATE TABLE IF NOT EXISTS pco_signups (
  id   text PRIMARY KEY,
  name text NOT NULL,
  url  text NOT NULL
);

CREATE TABLE IF NOT EXISTS downloads (
  id          bigserial PRIMARY KEY,
  calendar_id text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz
);

CREATE TABLE IF NOT EXISTS event_links (
  breeze_instance_id text PRIMARY KEY,
  state              text NOT NULL CHECK (state IN ('sent','linked')),
  download_id        bigint REFERENCES downloads(id),
  sent_at            timestamptz,
  pco_instance_id    text,
  pco_event_id       text,
  snapshot           jsonb NOT NULL,
  linked_at          timestamptz,
  -- The Breeze calendar the event was on, to tell "removed" from "calendar no longer synced".
  breeze_calendar_id text NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS not_same (
  breeze_instance_id text NOT NULL,
  pco_instance_id    text NOT NULL,
  PRIMARY KEY (breeze_instance_id, pco_instance_id)
);

-- Forms use "form:<id>" in not_same.breeze_instance_id.
CREATE TABLE IF NOT EXISTS form_links (
  form_id       text PRIMARY KEY,
  pco_signup_id text NOT NULL,
  linked_at     timestamptz NOT NULL DEFAULT now()
);

-- ── Part 2: people ──────────────────────────────────────────────────────────
-- sent: what the helper last wrote, or found matching at link time (SentState).
CREATE TABLE IF NOT EXISTS person_links (
  breeze_id     text PRIMARY KEY,
  pco_id        text UNIQUE NOT NULL,
  linked_at     timestamptz NOT NULL DEFAULT now(),
  sent          jsonb NOT NULL,
  missing_since timestamptz
);

CREATE TABLE IF NOT EXISTS person_review (
  breeze_id  text PRIMARY KEY,
  kind       text NOT NULL CHECK (kind IN ('candidates','breeze_only')),
  candidates jsonb NOT NULL DEFAULT '[]',
  decided    text
);

-- The last complete Breeze read (counts, shrink guard).
CREATE TABLE IF NOT EXISTS people_snapshot (
  breeze_id text PRIMARY KEY,
  data      jsonb NOT NULL
);

-- target: skip | attr:<pco attribute> | custom:<FieldDefinition id> | membership | emails | phones | addresses
CREATE TABLE IF NOT EXISTS field_map (
  breeze_field_id text PRIMARY KEY,
  breeze_name     text NOT NULL,
  target          text NOT NULL DEFAULT 'skip'
);

CREATE TABLE IF NOT EXISTS value_map (
  breeze_field_id text NOT NULL,
  breeze_value    text NOT NULL,
  pco_value       text NOT NULL,
  PRIMARY KEY (breeze_field_id, breeze_value)
);

CREATE TABLE IF NOT EXISTS people_held (
  breeze_id  text PRIMARY KEY,
  reason     text NOT NULL,
  ops        jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS people_changes (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  breeze_id  text NOT NULL,
  name       text NOT NULL,
  what       text NOT NULL,
  from_value text,
  to_value   text
);

-- The Breeze photo last tried for each person; a new photo in Breeze has a new path.
CREATE TABLE IF NOT EXISTS person_photos (
  breeze_id text PRIMARY KEY,
  pco_id    text NOT NULL,
  path      text NOT NULL,
  ok        boolean NOT NULL,
  error     text NOT NULL DEFAULT '',
  tries     integer NOT NULL DEFAULT 1,
  at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS people_errors (
  breeze_id text PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  message   text NOT NULL
);

CREATE TABLE IF NOT EXISTS people_runs (
  id          bigserial PRIMARY KEY,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  ok          boolean,
  error       text NOT NULL DEFAULT '',
  read_count  integer,
  changed     integer,
  held        integer,
  held_all    boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS family_links (
  breeze_family_id text PRIMARY KEY,
  pco_household_id text NOT NULL,
  sent_members     jsonb NOT NULL DEFAULT '[]',
  sent_primary     text
);
`;
