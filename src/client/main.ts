// Herald client-side JavaScript
// EasyMDE initialization, form handlers, flash messages, delete confirmation

import './styles/main.css';
// The slug the browser previews has to be byte-for-byte what the server would
// store, so both sides share one implementation. `apps.ts` has no runtime
// imports (its D1 helpers are tree-shaken out of this bundle), so pulling it in
// here costs nothing and can't drag server-only code into the client.
import { slugify, liveSlugInput } from '../services/apps';

document.addEventListener('DOMContentLoaded', () => {
  initEasyMDE();
  initSummaryEasyMDE();
  initFlashMessages();
  initDeleteConfirmation();
  initFormSync();
  initReleaseFormSync();
  initEntrySortControls();
  initMediaEditor();
  initCategoryFilters();
  initCopyButtons();
  initToggleSwitches();
  initAiToggleVisibility();
  initAiTestButton();
  initDeleteKeyButtons();
  initAppSwitcher();
  initSlugFields();
  initDeleteAppButtons();
  initCustomiseTabs();
  initBrandUploaders();
  initSectionCombo();
  initThemePicker();
  initPrimaryColor();
  initVisibilityToggles();
  initSlackSettings();
  initGenerateMode();
  initGenerateSelectAll();
  initLocalDates();
  initImageLightbox();
});

/**
 * Re-localise server-rendered dates to the visitor's own timezone/locale.
 *
 * The server renders dates in the admin-configured timezone (which also drives
 * the date grouping). This only rewrites the visible label of each
 * `<time data-herald-date>` element to the visitor's local time — it does NOT
 * re-bucket the timeline, so on rare occasions a label may sit under a bucket
 * computed for a different day. That trade-off keeps the page edge-cacheable.
 */
function initLocalDates(): void {
  const els = document.querySelectorAll<HTMLTimeElement>('time[data-herald-date]');
  if (els.length === 0) return;

  els.forEach((el) => {
    const iso = el.getAttribute('datetime');
    if (!iso) return;
    const date = new Date(iso);
    if (isNaN(date.getTime())) return;

    const format = el.getAttribute('data-format') === 'month' ? 'month' : 'day';
    const opts: Intl.DateTimeFormatOptions =
      format === 'month'
        ? { year: 'numeric', month: 'long' }
        : { year: 'numeric', month: 'long', day: 'numeric' };

    try {
      el.textContent = new Intl.DateTimeFormat(undefined, opts).format(date);
    } catch {
      /* keep server-rendered fallback */
    }
  });
}

/**
 * Click-to-zoom lightbox for images embedded in changelog content.
 *
 * Covers images in markdown content (`.prose`) and attached entry media
 * (`.entry-media`), so it only runs on the public changelog and release-detail
 * pages and is a no-op elsewhere (admin, editor). The enlarged view reuses the same image source: content images are
 * already optimised to <=1920px, so no separate full-res asset is needed.
 */
function initImageLightbox(): void {
  const imgs = document.querySelectorAll<HTMLImageElement>('.prose img, .entry-media img');
  if (imgs.length === 0) return;

  let overlay: HTMLDivElement | null = null;

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') close();
  };

  function close(): void {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    document.body.style.overflow = '';
    document.removeEventListener('keydown', onKey);
  }

  function open(src: string, alt: string): void {
    overlay = document.createElement('div');
    overlay.className = 'herald-lightbox';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', alt || 'Image preview');

    const big = document.createElement('img');
    big.src = src;
    big.alt = alt;
    overlay.appendChild(big);

    // Click anywhere (including the image) closes the lightbox.
    overlay.addEventListener('click', close);

    document.body.appendChild(overlay);
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey);
  }

  imgs.forEach((img) => {
    // Make each image a keyboard-operable trigger so the lightbox is reachable
    // without a mouse (matching its role=dialog / Escape handling).
    img.setAttribute('role', 'button');
    img.setAttribute('tabindex', '0');
    img.addEventListener('click', () => open(img.currentSrc || img.src, img.alt));
    img.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open(img.currentSrc || img.src, img.alt);
      }
    });
  });
}

/**
 * Upload an image to the server for use in markdown editors.
 */
function uploadImageHandler(
  file: File,
  onSuccess: (url: string) => void,
  onError: (error: string) => void,
): void {
  const formData = new FormData();
  formData.append('file', file);

  fetch('/admin/images/upload', {
    method: 'POST',
    body: formData,
  })
    .then((res) => {
      if (!res.ok) {
        return res.json().then((data: any) => {
          throw new Error(data.error || 'Upload failed');
        });
      }
      return res.json();
    })
    .then((data: any) => {
      onSuccess(data.url);
    })
    .catch((err) => {
      onError(err.message || 'Image upload failed');
    });
}

/**
 * Initialize EasyMDE on the content editor textarea if present.
 */
function initEasyMDE(): void {
  const textarea = document.getElementById('content-editor') as HTMLTextAreaElement | null;
  if (!textarea) return;

  // EasyMDE is loaded from CDN as a global
  const EasyMDE = (window as any).EasyMDE;
  if (!EasyMDE) return;

  const editor = new EasyMDE({
    element: textarea,
    spellChecker: false,
    autosave: {
      enabled: false,
    },
    // Cap the editor height so long entries scroll internally instead of
    // growing to fill the whole screen.
    maxHeight: '400px',
    status: ['lines', 'words'],
    placeholder: 'Describe the change in detail... (Markdown supported)',
    uploadImage: true,
    imageMaxSize: 5 * 1024 * 1024,
    imageAccept: 'image/png, image/jpeg, image/gif, image/webp',
    imageUploadFunction: uploadImageHandler,
    toolbar: [
      'bold',
      'italic',
      'heading',
      '|',
      'unordered-list',
      'ordered-list',
      '|',
      'link',
      'image',
      'upload-image',
      'code',
      'quote',
      '|',
      'preview',
      'guide',
    ],
  });

  // Store editor reference on window for form sync
  (window as any).__heraldEditor = editor;
}

