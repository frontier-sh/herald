-- Platforms: the products one app ships (`Web`, `Mac`, `iPhone & iPad`), so
-- readers can filter the public changelog by the one they use. Each app keeps
-- its own list, managed under Platforms in the admin (or /api/platforms), and
-- a release names one of them. The platform belongs to the release, not the
-- entry: one change can ship on the web first, then in the Mac release.
--
-- `slug` is the URL value (`?platform=iphone-ipad`), derived from the name by
-- platformSlug() in src/services/platforms.ts and stored so the public query
-- can filter on it directly. It is unique per app, so `Mac` and `mac` can't
-- both exist. `sort_order` is the order the public filter row shows.
CREATE TABLE IF NOT EXISTS platforms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (app_id, slug)
);

-- NULL means no platform, which is every release that existed before this
-- migration. Deleting a platform clears it from its releases.
ALTER TABLE releases ADD COLUMN platform_id INTEGER REFERENCES platforms(id) ON DELETE SET NULL;

-- Serves the filtered public page: the newest published releases on one
-- platform, walked in the order the page shows them (the same date expression
-- as idx_releases_public_order in 0014; queries must match it exactly). It
-- also answers "which platforms have a published release" for the filter row.
CREATE INDEX IF NOT EXISTS idx_releases_platform_order
  ON releases(app_id, status, platform_id, datetime(COALESCE(release_date, published_at, created_at)));
