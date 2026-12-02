-- Idempotent seed of the hub "Your Apps" registry.
--
-- Runs in TWO situations, safely in both (ON CONFLICT DO NOTHING):
--   1. On a fresh Postgres volume, via /docker-entrypoint-initdb.d (after
--      02-hub-schema.sql has created the apps table).
--   2. On every `docker compose up`, via the one-shot db-init service, so a new
--      app registers against a LIVE hub DB without any manual INSERT.
--
-- To add an app: append a row below. Existing rows are never overwritten, so
-- edits to a name/icon here won't propagate to an already-seeded row (change
-- those with an explicit UPDATE if needed).
\connect hub

-- `url` marks an app hosted outside <subdomain>.<BASE_DOMAIN>: the hub links to
-- it but never puts it behind forward-auth. The hub also adds this column on
-- boot (users/schema.ts); whichever runs first wins, both are idempotent.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS url text;

INSERT INTO apps (slug, name, subdomain, icon) VALUES
  ('whoami',          'Who Am I',        'whoami',    '👤'),
  ('social-posts',    'Social Posts',    'social',    '📣'),
  ('approvals',       'Approvals',       'approvals', '✅'),
  ('meeting-minutes', 'Meeting Minutes', 'minutes',   '📝'),
  ('expenses',        'Expenses',        'expenses',  '🧾'),
  ('narthex-tv',      'Narthex TV',      'tv',        '📺'),
  ('site-previews',   'Website Previews', 'previews', '🎨'),
  ('pco-bridge',      'Breeze → PCO',    'pco',       '🔄')
ON CONFLICT (slug) DO NOTHING;

-- External: the content admin protects itself with Google sign-in. Nobody is
-- granted it automatically; an administrator ticks it per person on /admin/users.
INSERT INTO apps (slug, name, subdomain, icon, url) VALUES
  ('content', 'Content Admin', 'content', '✍️', 'https://content.grmc.app')
ON CONFLICT (slug) DO NOTHING;