/**
 * Initialize EasyMDE on the summary editor textarea if present (for releases).
 */
function initSummaryEasyMDE(): void {
  const textarea = document.getElementById('summary-editor') as HTMLTextAreaElement | null;
  if (!textarea) return;

  const EasyMDE = (window as any).EasyMDE;
  if (!EasyMDE) return;

  const editor = new EasyMDE({
    element: textarea,
    spellChecker: false,
    autosave: {
      enabled: false,
    },
    // Cap the editor height so long summaries scroll internally instead of
    // growing to fill the whole screen.
    maxHeight: '400px',
    status: ['lines', 'words'],
    placeholder: 'Describe this release... (Markdown supported)',
    uploadImage: true,
    imageMaxSize: 5 * 1024 * 1024,
    imageAccept: 'image/png, image/jpeg, image/gif, image/webp',
    imageUploadFunction: uploadImageHandler,
    toolbar: [
      'bold',
      'italic',
      'heading',
      '|',
      'unordered-list',
      'ordered-list',
      '|',
      'link',
      'image',
      'upload-image',
      'code',
      'quote',
      '|',
      'preview',
      'guide',
    ],
  });

  // Store summary editor reference
  (window as any).__heraldSummaryEditor = editor;
}

/**
 * Sync EasyMDE content to the hidden form field before submit.
 */
function initFormSync(): void {
  const form = document.getElementById('entry-form') as HTMLFormElement | null;
  if (!form) return;

  form.addEventListener('submit', () => {
    const editor = (window as any).__heraldEditor;
    const hiddenInput = document.getElementById('content-hidden') as HTMLInputElement | null;

    if (editor && hiddenInput) {
      hiddenInput.value = editor.value();
    }
  });
}

/**
 * Sync release form: summary EasyMDE content and entry order to hidden fields.
 */
function initReleaseFormSync(): void {
  const form = document.getElementById('release-form') as HTMLFormElement | null;
  if (!form) return;

  form.addEventListener('submit', () => {
    // Sync summary editor
    const summaryEditor = (window as any).__heraldSummaryEditor;
    const summaryHidden = document.getElementById('summary-hidden') as HTMLInputElement | null;
    if (summaryEditor && summaryHidden) {
      summaryHidden.value = summaryEditor.value();
    }

    // Sync entry order from sort list
    const sortList = document.getElementById('entry-sort-list');
    const entryOrder = document.getElementById('entry-order') as HTMLInputElement | null;
    if (sortList && entryOrder) {
      const items = sortList.querySelectorAll('.entry-sort-item');
      const ids: string[] = [];
      items.forEach((item) => {
        const id = (item as HTMLElement).getAttribute('data-entry-id');
        if (id) ids.push(id);
      });
      entryOrder.value = ids.join(',');
    }

    // If no sort list, collect from checkboxes
    if (!sortList && entryOrder) {
      const checkboxes = form.querySelectorAll('input[name="entry_ids"]:checked');
      const ids: string[] = [];
      checkboxes.forEach((cb) => {
        ids.push((cb as HTMLInputElement).value);
      });
      entryOrder.value = ids.join(',');
    }
  });
}

/**
 * Entry sort controls: move entries up/down in the release order.
 */
function initEntrySortControls(): void {
  const sortList = document.getElementById('entry-sort-list');
  if (!sortList) return;

  sortList.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const button = target.closest('.entry-sort-up, .entry-sort-down') as HTMLButtonElement | null;
    if (!button) return;

    const item = button.closest('.entry-sort-item') as HTMLElement | null;
    if (!item) return;

    const isUp = button.classList.contains('entry-sort-up');

    if (isUp) {
      const prev = item.previousElementSibling;
      if (prev) {
        sortList.insertBefore(item, prev);
      }
    } else {
      const next = item.nextElementSibling;
      if (next) {
        sortList.insertBefore(next, item);
      }
    }

    // Update button disabled states
    updateSortButtons(sortList);
  });
}

/**
 * Entry form image list: move images up/down or remove them. Rows carry their
 * own media_* fields, so the submitted order is simply the DOM order.
 */
function initMediaEditor(): void {
  const list = document.getElementById('media-editor');
  if (!list) return;
  const empty = document.getElementById('media-editor-empty');

  const refresh = (): void => {
    const items = list.querySelectorAll<HTMLElement>('.media-editor-item');
    items.forEach((item, index) => {
      const up = item.querySelector<HTMLButtonElement>('.media-editor-up');
      const down = item.querySelector<HTMLButtonElement>('.media-editor-down');
      if (up) up.disabled = index === 0;
      if (down) down.disabled = index === items.length - 1;
    });
    list.hidden = items.length === 0;
    if (empty) empty.hidden = items.length > 0;
  };

  list.addEventListener('click', (e) => {
    const button = (e.target as HTMLElement).closest('button');
    const item = button?.closest<HTMLElement>('.media-editor-item');
    if (!button || !item) return;

    if (button.classList.contains('media-editor-remove')) {
      // Keep focus in the list for keyboard users: next row, else previous.
      const neighbour = (item.nextElementSibling ?? item.previousElementSibling) as HTMLElement | null;
      item.remove();
      neighbour?.querySelector<HTMLButtonElement>('.media-editor-remove')?.focus();
    } else if (button.classList.contains('media-editor-up') && item.previousElementSibling) {
      list.insertBefore(item, item.previousElementSibling);
      button.focus();
    } else if (button.classList.contains('media-editor-down') && item.nextElementSibling) {
      list.insertBefore(item.nextElementSibling, item);
      button.focus();
    }
    refresh();
  });
}

