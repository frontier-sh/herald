-- Public pages show only an app's newest updates (the `public_item_limit` app
-- setting). These indexes let "newest N published releases / entries" walk an
-- index instead of reading the whole history on every render.
--
-- The indexed expression is the date the page shows: release_date / entry_date,
-- else published_at, else created_at. Those columns hold mixed formats (some
-- with a UTC offset), and datetime() normalises them to UTC. Queries must use
-- exactly this expression for SQLite to use the index; see
-- src/services/changelog-data.ts.
CREATE INDEX IF NOT EXISTS idx_releases_public_order
  ON releases(app_id, status, datetime(COALESCE(release_date, published_at, created_at)));

CREATE INDEX IF NOT EXISTS idx_entries_public_order
  ON entries(app_id, status, datetime(COALESCE(entry_date, published_at, created_at)));
