import type { FC } from 'hono/jsx';
import type { EntryMedia, EntryWithSection, Section } from '../../db/schema';
import { CATEGORIES } from '../../db/schema';
import { effectiveEntryDate, toDatetimeLocalValue } from '../../services/datetime';

interface EntryFormProps {
  entry?: EntryWithSection;
  sections?: Section[];
  action: string;
  /** When AI features are enabled, offer an "Auto (AI decides)" category. */
  aiEnabled?: boolean;
  /** Configured default timezone; the date field is shown/edited in this zone. */
  timezone?: string;
}

/**
 * The entry's attached images, in display order. Each row carries its URL,
 * alt text and caption as parallel `media_*` fields; reordering and removing
 * just move or drop rows (initMediaEditor in main.ts), and the server rebuilds
 * the list from what's submitted. `media_present` tells it the list was part
 * of the form, so removing every image clears the list rather than being
 * mistaken for "unchanged". Images are attached through the API, so there is
 * nothing to add here.
 */
const MediaEditor: FC<{ media: EntryMedia[] }> = ({ media }) => (
  <div class="form-group">
    <span class="form-label">Images</span>
    <input type="hidden" name="media_present" value="1" />
    <ul class="media-editor" id="media-editor" hidden={media.length === 0}>
      {media.map((m, index) => (
        <li class="media-editor-item">
          <img
            class="media-editor-thumb"
            src={m.url}
            alt=""
            loading="lazy"
            width={m.width ?? undefined}
            height={m.height ?? undefined}
          />
          <div class="media-editor-fields">
            <input type="hidden" name="media_url" value={m.url} />
            <label class="media-editor-field">
              <span class="media-editor-field-label">Alt text</span>
              <input
                type="text"
                name="media_alt"
                class="form-input"
                placeholder="Describe the image"
                value={m.alt}
              />
            </label>
            <label class="media-editor-field">
              <span class="media-editor-field-label">Caption</span>
              <input
                type="text"
                name="media_caption"
                class="form-input"
                placeholder="Optional"
                value={m.caption ?? ''}
              />
            </label>
          </div>
          <div class="media-editor-controls">
            <button
              type="button"
              class="btn btn-ghost btn-sm media-editor-up"
              aria-label="Move image up"
              disabled={index === 0}
            >
              &#9650;
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm media-editor-down"
              aria-label="Move image down"
              disabled={index === media.length - 1}
            >
              &#9660;
            </button>
            <button type="button" class="btn btn-ghost-danger btn-sm media-editor-remove">
              Remove
            </button>
          </div>
        </li>
      ))}
    </ul>
    <p class="form-hint" id="media-editor-empty" hidden={media.length > 0}>
      No images attached. Images are added through the API (<code>media</code> on{' '}
      <code>/api/entries</code>).
    </p>
    {media.length > 0 && (
      <p class="form-hint">
        Shown under the entry text on your changelog, in this order. Changes apply when you save.
      </p>
    )}
  </div>
);

export const EntryForm: FC<EntryFormProps> = ({
  entry,
  sections = [],
  action,
  aiEnabled = false,
  timezone = 'UTC',
}) => {
  const isEditing = !!entry;
  const dateValue = entry ? toDatetimeLocalValue(effectiveEntryDate(entry), timezone) : '';

  return (
    <form method="post" action={action} class="entry-form" id="entry-form">
      <div class="form-group">
        <label for="title" class="form-label">
          Title <span class="text-danger">*</span>
        </label>
        <input
          type="text"
          id="title"
          name="title"
          class="form-input"
          required
          placeholder="What changed?"
          value={entry?.title ?? ''}
        />
      </div>

      <div class="form-row">
        <div class="form-group form-group-half">
          <label for="section-input" class="form-label">
            Section
          </label>
          <div class="section-combo" id="section-combo">
            <input
              type="text"
              id="section-input"
              class="form-input"
              placeholder="e.g. Core, Desktop, API"
              value={entry?.section_name ?? ''}
              autocomplete="off"
            />
            <input type="hidden" id="section-name" name="section_name" value={entry?.section_name ?? ''} />
            <div class="section-combo-dropdown" id="section-dropdown" style="display: none;">
              {/* Populated by JS */}
            </div>
          </div>
          <script
            type="application/json"
            id="section-data"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify(sections.map((s) => s.name)).replace(/<\//g, '<\\/'),
            }}
          />
          <p class="form-hint">Optional. Type to pick or create a section.</p>
        </div>

        <div class="form-group form-group-half">
          <label for="category" class="form-label">
            Category
          </label>
          <select id="category" name="category" class="form-select">
            {aiEnabled && (
              <option value="" selected={!isEditing}>
                Auto (AI decides)
              </option>
            )}
            {CATEGORIES.map((cat) => (
              <option
                value={cat}
                selected={entry?.category === cat}
              >
                {cat.charAt(0).toUpperCase() + cat.slice(1)}
              </option>
            ))}
          </select>
          {aiEnabled && (
            <p class="form-hint">Leave on Auto to let AI pick the category.</p>
          )}
        </div>
      </div>

      <div class="form-group">
        <label for="entry_date" class="form-label">
          Date
        </label>
        <input
          type="datetime-local"
          id="entry_date"
          name="entry_date"
          class="form-input"
          value={dateValue}
        />
        <p class="form-hint">
          When this change happened. Shown and grouped on your public changelog. Times are in {timezone}.
        </p>
      </div>

      <div class="form-group">
        <label for="content-editor" class="form-label">
          Content
        </label>
        <textarea
          id="content-editor"
          name="content_raw"
          class="form-textarea"
          rows={10}
          placeholder="Describe the change in detail... (Markdown supported)"
        >
          {entry?.content ?? ''}
        </textarea>
        <input type="hidden" id="content-hidden" name="content" value={entry?.content ?? ''} />
      </div>

      {isEditing && <MediaEditor media={entry!.media ?? []} />}

      <div class="form-actions">
        <div class="form-actions-left">
          {isEditing && (
            <button
              type="button"
              class="btn btn-danger"
              data-delete-url={`/admin/entries/${entry!.id}/delete`}
              id="delete-btn"
            >
              Delete
            </button>
          )}
        </div>
        <div class="form-actions-right">
          <a href="/admin/entries" class="btn btn-secondary">Cancel</a>
          <button type="submit" name="status" value="draft" class="btn btn-secondary">
            Save Draft
          </button>
          <button type="submit" name="status" value="published" class="btn btn-primary">
            Publish
          </button>
        </div>
      </div>
    </form>
  );
};