function updateSortButtons(sortList: HTMLElement): void {
  const items = sortList.querySelectorAll('.entry-sort-item');
  items.forEach((item, index) => {
    const upBtn = item.querySelector('.entry-sort-up') as HTMLButtonElement | null;
    const downBtn = item.querySelector('.entry-sort-down') as HTMLButtonElement | null;
    if (upBtn) upBtn.disabled = index === 0;
    if (downBtn) downBtn.disabled = index === items.length - 1;
  });
}

/**
 * Category filter pills on the public changelog page.
 * Shows/hides entry groups based on the selected category.
 */
function initCategoryFilters(): void {
  const filtersContainer = document.getElementById('category-filters');
  if (!filtersContainer) return;

  const pills = filtersContainer.querySelectorAll('.category-pill');
  const entryGroups = document.querySelectorAll('.entry-group');

  pills.forEach((pill) => {
    pill.addEventListener('click', () => {
      const category = (pill as HTMLElement).getAttribute('data-category');

      // Update active state
      pills.forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');

      // Show/hide entry groups
      entryGroups.forEach((group) => {
        const groupCategory = (group as HTMLElement).getAttribute('data-category');
        if (category === 'all' || groupCategory === category) {
          (group as HTMLElement).style.display = '';
        } else {
          (group as HTMLElement).style.display = 'none';
        }
      });

      // Hide date buckets that no longer contain any visible entry group so we
      // don't leave orphaned date headers behind.
      document.querySelectorAll<HTMLElement>('[data-timeline-bucket]').forEach((bucket) => {
        const hasVisible = Array.from(bucket.querySelectorAll<HTMLElement>('.entry-group')).some(
          (g) => g.style.display !== 'none',
        );
        bucket.style.display = category === 'all' || hasVisible ? '' : 'none';
      });
    });
  });
}

/**
 * Flash message auto-dismiss after 5 seconds and close button handler.
 */
function initFlashMessages(): void {
  const flashMessages = document.querySelectorAll('[data-flash]');

  flashMessages.forEach((flash) => {
    // Auto-dismiss after 5 seconds
    setTimeout(() => {
      (flash as HTMLElement).style.opacity = '0';
      setTimeout(() => {
        (flash as HTMLElement).remove();
      }, 300);
    }, 5000);

    // Close button
    const closeBtn = flash.querySelector('[data-flash-close]');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        (flash as HTMLElement).style.opacity = '0';
        setTimeout(() => {
          (flash as HTMLElement).remove();
        }, 300);
      });
    }
  });
}

/**
 * Delete confirmation dialog for entry/release deletion.
 */
function initDeleteConfirmation(): void {
  const deleteBtn = document.getElementById('delete-btn');
  if (!deleteBtn) return;

  deleteBtn.addEventListener('click', () => {
    const deleteUrl = deleteBtn.getAttribute('data-delete-url');
    if (!deleteUrl) return;

    const confirmed = window.confirm(
      'Are you sure you want to delete this? This action cannot be undone.',
    );

    if (confirmed) {
      // Create and submit a hidden form to POST to the delete URL
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = deleteUrl;
      document.body.appendChild(form);
      form.submit();
    }
  });
}

/**
 * Copy-to-clipboard for API keys and other copyable content.
 */
function initCopyButtons(): void {
  const copyButtons = document.querySelectorAll<HTMLButtonElement>('[data-copy-target]');

  copyButtons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-copy-target');
      if (!targetId) return;

      const targetEl = document.getElementById(targetId);
      if (!targetEl) return;

      const text = targetEl.textContent || '';

      try {
        await navigator.clipboard.writeText(text);
        const originalText = btn.textContent;
        btn.textContent = 'Copied!';
        btn.classList.add('btn-copy-success');
        setTimeout(() => {
          btn.textContent = originalText;
          btn.classList.remove('btn-copy-success');
        }, 2000);
      } catch {
        // Fallback for older browsers
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);

        const originalText = btn.textContent;
        btn.textContent = 'Copied!';
        btn.classList.add('btn-copy-success');
        setTimeout(() => {
          btn.textContent = originalText;
          btn.classList.remove('btn-copy-success');
        }, 2000);
      }
    });
  });
}

/**
 * Toggle switches that auto-submit their parent form on change.
 */
function initToggleSwitches(): void {
  const toggleInputs = document.querySelectorAll<HTMLInputElement>('[data-toggle-submit]');

  toggleInputs.forEach((input) => {
    input.addEventListener('change', () => {
      const form = input.closest('form');
      if (form) {
        form.submit();
      }
    });
  });
}

/**
 * Show/hide AI options based on the AI enabled toggle.
 */
function initAiToggleVisibility(): void {
  const toggle = document.querySelector<HTMLInputElement>('input[name="ai_enabled"]');
  const aiOptions = document.getElementById('ai-options');
  if (!toggle || !aiOptions) return;

  toggle.addEventListener('change', () => {
    aiOptions.style.display = toggle.checked ? '' : 'none';
  });
}

