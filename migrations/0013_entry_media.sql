-- Entry media: ordered images attached to an entry, kept out of `content` so
-- the AI rewrite and the section/format code never touch them.
--
-- `url` is stored site-relative (`/images/<key>`) and made absolute when it
-- leaves the Worker (API, embed.json, RSS, Slack), so a change of public
-- origin doesn't strand old rows. width/height are the stored image's pixel
-- size when known, so pages can reserve the space before the image loads.
CREATE TABLE IF NOT EXISTS entry_media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  url TEXT NOT NULL,
  alt TEXT NOT NULL DEFAULT '',
  caption TEXT,
  width INTEGER,
  height INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_entry_media_entry ON entry_media(entry_id, position);

-- Which app uploaded which content image. The R2 bucket is shared by every
-- app and content images are keyed by hash, so the same bytes uploaded by two
-- apps are one object with two rows here. Media can only reference an image
-- its own app uploaded (images uploaded before this table existed have no row
-- at all and stay usable by any app).
CREATE TABLE IF NOT EXISTS app_images (
  app_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (app_id, key)
);
CREATE INDEX IF NOT EXISTS idx_app_images_key ON app_images(key);
