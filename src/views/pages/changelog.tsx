import type { FC } from 'hono/jsx';
import type { Release, EntryWithSection, EntryMedia, Category } from '../../db/schema';
import { CATEGORIES } from '../../db/schema';
import { marked } from 'marked';
import {
  type DateGrouping,
  bucketLabel,
  dateBucketKey,
  effectiveEntryDate,
  effectiveReleaseDate,
  parseStoredDate,
  toIsoUtc,
} from '../../services/datetime';
import { PlatformBadge } from '../components/platform-badge';

interface ReleaseWithEntries extends Release {
  entries: EntryWithSection[];
}

interface ChangelogProps {
  projectName: string;
  projectDescription: string;
  /** URL prefix of the app being rendered: '' for the default app, else '/slug'. */
  basePath?: string;
  releases: ReleaseWithEntries[];
  standaloneEntries: EntryWithSection[];
  entryGrouping?: 'category' | 'section';
  timezone?: string;
  dateGrouping?: DateGrouping;
  showTitle?: boolean;
  showDescription?: boolean;
  /** Link to the next (older) page of updates, when there is one. */
  olderHref?: string | null;
  /** Link back to the newest updates, on every page but the first. */
  newestHref?: string | null;
  /**
   * The filter row's platforms after "All", newest first, each with the link
   * that filters to it; empty for no row (see platformFilterRow).
   */
  platforms?: { label: string; slug: string; href: string }[];
  /** Link to every platform's updates together (the filter row's "All"). */
  allPlatformsHref?: string;
  /** Slug of the platform this page is filtered to, or null for all. */
  activePlatform?: string | null;
}

interface DateBucket {
  key: string;
  /** Representative (latest) date within the bucket, for the label. */
  date: string;
  releases: ReleaseWithEntries[];
  standalone: EntryWithSection[];
}

// Group releases and standalone entries into date buckets (computed in the
// configured timezone), newest first. Releases come before loose entries within
// a bucket.
function buildDateBuckets(
  releases: ReleaseWithEntries[],
  standaloneEntries: EntryWithSection[],
  timezone: string,
  dateGrouping: DateGrouping,
): DateBucket[] {
  const map = new Map<string, DateBucket>();
  const ensure = (date: string): DateBucket => {
    const key = dateBucketKey(date, timezone, dateGrouping);
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { key, date, releases: [], standalone: [] };
      map.set(key, bucket);
    } else if (parseStoredDate(date).getTime() > parseStoredDate(bucket.date).getTime()) {
      bucket.date = date;
    }
    return bucket;
  };

  for (const release of releases) ensure(effectiveReleaseDate(release)).releases.push(release);
  for (const entry of standaloneEntries) ensure(effectiveEntryDate(entry)).standalone.push(entry);

  return [...map.values()].sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
}