/**
 * AI test button: sends a test request and displays the result.
 * Sends the currently selected model and personality from the dropdowns
 * so the user can compare models without saving first.
 */
function initAiTestButton(): void {
  const testBtn = document.getElementById('ai-test-btn');
  if (!testBtn) return;

  testBtn.addEventListener('click', async () => {
    const resultContainer = document.getElementById('ai-test-result');
    const resultOutput = document.getElementById('ai-test-output');
    if (!resultContainer || !resultOutput) return;

    // Only the personality is picked on this page — the model is an
    // instance-wide setting, so the server uses the one it has on file.
    const personalitySelect = document.getElementById('ai_personality') as HTMLSelectElement | null;
    const personality = personalitySelect?.value || 'neutral';

    // Show loading state
    testBtn.setAttribute('disabled', 'true');
    testBtn.textContent = 'Testing...';
    resultContainer.style.display = 'block';
    resultOutput.textContent = 'Running AI test...';

    try {
      const response = await fetch('/admin/settings/ai/test', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ personality }),
      });

      const data = await response.json() as { success: boolean; result?: string; error?: string };

      if (data.success) {
        resultOutput.textContent = data.result || 'No response received.';
        resultContainer.classList.remove('ai-test-error');
        resultContainer.classList.add('ai-test-success');
      } else {
        resultOutput.textContent = data.error || 'AI test failed.';
        resultContainer.classList.remove('ai-test-success');
        resultContainer.classList.add('ai-test-error');
      }
    } catch (err) {
      resultOutput.textContent = 'Failed to connect to AI test endpoint.';
      resultContainer.classList.remove('ai-test-success');
      resultContainer.classList.add('ai-test-error');
    } finally {
      testBtn.removeAttribute('disabled');
      testBtn.textContent = 'Test AI';
    }
  });
}

/**
 * Delete confirmation for API keys.
 */
function initDeleteKeyButtons(): void {
  const deleteButtons = document.querySelectorAll<HTMLButtonElement>('[data-delete-key-url]');

  deleteButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const deleteUrl = btn.getAttribute('data-delete-key-url');
      const keyName = btn.getAttribute('data-delete-key-name') || 'this key';
      if (!deleteUrl) return;

      const confirmed = window.confirm(
        `Are you sure you want to delete the API key "${keyName}"? This cannot be undone and will immediately revoke access.`,
      );

      if (confirmed) {
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = deleteUrl;
        document.body.appendChild(form);
        form.submit();
      }
    });
  });
}

/**
 * Sidebar app switcher: open/close the app list. The menu itself is a plain
 * form, so switching still works with JavaScript disabled (it just renders
 * expanded).
 */
function initAppSwitcher(): void {
  const root = document.querySelector<HTMLElement>('[data-app-switcher]');
  if (!root) return;

  const toggle = root.querySelector<HTMLButtonElement>('[data-app-switcher-toggle]');
  const menu = root.querySelector<HTMLElement>('[data-app-switcher-menu]');
  if (!toggle || !menu) return;

  const isOpen = (): boolean => !menu.hasAttribute('hidden');

  const setOpen = (open: boolean): void => {
    if (open) {
      menu.removeAttribute('hidden');
    } else {
      menu.setAttribute('hidden', '');
    }
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    root.classList.toggle('open', open);
  };

  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(!isOpen());
  });

  document.addEventListener('click', (e) => {
    if (isOpen() && !root.contains(e.target as Node)) setOpen(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) setOpen(false);
  });
}

/**
 * App name/slug fields on /admin/apps/new and /admin/apps/:id.
 *
 * Three behaviours, all live per keystroke:
 *  - typing a name fills in the slug, until the slug is edited by hand
 *    (`data-slug-locked="true"` disables this outright, so an existing app's
 *    slug is never moved out from under its public URLs);
 *  - typing in the slug field rewrites the field itself, so "my test app"
 *    becomes "my-test-app" as it is typed rather than only in the preview;
 *  - typing a slug rewrites the URL preview (`data-slug-preview` carries the
 *    base URL, `data-slug-placeholder` the empty-field stand-in), so the
 *    preview always shows the URL the app would actually be served at.
 */
function initSlugFields(): void {
  const source = document.querySelector<HTMLInputElement>('[data-slug-source]');
  const target = document.querySelector<HTMLInputElement>('[data-slug-target]');
  if (!target) return;

  const preview = document.querySelector<HTMLElement>('[data-slug-preview]');
  const locked = target.getAttribute('data-slug-locked') === 'true';

  // Show the normalised slug \u2014 the field may hold "My App" mid-edit, but the
  // URL it produces is "my-app".
  const renderPreview = (): void => {
    if (!preview) return;
    const base = preview.getAttribute('data-slug-preview') || '';
    const placeholder = preview.getAttribute('data-slug-placeholder') || 'your-slug';
    preview.textContent = `${base}/${slugify(target.value) || placeholder}`;
  };

  /**
   * Rewrite the field to `next`, keeping the caret where the user left it.
   * Characters are only ever removed or substituted 1:1, so shifting the caret
   * by the length delta lands it on the same character it was on before.
   */
  const setValue = (next: string): void => {
    const before = target.value;
    if (next === before) return;
    const caret = target.selectionStart;
    target.value = next;
    if (caret === null) return;
    const moved = caret - (before.length - next.length);
    const clamped = Math.max(0, Math.min(next.length, moved));
    target.setSelectionRange(clamped, clamped);
  };

  // Auto-fill stays on only while the slug field is untouched (or emptied
  // again), matching what the server does with a blank slug on submit.
  let auto = target.value === '';

  target.addEventListener('input', () => {
    // Lenient while typing: liveSlugInput keeps the trailing hyphen that a
    // just-typed space produced, which full slugify would eat — leaving the
    // separator unable to survive to the next word.
    setValue(liveSlugInput(target.value));
    auto = target.value === '';
    renderPreview();
  });

  // Once the field is left alone, settle on exactly what the server will store.
  target.addEventListener('blur', () => {
    setValue(slugify(target.value));
    renderPreview();
  });

  if (source && !locked) {
    source.addEventListener('input', () => {
      if (!auto) return;
      target.value = slugify(source.value);
      renderPreview();
    });
  }

  renderPreview();
}

