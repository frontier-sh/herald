// The published content of one app's public changelog: what the changelog
// page, the embed widget, embed.json and the RSS feed all render.

import type { EntryWithSection } from '../db/schema';
import { listReleases, getRelease, type ReleaseWithEntries } from './releases';
import { listEntries } from './entries';
import { getAllAppSettings } from './settings';
import { resolveThemeId } from './themes';

export type { ReleaseWithEntries };

export async function fetchChangelogData(db: D1Database, appId: number) {
  const settings = await getAllAppSettings(db, appId);
  const projectName = settings['project_name'] || 'Changelog';
  const projectDescription = settings['project_description'] || '';

  const releaseSummaries = await listReleases(db, appId, { status: 'published' });

  const releases: ReleaseWithEntries[] = [];
  for (const r of releaseSummaries) {
    const full = await getRelease(db, appId, r.id);
    if (full) {
      releases.push(full);
    }
  }

  releases.sort((a, b) => {
    const dateA = a.published_at || a.created_at;
    const dateB = b.published_at || b.created_at;
    return new Date(dateB).getTime() - new Date(dateA).getTime();
  });

  const allPublishedEntries = await listEntries(db, appId, { status: 'published' });
  const releaseEntryIds = new Set<number>();
  for (const r of releases) {
    for (const e of r.entries) {
      releaseEntryIds.add(e.id);
    }
  }
  const standaloneEntries: EntryWithSection[] = allPublishedEntries.filter((e) => !releaseEntryIds.has(e.id));

  const logoKey = settings['logo_image_key'] || '';
  const faviconKey = settings['favicon_image_key'] || '';
  const logoUrl = logoKey ? `/images/${logoKey}` : null;
  const faviconUrl = faviconKey ? `/images/${faviconKey}` : null;
  const entryGrouping = (settings['entry_grouping'] as 'category' | 'section') || 'category';

  const theme = resolveThemeId(settings['theme']);
  const primaryColor = settings['primary_color'] || '';
  const timezone = settings['timezone'] || 'UTC';
  const dateGrouping = (settings['date_grouping'] as 'day' | 'month') || 'day';
  const showTitle = settings['show_title'] !== 'false';
  const showDescription = settings['show_description'] !== 'false';
  const hideAttribution = settings['hide_attribution'] === 'true';

  return { projectName, projectDescription, releases, standaloneEntries, logoUrl, faviconUrl, entryGrouping, theme, primaryColor, timezone, dateGrouping, showTitle, showDescription, hideAttribution };
}

