-- A release can name the platform it shipped on (`Mac`, `iPhone & iPad`, ...),
-- so one app can carry several products and readers can filter the public
-- changelog by platform. It belongs to the release, not the entry: one change
-- can ship in several releases on different platforms.
--
-- The column holds the label as typed; the URL value (`?platform=mac`) is
-- derived from it by platformSlug() in src/services/platforms.ts. NULL means
-- no platform, which is every release that existed before this migration.
ALTER TABLE releases ADD COLUMN platform TEXT;

-- Serves the filtered public page: the newest published releases on one
-- platform, walked in the order the page shows them (the same date expression
-- as idx_releases_public_order in 0014; queries must match it exactly). It
-- also covers the list of an app's platforms the page reads on every render.
CREATE INDEX IF NOT EXISTS idx_releases_platform_order
  ON releases(app_id, status, platform, datetime(COALESCE(release_date, published_at, created_at)));