/**
 * Delete confirmation for apps. Deleting an app takes its entries, releases and
 * API keys with it, so the name has to be typed out.
 */
function initDeleteAppButtons(): void {
  const deleteButtons = document.querySelectorAll<HTMLButtonElement>('[data-delete-app-url]');

  deleteButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const deleteUrl = btn.getAttribute('data-delete-app-url');
      const appName = btn.getAttribute('data-delete-app-name') || '';
      if (!deleteUrl) return;

      const answer = window.prompt(
        `Deleting "${appName}" permanently removes its entries, releases, sections, settings and API keys. This cannot be undone.\n\nType the app name to confirm:`,
      );
      if (answer === null) return;
      if (answer.trim() !== appName) {
        window.alert('That name didn’t match — nothing was deleted.');
        return;
      }

      const form = document.createElement('form');
      form.method = 'POST';
      form.action = deleteUrl;
      document.body.appendChild(form);
      form.submit();
    });
  });
}

/**
 * Tab switching for the Customise page distribution section.
 */
function initCustomiseTabs(): void {
  const tabs = document.querySelectorAll<HTMLButtonElement>('.customise-tab');
  if (tabs.length === 0) return;

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const targetPanel = tab.getAttribute('data-tab');
      if (!targetPanel) return;

      // Update active tab
      tabs.forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');

      // Show/hide panels
      const panels = document.querySelectorAll<HTMLElement>('.customise-tab-panel');
      panels.forEach((panel) => {
        if (panel.getAttribute('data-tab-panel') === targetPanel) {
          panel.style.display = '';
        } else {
          panel.style.display = 'none';
        }
      });
    });
  });
}

/**
 * Brand image uploaders with drag-and-drop and progress bar.
 */
function initBrandUploaders(): void {
  const dropzones = document.querySelectorAll<HTMLElement>('.brand-dropzone');

  dropzones.forEach((zone) => {
    const uploadUrl = zone.getAttribute('data-upload-url');
    const acceptAttr = zone.getAttribute('data-accept') || 'image/*';
    const fileInput = zone.querySelector<HTMLInputElement>('input[type="file"]');
    if (!uploadUrl || !fileInput) return;

    // Click to open file picker
    zone.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      fileInput.click();
    });

    // File selected
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) {
        uploadBrandFile(zone, uploadUrl, fileInput.files[0]);
      }
    });

    // Drag and drop
    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('brand-dropzone-active');
    });

    zone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      zone.classList.remove('brand-dropzone-active');
    });

    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.classList.remove('brand-dropzone-active');
      if (e.dataTransfer && e.dataTransfer.files[0]) {
        const file = e.dataTransfer.files[0];
        if (!isFileAccepted(file, acceptAttr)) {
          showDropzoneError(zone, 'Invalid file type');
          return;
        }
        uploadBrandFile(zone, uploadUrl, file);
      }
    });
  });
}

function isFileAccepted(file: File, accept: string): boolean {
  return accept.split(',').some((token) => {
    const t = token.trim();
    if (t.startsWith('.')) return file.name.toLowerCase().endsWith(t.toLowerCase());
    if (t.endsWith('/*')) return file.type.startsWith(t.slice(0, -1));
    return file.type === t;
  });
}

function uploadBrandFile(zone: HTMLElement, url: string, file: File): void {
  const progressContainer = zone.querySelector<HTMLElement>('.brand-dropzone-progress');
  const progressFill = zone.querySelector<HTMLElement>('.brand-dropzone-progress-fill');
  if (!progressContainer || !progressFill) return;

  // Clear any existing errors
  zone.querySelectorAll('.brand-dropzone-error').forEach((el) => el.remove());

  // Show progress
  progressContainer.style.display = 'block';
  progressFill.style.width = '0%';
  zone.classList.add('brand-dropzone-uploading');

  const formData = new FormData();
  formData.append('file', file);

  const xhr = new XMLHttpRequest();

  xhr.upload.addEventListener('progress', (e) => {
    if (e.lengthComputable) {
      const percent = (e.loaded / e.total) * 100;
      progressFill.style.width = percent + '%';
    }
  });

  xhr.addEventListener('load', () => {
    zone.classList.remove('brand-dropzone-uploading');
    if (xhr.status >= 200 && xhr.status < 300) {
      try {
        const data = JSON.parse(xhr.responseText);
        if (data.url) {
          updateDropzonePreview(zone, data.url);
          progressContainer.style.display = 'none';
          progressFill.style.width = '0%';
        } else if (data.error) {
          showDropzoneError(zone, data.error);
        }
      } catch {
        showDropzoneError(zone, 'Upload failed');
      }
    } else {
      try {
        const data = JSON.parse(xhr.responseText);
        showDropzoneError(zone, data.error || 'Upload failed');
      } catch {
        showDropzoneError(zone, 'Upload failed');
      }
    }
  });

  xhr.addEventListener('error', () => {
    zone.classList.remove('brand-dropzone-uploading');
    showDropzoneError(zone, 'Upload failed');
  });

  xhr.open('POST', url);
  xhr.send(formData);
}

