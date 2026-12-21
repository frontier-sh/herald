// The public `/embed.json` document: an app's published releases and loose
// entries, for widgets and other sites that render the changelog themselves.

import type { EntryMedia, EntryWithSection } from '../db/schema';
import type { ReleaseWithEntries } from './releases';
import { effectiveEntryDate, effectiveReleaseDate } from './datetime';
import { absoluteMediaUrl } from './media';

export interface EmbedMedia {
  url: string;
  alt: string;
  caption: string | null;
  width: number | null;
  height: number | null;
}

export interface EmbedEntry {
  id: number;
  title: string;
  content: string;
  category: string;
  section: string | null;
  published_at: string | null;
  date: string;
  /** Always present; empty when the entry has no images. */
  media: EmbedMedia[];
}

/** Media with absolute URLs, so consumers on other sites can load it. */
export function embedMedia(media: EntryMedia[] | undefined, origin: string): EmbedMedia[] {
  return (media ?? []).map((m) => ({
    url: absoluteMediaUrl(m.url, origin),
    alt: m.alt,
    caption: m.caption,
    width: m.width,
    height: m.height,
  }));
}

export function embedEntry(e: EntryWithSection, origin: string): EmbedEntry {
  return {
    id: e.id,
    title: e.title,
    content: e.content,
    category: e.category,
    section: e.section_name,
    published_at: e.published_at,
    date: effectiveEntryDate(e),
    media: embedMedia(e.media, origin),
  };
}

export interface EmbedJsonInput {
  projectName: string;
  projectDescription: string;
  entryGrouping: string;
  timezone: string;
  dateGrouping: string;
  releases: ReleaseWithEntries[];
  standaloneEntries: EntryWithSection[];
}

/**
 * `origin` is the site origin (images live at its root); `changelogUrl` is the
 * app's public page, origin plus the app's base path. `nextUrl` is the next
 * (older) page of this document, or null on the last page.
 */
export function buildEmbedJson(
  data: EmbedJsonInput,
  origin: string,
  changelogUrl: string,
  nextUrl: string | null = null,
) {
  return {
    projectName: data.projectName,
    projectDescription: data.projectDescription,
    changelogUrl,
    entryGrouping: data.entryGrouping,
    timezone: data.timezone,
    dateGrouping: data.dateGrouping,
    releases: data.releases.map((r) => ({
      id: r.id,
      version: r.version,
      title: r.title,
      summary: r.summary,
      // The label as stored (`iPhone & iPad`), or null.
      platform: r.platform ?? null,
      published_at: r.published_at,
      date: effectiveReleaseDate(r),
      url: `${changelogUrl}/releases/${encodeURIComponent(r.version)}`,
      entries: r.entries.map((e) => embedEntry(e, origin)),
    })),
    standaloneEntries: data.standaloneEntries.map((e) => embedEntry(e, origin)),
    nextUrl,
  };
}