export const CATEGORY_COLORS: Record<Category, { bg: string; text: string }> = {
  added: { bg: '#D1FAE5', text: '#059669' },
  changed: { bg: '#DBEAFE', text: '#2563EB' },
  fixed: { bg: '#EDE9FE', text: '#7C3AED' },
  removed: { bg: '#FEE2E2', text: '#DC2626' },
  deprecated: { bg: '#FEF3C7', text: '#D97706' },
  security: { bg: '#FED7AA', text: '#EA580C' },
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Customise how images render in changelog content:
//  - images always lazy-load;
//  - a lone image on its own line becomes a block <figure>, and its alt text (if
//    any) is surfaced as a <figcaption>. We do this in the paragraph renderer
//    rather than the image renderer because <figure> is block content and is
//    invalid inside the <p> that marked otherwise wraps around it.
//  - an image inline within text stays a plain <img> (no caption).
// Empty alt (EasyMDE's default on drag/drop/paste) yields a caption-less figure.
marked.use({
  renderer: {
    image({ href, title, text }) {
      const src = escapeHtml(href || '');
      const alt = escapeHtml(text || '');
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<img src="${src}" alt="${alt}"${titleAttr} loading="lazy">`;
    },
    paragraph(token) {
      const tokens = token.tokens ?? [];
      const inner = this.parser.parseInline(tokens);
      const only = tokens.length === 1 ? tokens[0] : null;
      if (only && only.type === 'image') {
        const alt = escapeHtml(only.text || '');
        const caption = alt ? `<figcaption>${alt}</figcaption>` : '';
        return `<figure>${inner}${caption}</figure>\n`;
      }
      return `<p>${inner}</p>\n`;
    },
  },
});

export function renderMarkdown(md: string): string {
  if (!md) return '';
  return marked.parse(md, { async: false }) as string;
}

/**
 * An entry's attached images, under its text. One image runs full width;
 * several form a small grid of uniform thumbnails (click to zoom — see
 * initImageLightbox). width/height are set when known so nothing jumps as the
 * lazy-loaded images arrive.
 */
export const EntryMediaView: FC<{ media?: EntryMedia[] }> = ({ media }) => {
  if (!media || media.length === 0) return null;
  const layout = media.length === 1 ? 'entry-media--single' : 'entry-media--gallery';
  return (
    <div class={`entry-media ${layout}`} data-count={String(media.length)}>
      {media.map((m) => (
        <figure class="entry-media-item">
          <img
            src={m.url}
            alt={m.alt}
            loading="lazy"
            decoding="async"
            width={m.width ?? undefined}
            height={m.height ?? undefined}
          />
          {m.caption && <figcaption>{m.caption}</figcaption>}
        </figure>
      ))}
    </div>
  );
};

function groupEntriesByCategory(entries: EntryWithSection[]): Record<string, EntryWithSection[]> {
  const grouped: Record<string, EntryWithSection[]> = {};
  for (const entry of entries) {
    if (!grouped[entry.category]) {
      grouped[entry.category] = [];
    }
    grouped[entry.category].push(entry);
  }
  return grouped;
}

function groupEntriesBySection(entries: EntryWithSection[]): Map<string | null, EntryWithSection[]> {
  const map = new Map<string | null, EntryWithSection[]>();
  for (const entry of entries) {
    const key = entry.section_name || null;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(entry);
  }
  return map;
}

// Collect all unique categories across releases and standalone entries
function collectCategories(releases: ReleaseWithEntries[], standaloneEntries: EntryWithSection[]): Category[] {
  const cats = new Set<Category>();
  for (const r of releases) {
    for (const e of r.entries) {
      cats.add(e.category);
    }
  }
  for (const e of standaloneEntries) {
    cats.add(e.category);
  }
  // Return in canonical order
  return CATEGORIES.filter((c) => cats.has(c));
}

/**
 * Category colours as CSS custom properties rather than hard-coded colours, so
 * each theme decides how to use them (tinted pill, coloured text, dot, ...).
 */
function categoryStyle(category: Category): string {
  const colors = CATEGORY_COLORS[category];
  return `--cat-bg: ${colors.bg}; --cat-text: ${colors.text};`;
}

function categoryLabel(category: Category): string {
  return category.charAt(0).toUpperCase() + category.slice(1);
}

const CategoryGroupEntries: FC<{ entries: EntryWithSection[]; category: Category }> = ({ entries, category }) => (
  <div class="entry-group" data-category={category} style={categoryStyle(category)}>
    <h3 class="entry-group-title">
      <span class="entry-group-badge">{categoryLabel(category)}</span>
    </h3>
    <ul class="entry-group-list">
      {entries.map((entry) => {
        const contentHtml = renderMarkdown(entry.content || '');
        return (
          <li class="entry-group-item">
            <strong class="entry-group-item-title">{entry.title}</strong>
            {contentHtml && (
              <div class="prose entry-group-item-content" dangerouslySetInnerHTML={{ __html: contentHtml }} />
            )}
            <EntryMediaView media={entry.media} />
          </li>
        );
      })}
    </ul>
  </div>
);

export const EntriesByCategoryView: FC<{ entries: EntryWithSection[] }> = ({ entries }) => {
  const grouped = groupEntriesByCategory(entries);
  return (
    <div class="timeline-entries">
      {CATEGORIES.filter((cat) => grouped[cat]).map((cat) => (
        <CategoryGroupEntries entries={grouped[cat]} category={cat} />
      ))}
    </div>
  );
};

export const EntriesBySectionView: FC<{ entries: EntryWithSection[] }> = ({ entries }) => {
  const sectionMap = groupEntriesBySection(entries);
  const sectionEntries: Array<[string | null, EntryWithSection[]]> = [];

  // Named sections first
  for (const [name, sectionEnts] of sectionMap) {
    if (name !== null) sectionEntries.push([name, sectionEnts]);
  }
  // Ungrouped last
  const ungrouped = sectionMap.get(null);
  if (ungrouped) sectionEntries.push([null, ungrouped]);

  return (
    <div class="timeline-entries timeline-entries--sections">
      {sectionEntries.map(([sectionName, sectionEnts]) => (
        <div class="entry-section" data-section={sectionName || 'other'}>
          <h3 class="entry-section-title">{sectionName || 'Other'}</h3>
          <ul class="entry-section-list">
            {sectionEnts.map((entry) => {
              const contentHtml = renderMarkdown(entry.content || '');
              return (
                <li class="entry-section-item" data-category={entry.category} style={categoryStyle(entry.category)}>
                  <span class="entry-section-item-category">{categoryLabel(entry.category)}</span>
                  <span class="entry-section-item-title">{entry.title}</span>
                  {contentHtml && (
                    <div class="prose entry-section-item-content" dangerouslySetInnerHTML={{ __html: contentHtml }} />
                  )}
                  <EntryMediaView media={entry.media} />
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
};

// A single release rendered inside a date bucket: version + title + summary,
// then its entries sub-grouped by category or section.
// `showPlatform` is off on a page filtered to one platform, where every
// release's badge would say the same thing.
const ReleaseBlock: FC<{ release: ReleaseWithEntries; useSection: boolean; basePath: string; showPlatform?: boolean }> = ({ release, useSection, basePath, showPlatform = true }) => {
  const summaryHtml = renderMarkdown(release.summary || '');
  const releaseHref = `${basePath}/releases/${encodeURIComponent(release.version)}`;
  const version = <a href={releaseHref} class="timeline-version timeline-version-link">{release.version}</a>;
  return (
    <article class="timeline-release" id={`release-${release.version}`} data-platform={release.platform ?? undefined}>
      <header class="timeline-release-header">
        {/* Wrapped only when there is a badge, so releases without a platform
            keep exactly the markup they always had. */}
        {showPlatform && release.platform ? (
          <div class="timeline-release-meta">
            {version}
            <PlatformBadge platform={release.platform} />
          </div>
        ) : (
          version
        )}
        {release.title && (
          <h2 class="timeline-release-title">
            <a href={releaseHref}>{release.title}</a>
          </h2>
        )}
      </header>
      {summaryHtml && (
        <div class="prose timeline-summary" dangerouslySetInnerHTML={{ __html: summaryHtml }} />
      )}
      {useSection ? (
        <EntriesBySectionView entries={release.entries} />
      ) : (
        <EntriesByCategoryView entries={release.entries} />
      )}
    </article>
  );
};

export const Changelog: FC<ChangelogProps> = ({
  projectName,
  projectDescription,
  basePath = '',
  releases,
  standaloneEntries,
  entryGrouping = 'category',
  timezone = 'UTC',
  dateGrouping = 'day',
  showTitle = true,
  showDescription = true,
  olderHref = null,
  newestHref = null,
  platforms = [],
  allPlatformsHref = basePath || '/',
  activePlatform = null,
}) => {
  const hasContent = releases.length > 0 || standaloneEntries.length > 0;
  const allCategories = collectCategories(releases, standaloneEntries);
  const useSection = entryGrouping === 'section';
  const buckets = buildDateBuckets(releases, standaloneEntries, timezone, dateGrouping);
  const showHeroTitle = showTitle && !!projectName;
  const showHeroDescription = showDescription && !!projectDescription;
  const heroHasContent = showHeroTitle || showHeroDescription;
  const showFilters = hasContent && !useSection && allCategories.length > 0;
  const showPlatforms = platforms.length > 0;

  return (
    <div class="changelog">
      {/* Title, description and filters together, so a theme can place
          them as one unit (Studio pins them beside the feed). */}
      {(heroHasContent || showFilters || showPlatforms) && (
        <div class="changelog-intro">
          {heroHasContent && (
            <div class="changelog-hero">
              {showHeroTitle && <h1 class="changelog-title">{projectName}</h1>}
              {showHeroDescription && <p class="changelog-subtitle">{projectDescription}</p>}
            </div>
          )}

          {/* Links, not buttons: each platform is its own page (and feed),
              so paging and caching work per platform. Styled as the
              neutral "All" category pill in every theme. */}
          {showPlatforms && (
            <nav class="category-filters platform-filters" aria-label="Platforms">
              <a
                class={`category-pill platform-pill${activePlatform ? '' : ' active'}`}
                data-category="all"
                href={allPlatformsHref}
                aria-current={activePlatform ? undefined : 'page'}
              >
                All
              </a>
              {platforms.map((p) => (
                <a
                  class={`category-pill platform-pill${p.slug === activePlatform ? ' active' : ''}`}
                  data-category="all"
                  data-platform={p.slug}
                  href={p.href}
                  aria-current={p.slug === activePlatform ? 'page' : undefined}
                >
                  {p.label}
                </a>
              ))}
            </nav>
          )}

          {showFilters && (
            <div class="category-filters" id="category-filters">
              <button type="button" class="category-pill active" data-category="all">All</button>
              {allCategories.map((cat) => {
                const colors = CATEGORY_COLORS[cat];
                return (
                  <button
                    type="button"
                    class="category-pill"
                    data-category={cat}
                    style={`--pill-bg: ${colors.bg}; --pill-text: ${colors.text};`}
                  >
                    {categoryLabel(cat)}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {hasContent ? (
        <div class="changelog-timeline">
          <div class="timeline">
            {buckets.map((bucket) => (
              <section class="timeline-item" data-timeline-bucket>
                <div class="timeline-marker" aria-hidden="true"></div>
                {/* The date is a sibling of the content (not inside it) so
                    themes can place it on the rail, above, or in a column. */}
                <div class="timeline-date-cell">
                  <time
                    class="timeline-date timeline-date-heading"
                    datetime={toIsoUtc(bucket.date)}
                    data-herald-date
                    data-format={dateGrouping}
                  >
                    {bucketLabel(bucket.date, timezone, dateGrouping)}
                  </time>
                </div>
                <div class="timeline-content">
                  {bucket.releases.map((release) => (
                    <ReleaseBlock release={release} useSection={useSection} basePath={basePath} showPlatform={!activePlatform} />
                  ))}
                  {bucket.standalone.length > 0 && (
                    <div class="timeline-standalone">
                      {useSection ? (
                        <EntriesBySectionView entries={bucket.standalone} />
                      ) : (
                        <EntriesByCategoryView entries={bucket.standalone} />
                      )}
                    </div>
                  )}
                </div>
              </section>
            ))}
          </div>
        </div>
      ) : newestHref ? (
        <div class="changelog-empty">
          <h2>No older updates</h2>
          <p>You've reached the beginning of the changelog.</p>
        </div>
      ) : (
        <div class="changelog-empty">
          <h2>No updates yet</h2>
          <p>Check back soon for the latest changes and improvements.</p>
        </div>
      )}

      {(olderHref || newestHref) && (
        <nav class="changelog-view-more changelog-pagination" aria-label="More updates">
          {newestHref && (
            <a class="changelog-view-more-link" href={newestHref}>
              &larr; Latest updates
            </a>
          )}
          {olderHref && (
            <a class="changelog-view-more-link" href={olderHref} rel="next">
              Older updates &rarr;
            </a>
          )}
        </nav>
      )}
    </div>
  );
};