function updateDropzonePreview(zone: HTMLElement, imageUrl: string): void {
  const cacheBustedUrl = imageUrl + '?v=' + Date.now();
  let preview = zone.querySelector<HTMLElement>('.brand-dropzone-preview');
  const empty = zone.querySelector<HTMLElement>('.brand-dropzone-empty');

  if (preview) {
    // Update existing preview image
    const img = preview.querySelector<HTMLImageElement>('img');
    if (img) {
      img.src = cacheBustedUrl;
    }
  } else {
    // Create preview, hide empty state
    if (empty) empty.style.display = 'none';
    preview = document.createElement('div');
    preview.className = 'brand-dropzone-preview';

    const isFavicon = zone.getAttribute('data-upload-url')?.includes('favicon');
    const img = document.createElement('img');
    img.src = cacheBustedUrl;
    img.alt = isFavicon ? 'Current favicon' : 'Current logo';
    img.className = isFavicon ? 'brand-preview-favicon' : 'brand-preview-image';
    preview.appendChild(img);
    zone.insertBefore(preview, zone.querySelector('.brand-dropzone-progress'));
  }

  // Show the remove button if it was hidden
  const removeForm = zone.parentElement?.querySelector<HTMLElement>('.brand-remove-form');
  if (removeForm) {
    removeForm.style.display = '';
  } else {
    // Create the remove button if it doesn't exist yet
    const isFavicon = zone.getAttribute('data-upload-url')?.includes('favicon');
    const removeAction = isFavicon ? '/admin/settings/favicon/remove' : '/admin/settings/logo/remove';
    const form = document.createElement('form');
    form.method = 'post';
    form.action = removeAction;
    form.className = 'brand-remove-form';
    const btn = document.createElement('button');
    btn.type = 'submit';
    btn.className = 'btn btn-secondary btn-sm';
    btn.textContent = 'Remove';
    form.appendChild(btn);
    zone.parentElement?.appendChild(form);
  }
}

function showDropzoneError(zone: HTMLElement, message: string): void {
  const progressContainer = zone.querySelector<HTMLElement>('.brand-dropzone-progress');
  if (progressContainer) progressContainer.style.display = 'none';

  const errorEl = document.createElement('div');
  errorEl.className = 'brand-dropzone-error';
  errorEl.textContent = message;
  zone.appendChild(errorEl);
  setTimeout(() => errorEl.remove(), 3000);
}

/**
 * Section combo: text input with dropdown for existing sections.
 * Typing filters suggestions; non-matching input shows "Create 'X'" option.
 */
function initSectionCombo(): void {
  const input = document.getElementById('section-input') as HTMLInputElement | null;
  const hidden = document.getElementById('section-name') as HTMLInputElement | null;
  const dropdown = document.getElementById('section-dropdown') as HTMLElement | null;
  const dataEl = document.getElementById('section-data') as HTMLScriptElement | null;
  if (!input || !hidden || !dropdown || !dataEl) return;

  let sections: string[] = [];
  try {
    sections = JSON.parse(dataEl.textContent || '[]');
  } catch { /* ignore */ }

  let activeIndex = -1;

  function renderDropdown(filter: string): void {
    const lower = filter.toLowerCase();
    const matches = filter
      ? sections.filter((s) => s.toLowerCase().includes(lower))
      : sections.slice();
    const exactMatch = sections.some((s) => s.toLowerCase() === lower);

    dropdown!.innerHTML = '';
    activeIndex = -1;

    if (matches.length === 0 && !filter) {
      dropdown!.style.display = 'none';
      return;
    }

    matches.forEach((name) => {
      const item = document.createElement('div');
      item.className = 'section-combo-option';
      item.textContent = name;
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectSection(name);
      });
      dropdown!.appendChild(item);
    });

    if (filter && !exactMatch) {
      const createItem = document.createElement('div');
      createItem.className = 'section-combo-option section-combo-create';
      createItem.innerHTML = `Create &lsquo;<strong>${escapeHtml(filter)}</strong>&rsquo;`;
      createItem.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectSection(filter);
      });
      dropdown!.appendChild(createItem);
    }

    dropdown!.style.display = dropdown!.children.length > 0 ? '' : 'none';
  }

  function selectSection(name: string): void {
    input!.value = name;
    hidden!.value = name;
    dropdown!.style.display = 'none';
    // Add to local list if new
    if (!sections.some((s) => s.toLowerCase() === name.toLowerCase())) {
      sections.push(name);
    }
  }

  function escapeHtml(str: string): string {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  input.addEventListener('focus', () => {
    renderDropdown(input.value);
  });

  input.addEventListener('input', () => {
    hidden.value = input.value;
    renderDropdown(input.value);
  });

  input.addEventListener('blur', () => {
    // Small delay to allow mousedown on option to fire first
    setTimeout(() => {
      dropdown.style.display = 'none';
    }, 150);
  });

  input.addEventListener('keydown', (e) => {
    const options = dropdown.querySelectorAll<HTMLElement>('.section-combo-option');
    if (options.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIndex = Math.min(activeIndex + 1, options.length - 1);
      options.forEach((opt, i) => opt.classList.toggle('active', i === activeIndex));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIndex = Math.max(activeIndex - 1, 0);
      options.forEach((opt, i) => opt.classList.toggle('active', i === activeIndex));
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault();
      const selected = options[activeIndex];
      if (selected.classList.contains('section-combo-create')) {
        selectSection(input.value);
      } else {
        selectSection(selected.textContent || '');
      }
    } else if (e.key === 'Escape') {
      dropdown.style.display = 'none';
    }
  });
}

