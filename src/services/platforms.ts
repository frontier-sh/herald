// Release platforms: the product a release shipped on (`Mac`, `iPhone & iPad`,
// `Web`), so one app can carry several and readers can filter by one.
//
// The platform belongs to the release, not the entry: one change is one entry
// that can sit in several releases (web first, then Mac, then iPhone). The
// release stores the label as typed; URLs (`?platform=iphone-ipad`) use the
// slug platformSlug() derives from it. Two labels with the same slug (`Mac`
// and `mac`) are the same platform. No runtime imports, so the cache module
// can use it and it stays testable under `node --test`.

/** The longest label a release can carry. */
export const MAX_PLATFORM_LENGTH = 40;

/**
 * The URL value of a platform label: lowercased, every run of characters
 * other than a-z and 0-9 turned into one `-`, and trimmed of `-` at both ends.
 * `iPhone & iPad` → `iphone-ipad`.
 */
export function platformSlug(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export type PlatformInput = { ok: true; value: string | null } | { ok: false; error: string };

/**
 * A submitted platform, as it will be stored: trimmed, with empty (or `null`)
 * meaning no platform. Refuses anything that isn't a string, is longer than
 * MAX_PLATFORM_LENGTH, or has no letter or digit to make a URL from.
 */
export function parsePlatformInput(raw: unknown, field = 'platform'): PlatformInput {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: `${field} must be a string or null` };
  const value = raw.trim();
  if (!value) return { ok: true, value: null };
  if (value.length > MAX_PLATFORM_LENGTH) {
    return { ok: false, error: `${field} must be at most ${MAX_PLATFORM_LENGTH} characters` };
  }
  if (!platformSlug(value)) {
    return { ok: false, error: `${field} must contain a letter or digit` };
  }
  return { ok: true, value };
}

/** One platform of an app's public changelog, as the filter row offers it. */
export interface PlatformChoice {
  label: string;
  slug: string;
  /** Every stored label with this slug (`Mac`, `mac`), for the filtered query. */
  labels: string[];
}

/** Per-label summary of an app's published releases (see readPlatformRows). */
export interface PlatformRow {
  platform: string;
  /** datetime() of the label's newest release, or null when none is readable. */
  latest: string | null;
  /** The highest release id with the label, to break ties in `latest`. */
  latest_id: number;
}

/**
 * The platforms of an app, newest first: ordered by each one's newest
 * published release, and named by the label that release uses. Labels that
 * share a slug collapse into one choice.
 */
export function platformChoices(rows: PlatformRow[]): PlatformChoice[] {
  const newer = (a: PlatformRow, b: PlatformRow) => {
    const da = a.latest ?? '';
    const db = b.latest ?? '';
    return da !== db ? da > db : a.latest_id > b.latest_id;
  };
  const bySlug = new Map<string, { newest: PlatformRow; labels: string[] }>();
  for (const row of rows) {
    const slug = platformSlug(row.platform);
    if (!slug) continue;
    const seen = bySlug.get(slug);
    if (!seen) bySlug.set(slug, { newest: row, labels: [row.platform] });
    else {
      seen.labels.push(row.platform);
      if (newer(row, seen.newest)) seen.newest = row;
    }
  }
  return [...bySlug.entries()]
    .sort(([, a], [, b]) => (newer(a.newest, b.newest) ? -1 : newer(b.newest, a.newest) ? 1 : 0))
    .map(([slug, { newest, labels }]) => ({ label: newest.platform, slug, labels }));
}

/** Platforms it takes before the public page offers a filter row. */
export const MIN_PLATFORMS_FOR_FILTER = 2;

/**
 * The platforms the public page's filter row offers after its "All": every
 * one of them from MIN_PLATFORMS_FOR_FILTER up, else none. One platform is
 * nothing to choose between, so apps that don't use platforms (or use one)
 * look exactly as they did before platforms existed.
 */
export function platformFilterRow<T extends Pick<PlatformChoice, 'slug'>>(platforms: T[]): T[] {
  return platforms.length >= MIN_PLATFORMS_FOR_FILTER ? platforms : [];
}

/** The query string that filters a public page to one platform, or ''. */
export function platformQuery(slug: string | null | undefined): string {
  return slug ? `?platform=${encodeURIComponent(slug)}` : '';
}
