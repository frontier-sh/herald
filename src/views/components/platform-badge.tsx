import type { FC } from 'hono/jsx';

/**
 * The platform a release shipped on, as a small uppercase pill beside its
 * version: the shape of CategoryBadge, coloured from the theme's `--cl-*`
 * tokens (see `.platform-badge` in client/styles/main.css) so it reads in
 * every public theme, light or dark.
 */
export const PlatformBadge: FC<{ platform: string | null | undefined }> = ({ platform }) => {
  if (!platform) return null;
  return <span class="platform-badge">{platform}</span>;
};