/**
 * Generate page: toggle between "number of commits" and "date range" inputs.
 */
function initGenerateMode(): void {
  const select = document.querySelector('[data-generate-mode]') as HTMLSelectElement | null;
  if (!select) return;

  const countEl = document.querySelector<HTMLElement>('[data-mode-count]');
  const rangeEl = document.querySelector<HTMLElement>('[data-mode-range]');

  const apply = (): void => {
    const isCount = select.value === 'count';
    if (countEl) countEl.style.display = isCount ? '' : 'none';
    if (rangeEl) rangeEl.style.display = isCount ? 'none' : '';
  };

  select.addEventListener('change', apply);
  apply();
}

/**
 * Generate page: "Select all" controls the commit checkboxes.
 */
function initGenerateSelectAll(): void {
  const selectAll = document.querySelector<HTMLInputElement>('[data-select-all]');
  if (!selectAll) return;

  const checkboxes = document.querySelectorAll<HTMLInputElement>('[data-commit-checkbox]');

  selectAll.addEventListener('change', () => {
    checkboxes.forEach((cb) => {
      cb.checked = selectAll.checked;
    });
  });

  // Keep "select all" in sync when individual boxes change.
  checkboxes.forEach((cb) => {
    cb.addEventListener('change', () => {
      const allChecked = Array.from(checkboxes).every((c) => c.checked);
      selectAll.checked = allChecked;
    });
  });
}

/**
 * Theme picker: live preview switching and auto-save.
 */
function initThemePicker(): void {
  const radios = document.querySelectorAll<HTMLInputElement>('[data-theme-radio]');
  const previewFrame = document.querySelector<HTMLElement>('[data-theme-preview] .theme-preview-frame');
  if (radios.length === 0 || !previewFrame) return;

  radios.forEach((radio) => {
    radio.addEventListener('change', () => {
      // Update preview data-theme attribute instantly
      previewFrame.setAttribute('data-theme', radio.value);

      // Update active card styling
      document.querySelectorAll('.theme-card').forEach((card) => {
        card.classList.remove('active');
      });
      const parentCard = radio.closest('.theme-card');
      if (parentCard) parentCard.classList.add('active');

      // Auto-save via fetch
      const formData = new FormData();
      formData.append('theme', radio.value);
      fetch('/admin/settings/theme', {
        method: 'POST',
        body: formData,
      });
    });
  });
}

/**
 * Primary colour picker: live preview while adjusting + debounced auto-save.
 */
function initPrimaryColor(): void {
  const container = document.querySelector<HTMLElement>('[data-primary-color]');
  if (!container) return;

  const colorInput = container.querySelector<HTMLInputElement>('[data-primary-color-input]');
  const hexInput = container.querySelector<HTMLInputElement>('[data-primary-color-hex]');
  const previewFrame = document.querySelector<HTMLElement>('[data-theme-preview] .theme-preview-frame');
  if (!colorInput || !hexInput) return;

  const isValidHex = (v: string): boolean => /^#[0-9a-fA-F]{6}$/.test(v);

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const save = (value: string): void => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const formData = new FormData();
      formData.append('primary_color', value);
      fetch('/admin/settings/primary-color', {
        method: 'POST',
        body: formData,
      });
    }, 400);
  };

  // Apply colour to the live preview without waiting for a save/reload.
  const applyLive = (value: string): void => {
    if (previewFrame) previewFrame.style.setProperty('--color-primary', value);
  };

  // Native colour input: fires continuously while dragging.
  colorInput.addEventListener('input', () => {
    const value = colorInput.value.toUpperCase();
    hexInput.value = value;
    applyLive(value);
  });
  colorInput.addEventListener('change', () => {
    save(colorInput.value.toUpperCase());
  });

  // Hex text field: keep in sync; only act on valid hex values.
  hexInput.addEventListener('input', () => {
    let value = hexInput.value.trim();
    if (value && !value.startsWith('#')) value = '#' + value;
    if (!isValidHex(value)) return;
    value = value.toUpperCase();
    colorInput.value = value;
    applyLive(value);
    save(value);
  });
}

/**
 * Public-page visibility toggles (changelog title/description, Herald
 * attribution): update the live preview instantly and auto-save in the
 * background without reloading, so the preview state survives the change.
 */
function initVisibilityToggles(): void {
  const toggles = document.querySelectorAll<HTMLInputElement>('[data-visibility-toggle]');
  if (toggles.length === 0) return;

  const previewFrame = document.querySelector<HTMLElement>('[data-theme-preview] .theme-preview-frame');

  const applyLive = (key: string, checked: boolean): void => {
    if (!previewFrame) return;
    if (key === 'show_title') {
      const el = previewFrame.querySelector<HTMLElement>('.changelog-title');
      if (el) el.style.display = checked ? '' : 'none';
    } else if (key === 'show_description') {
      const el = previewFrame.querySelector<HTMLElement>('.changelog-subtitle');
      if (el) el.style.display = checked ? '' : 'none';
    }
    // hide_attribution has no preview element (the footer is not rendered in
    // the preview), so it only needs saving.
  };

  toggles.forEach((toggle) => {
    toggle.addEventListener('change', () => {
      const key = toggle.getAttribute('data-visibility-toggle');
      if (!key) return;
      applyLive(key, toggle.checked);

      const formData = new FormData();
      formData.append(key, toggle.checked ? 'true' : 'false');
      fetch('/admin/settings/visibility', {
        method: 'POST',
        body: formData,
      });
    });
  });
}

