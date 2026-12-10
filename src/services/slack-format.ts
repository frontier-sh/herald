import type { Entry, EntryMedia, EntryWithSection } from '../db/schema';

// Pure, dependency-light helpers for building Slack messages and validating
// webhook URLs. Kept free of runtime imports (types only) so it's unit-testable
// in isolation — mirrors the changelog-format.ts split.

// Slack only accepts incoming-webhook posts on this host. Validating against it
// both guards the save form and avoids posting credentials anywhere else.
const SLACK_WEBHOOK_PREFIX = 'https://hooks.slack.com/';

/** A modern Slack incoming-webhook URL, e.g. https://hooks.slack.com/services/T.../B.../X... */
export function isValidSlackWebhookUrl(url: string): boolean {
  return url.startsWith(SLACK_WEBHOOK_PREFIX) && url.length > SLACK_WEBHOOK_PREFIX.length;
}

export interface SlackBranding {
  projectName: string;
  /** Absolute, publicly-fetchable favicon URL, or null to omit the image. */
  faviconUrl: string | null;
  /** Public changelog URL for the "View changelog" button, or null to omit it. */
  changelogUrl: string | null;
  /**
   * Public site origin, used to make entry images absolute. Null (or absent)
   * when no public base URL is known, in which case images are left out.
   */
  siteOrigin?: string | null;
}

/** An image to show in a message, already absolute and Slack-readable. */
export interface SlackImage {
  url: string;
  alt: string;
  caption: string | null;
}

/**
 * The first image of `media` as something Slack can fetch: absolute, and as a
 * PNG when stored as WebP (Slack's image block takes PNG, JPEG and GIF; the
 * image route converts on `?format=png`). Null when there's no image or no
 * public origin to build the URL on.
 */
export function slackImageFor(
  media: EntryMedia[] | undefined,
  siteOrigin: string | null | undefined,
  fallbackAlt: string,
): SlackImage | null {
  const first = media?.[0];
  if (!first || !siteOrigin) return null;
  let url = first.url.startsWith('/') ? `${siteOrigin.replace(/\/+$/, '')}${first.url}` : first.url;
  if (/\.webp$/i.test(url)) url += '?format=png';
  return { url, alt: first.alt || fallbackAlt, caption: first.caption };
}

/** Block Kit `image` block. alt_text is required and capped at 2000 chars. */
function imageBlock(image: SlackImage): Record<string, unknown> {
  const block: Record<string, unknown> = {
    type: 'image',
    image_url: image.url,
    alt_text: image.alt.slice(0, 2000),
  };
  if (image.caption) {
    block.title = { type: 'plain_text', text: image.caption.slice(0, 2000), emoji: true };
  }
  return block;
}

/** Minimal Block Kit message shape we send. */
export interface SlackMessage {
  text: string;
  blocks: unknown[];
}

const CATEGORY_LABELS: Record<string, string> = {
  added: 'Added',
  changed: 'Changed',
  fixed: 'Fixed',
  removed: 'Removed',
  deprecated: 'Deprecated',
  security: 'Security',
};

/**
 * Reduce entry content (which may be markdown/HTML) to a short plain-text
 * excerpt. Slack's `mrkdwn` is not real markdown, so rather than render it
 * imperfectly we strip formatting and post clean prose.
 */
export function plainExcerpt(content: string, max = 280): string {
  const text = content
    .replace(/<[^>]+>/g, ' ') // HTML tags
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links -> label
    .replace(/[*_`#>~]/g, '') // markdown emphasis/heading/quote/code marks
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text;
  return text.slice(0, max).trimEnd() + '…';
}

/** Block Kit `context` block carrying the product branding (and favicon if usable). */
function brandingContext(branding: SlackBranding): Record<string, unknown> {
  const elements: unknown[] = [];
  // Slack fetches image_url server-side, so it must be an absolute public URL
  // (the caller resolves this to the custom favicon or Herald's own icon, and
  // passes null only when no public base URL is known — then we omit the image).
  if (branding.faviconUrl) {
    elements.push({
      type: 'image',
      image_url: branding.faviconUrl,
      alt_text: branding.projectName,
    });
  }
  elements.push({
    type: 'mrkdwn',
    text: `New in *${branding.projectName}*`,
  });
  return { type: 'context', elements };
}

/** Block Kit `actions` block with the "View changelog" button, when we have a URL. */
function viewButton(changelogUrl: string | null): Record<string, unknown> | null {
  if (!changelogUrl) return null;
  return {
    type: 'actions',
    elements: [
      {
        type: 'button',
        text: { type: 'plain_text', text: 'View changelog', emoji: true },
        url: changelogUrl,
      },
    ],
  };
}

export function buildEntryMessage(
  entry: Pick<Entry, 'title' | 'content' | 'category'>,
  branding: SlackBranding,
  image: SlackImage | null = null,
): SlackMessage {
  const categoryLabel = CATEGORY_LABELS[entry.category] ?? entry.category;
  const excerpt = plainExcerpt(entry.content ?? '');

  const blocks: unknown[] = [
    brandingContext(branding),
    { type: 'header', text: { type: 'plain_text', text: entry.title, emoji: true } },
  ];

  const sectionText = excerpt ? `*${categoryLabel}*\n${excerpt}` : `*${categoryLabel}*`;
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: sectionText } });
  if (image) blocks.push(imageBlock(image));

  const button = viewButton(branding.changelogUrl);
  if (button) blocks.push(button);

  return {
    text: `New in ${branding.projectName}: ${entry.title}`,
    blocks,
  };
}

export function buildReleaseMessage(
  version: string,
  entries: Pick<EntryWithSection, 'title' | 'category'>[],
  branding: SlackBranding,
  image: SlackImage | null = null,
): SlackMessage {
  const blocks: unknown[] = [
    brandingContext(branding),
    { type: 'header', text: { type: 'plain_text', text: `New release ${version}`, emoji: true } },
  ];

  if (entries.length > 0) {
    const MAX = 12;
    const lines = entries.slice(0, MAX).map((e) => {
      const label = CATEGORY_LABELS[e.category] ?? e.category;
      return `• *${label}* — ${e.title}`;
    });
    if (entries.length > MAX) {
      lines.push(`…and ${entries.length - MAX} more`);
    }
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } });
  }
  if (image) blocks.push(imageBlock(image));

  const button = viewButton(branding.changelogUrl);
  if (button) blocks.push(button);

  return {
    text: `New release ${version} in ${branding.projectName}`,
    blocks,
  };
}
