import type { FC } from 'hono/jsx';
import { SettingsSection } from '../components/settings-form';
import { MAX_PLATFORM_LENGTH, MIN_PLATFORMS_FOR_FILTER, platformQuery, type PlatformWithCounts } from '../../services/platforms';

interface PlatformsPageProps {
  /** The app's platforms, in their managed order. */
  platforms: PlatformWithCounts[];
  /** URL prefix of the current app: '' for the default app, else '/slug'. */
  basePath: string;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * The current app's platforms: add, rename, reorder and delete them. Works
 * without JavaScript: every control is its own small form.
 */
export const PlatformsPage: FC<PlatformsPageProps> = ({ platforms, basePath }) => {
  const inUse = platforms.filter((p) => p.published_count > 0).length;
  return (
    <div>
      <div class="page-header">
        <h1>Platforms</h1>
      </div>

      <SettingsSection
        title="Add a platform"
        description="The products you ship this app on, such as Web, Mac or iPhone & iPad. Each release can name one."
      >
        <form method="post" action="/admin/platforms" class="platform-add-form">
          <input
            type="text"
            name="name"
            class="form-input"
            required
            maxlength={MAX_PLATFORM_LENGTH}
            placeholder="e.g. iPhone & iPad"
            autocomplete="off"
            aria-label="Platform name"
          />
          <button type="submit" class="btn btn-primary">
            Add platform
          </button>
        </form>
      </SettingsSection>

      <SettingsSection
        title="Your platforms"
        description={
          inUse >= MIN_PLATFORMS_FOR_FILTER
            ? 'Readers can filter your public changelog by platform, shown in this order. Only platforms with a published release are offered.'
            : `Once ${MIN_PLATFORMS_FOR_FILTER} platforms have a published release, readers can filter your public changelog by them, in this order.`
        }
      >
        {platforms.length > 0 ? (
          <div class="table-container platforms-table-container">
            <table class="apps-table platforms-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th class="apps-col-fit">Filter URL</th>
                  <th class="apps-col-fit apps-col-num">Releases</th>
                  <th class="apps-col-fit apps-col-actions">
                    <span class="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {platforms.map((platform, i) => {
                  const others = platforms.filter((p) => p.id !== platform.id);
                  const href = `${basePath}/${platformQuery(platform.slug)}`;
                  return (
                    <tr>
                      <td>
                        <form method="post" action={`/admin/platforms/${platform.id}`} class="platform-rename-form">
                          <input
                            type="text"
                            name="name"
                            class="form-input"
                            required
                            maxlength={MAX_PLATFORM_LENGTH}
                            value={platform.name}
                            aria-label={`Rename ${platform.name}`}
                          />
                          <button type="submit" class="btn btn-secondary btn-sm">
                            Rename
                          </button>
                        </form>
                      </td>
                      <td class="apps-col-fit">
                        {platform.published_count > 0 ? (
                          <a href={href} target="_blank" rel="noopener" class="apps-url">
                            <code>{platformQuery(platform.slug)}</code>
                          </a>
                        ) : (
                          <code class="platform-url-unused" title="No published release yet">
                            {platformQuery(platform.slug)}
                          </code>
                        )}
                      </td>
                      <td class="apps-col-fit apps-col-num" title={`${plural(platform.published_count, 'published release')}`}>
                        {platform.release_count.toLocaleString('en-US')}
                      </td>
                      <td class="apps-col-fit apps-col-actions">
                        <div class="table-actions">
                          <form method="post" action={`/admin/platforms/${platform.id}/move`}>
                            <input type="hidden" name="direction" value="up" />
                            <button
                              type="submit"
                              class="btn btn-ghost btn-sm"
                              disabled={i === 0}
                              aria-label={`Move ${platform.name} up`}
                              title="Move up"
                            >
                              ↑
                            </button>
                          </form>
                          <form method="post" action={`/admin/platforms/${platform.id}/move`}>
                            <input type="hidden" name="direction" value="down" />
                            <button
                              type="submit"
                              class="btn btn-ghost btn-sm"
                              disabled={i === platforms.length - 1}
                              aria-label={`Move ${platform.name} down`}
                              title="Move down"
                            >
                              ↓
                            </button>
                          </form>
                          <details class="platform-delete">
                            <summary class="btn btn-ghost-danger btn-sm">Delete</summary>
                            <form method="post" action={`/admin/platforms/${platform.id}/delete`} class="platform-delete-form">
                              <p>
                                Delete <strong>{platform.name}</strong>
                                {platform.release_count > 0 ? <>, and its {plural(platform.release_count, 'release')}:</> : '?'}
                              </p>
                              {platform.release_count > 0 ? (
                                <select name="move_to" class="form-select" aria-label="Where its releases go">
                                  <option value="">Keep, with no platform</option>
                                  {others.map((p) => (
                                    <option value={String(p.id)}>Move to {p.name}</option>
                                  ))}
                                </select>
                              ) : null}
                              <button type="submit" class="btn btn-danger btn-sm">
                                Delete platform
                              </button>
                            </form>
                          </details>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div class="empty-state">
            <h3>No platforms yet</h3>
            <p>Add one above, then pick it on a release.</p>
          </div>
        )}
      </SettingsSection>
    </div>
  );
};