/**
 * Slack settings (Settings page): the guided "Connect Slack" slideshow modal,
 * the test-message button (modal + connected row), the pause toggle, and a
 * disconnect confirmation. Each piece is independent and no-ops when its markup
 * isn't on the page.
 */
function initSlackSettings(): void {
  initSlackModal();
  initSlackTestButtons();
  initSlackToggle();
  initSlackDisconnect();
}

/** Open/close the setup modal and drive the step-by-step slideshow. */
function initSlackModal(): void {
  const modal = document.querySelector<HTMLElement>('[data-slack-modal]');
  const openBtn = document.querySelector<HTMLButtonElement>('[data-slack-connect]');
  if (!modal || !openBtn) return;

  const steps = Array.from(modal.querySelectorAll<HTMLElement>('[data-slack-step]'));
  const indicator = modal.querySelector<HTMLElement>('[data-slack-step-indicator]');
  const backBtn = modal.querySelector<HTMLButtonElement>('[data-slack-back]');
  const nextBtn = modal.querySelector<HTMLButtonElement>('[data-slack-next]');
  const connectBtn = modal.querySelector<HTMLButtonElement>('[data-slack-connect-submit]');
  const testBtn = modal.querySelector<HTMLButtonElement>('[data-slack-test]');
  const last = steps.length - 1;
  let current = 0;

  const render = (): void => {
    steps.forEach((step, i) => {
      step.hidden = i !== current;
    });
    if (indicator) indicator.textContent = `Step ${current + 1} of ${steps.length}`;
    if (backBtn) backBtn.hidden = current === 0;
    const onLast = current === last;
    if (nextBtn) nextBtn.hidden = onLast;
    if (connectBtn) connectBtn.hidden = !onLast;
    if (testBtn) testBtn.hidden = !onLast;
  };

  const open = (): void => {
    current = 0;
    render();
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    // Focus the first interactive control in the step for keyboard users.
    modal.querySelector<HTMLElement>('input, a, button')?.focus();
  };

  const close = (): void => {
    modal.hidden = true;
    document.body.style.overflow = '';
    openBtn.focus();
  };

  openBtn.addEventListener('click', open);
  nextBtn?.addEventListener('click', () => {
    if (current < last) {
      current += 1;
      render();
      modal.querySelector<HTMLElement>(`[data-slack-step="${current}"] input`)?.focus();
    }
  });
  backBtn?.addEventListener('click', () => {
    if (current > 0) {
      current -= 1;
      render();
    }
  });

  modal.querySelectorAll<HTMLElement>('[data-slack-modal-close]').forEach((el) => {
    el.addEventListener('click', close);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) close();
  });
}

/**
 * Send a test message. Works both inside the modal (tests the just-pasted URL)
 * and on the connected row (no input — the server falls back to the saved URL).
 */
function initSlackTestButtons(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('[data-slack-test]');
  buttons.forEach((testBtn) => {
    const inModal = testBtn.closest<HTMLElement>('[data-slack-modal]');
    const scope: Document | HTMLElement = inModal ?? document;
    const input = scope.querySelector<HTMLInputElement>('[data-slack-webhook-input]');
    const result = scope.querySelector<HTMLElement>('[data-slack-test-result]');

    testBtn.addEventListener('click', async () => {
      const url = (input?.value || '').trim();
      if (input && !url) {
        if (result) {
          result.hidden = false;
          result.textContent = 'Paste your webhook URL first.';
        }
        input.focus();
        return;
      }
      testBtn.setAttribute('disabled', 'true');
      const original = testBtn.textContent;
      testBtn.textContent = 'Sending…';
      if (result) {
        result.hidden = false;
        result.textContent = 'Sending test message…';
      }
      try {
        const formData = new FormData();
        if (url) formData.append('slack_webhook_url', url);
        const res = await fetch('/admin/settings/slack/test', {
          method: 'POST',
          body: formData,
        });
        const data = (await res.json()) as { ok: boolean; error?: string };
        if (result) {
          result.textContent = data.ok
            ? '✅ Sent — check your Slack channel.'
            : `❌ ${data.error || 'Failed to send.'}`;
        }
      } catch {
        if (result) result.textContent = '❌ Failed to reach the server.';
      } finally {
        testBtn.removeAttribute('disabled');
        testBtn.textContent = original;
      }
    });
  });
}

/** Pause/resume notifications without losing the saved webhook URL. */
function initSlackToggle(): void {
  const toggle = document.querySelector<HTMLInputElement>('[data-slack-toggle]');
  if (!toggle) return;
  toggle.addEventListener('change', () => {
    const formData = new FormData();
    formData.append('slack_notifications_enabled', toggle.checked ? 'true' : 'false');
    fetch('/admin/settings/slack/toggle', { method: 'POST', body: formData });
  });
}

/** Confirm before disconnecting (clears the saved webhook URL). */
function initSlackDisconnect(): void {
  const form = document.querySelector<HTMLFormElement>('[data-slack-disconnect]');
  if (!form) return;
  form.addEventListener('submit', (e) => {
    if (!window.confirm('Disconnect Slack? Published updates will stop posting to your channel.')) {
      e.preventDefault();
    }
  });
}
