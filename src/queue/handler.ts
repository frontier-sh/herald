import type { Bindings } from '../bindings';
import { summarizeContent } from '../services/ai';
import { publishEntry } from '../services/entries';
import { purgePublicCache, purgeReleasePages } from '../services/cache';
import { getReleaseVersionsForEntry } from '../services/releases';
import { getSetting, getAppSetting } from '../services/settings';
import { getApp } from '../services/apps';
import { notifyEntryPublished, notifyPendingReleasesForEntry } from '../services/slack';
import { BASE_URL_SETTING } from '../middleware/base-url';

/**
 * Unchanged across the multi-app upgrade: the message still carries only the
 * entry id, and the handler discovers the app from the entry row. Messages
 * enqueued before an upgrade therefore keep processing — their entries were
 * backfilled to app_id = 1 by migration 0012.
 */
interface QueueMessage {
  type: 'summarize';
  entryId: number;
  rawContent: string;
  timestamp: number;
  // When set, this entry is part of a release whose consolidated message has
  // already been sent — skip the per-entry Slack notification to avoid a double.
  suppressEntryNotify?: boolean;
}

export async function handleQueue(
  batch: MessageBatch<QueueMessage>,
  env: Bindings,
): Promise<void> {
  for (const message of batch.messages) {
    const { type, entryId, rawContent, suppressEntryNotify } = message.body;

    if (type !== 'summarize') {
      message.ack();
      continue;
    }

    try {
      // Mark as processing
      await env.DB.prepare(
        'UPDATE entries SET ai_status = ? WHERE id = ?',
      ).bind('processing', entryId).run();

      // Get the entry's current title/category, the publish intent, and — since
      // the message carries no tenant — the app it belongs to. This read is
      // deliberately NOT app-scoped: it's what establishes the scope for every
      // call below.
      const entry = await env.DB.prepare(
        'SELECT app_id, title, category, publish_on_ai_complete FROM entries WHERE id = ?',
      ).bind(entryId).first<{
        app_id: number;
        title: string;
        category: string;
        publish_on_ai_complete: number;
      }>();

      if (!entry) {
        message.ack();
        continue;
      }

      const appId = entry.app_id;

      // The model is an instance-wide setting; personality and the product
      // name/description belong to the entry's app.
      const model = await getSetting(env.DB, 'ai_model');
      const personality = await getAppSetting(env.DB, appId, 'ai_personality');

      // Product name/description give the model domain context so it frames
      // changes correctly and uses the product's own terminology.
      const projectName = await getAppSetting(env.DB, appId, 'project_name');
      const projectDescription = await getAppSetting(env.DB, appId, 'project_description');

      // Run AI summarization (rewrites both the title and the body)
      const summary = await summarizeContent(
        env.AI,
        rawContent,
        entry.category,
        model ?? undefined,
        personality || 'neutral',
        projectName ?? undefined,
        projectDescription ?? undefined,
      );

      // If the AI produced no usable body, do NOT silently write the raw commit
      // back and mark it "completed" — that looks like a successful no-op to the
      // user (the reported "AI does nothing" bug). Mark it failed instead: the
      // UI shows an "AI Failed" badge plus a Regenerate button, and the existing
      // content is left untouched so the entry isn't blank.
      if (!summary.content.trim()) {
        await env.DB.prepare(
          'UPDATE entries SET ai_status = ? WHERE id = ?',
        ).bind('failed', entryId).run();
        // A failed rewrite is terminal too — unblock any release notification
        // that was waiting on this entry so it isn't stuck pending forever.
        await notifyPendingReleasesForEntry(env, entryId);
        message.ack();
        continue;
      }

      // The body is rewritten; keep the existing title/category only if the AI
      // didn't give us a better one. `summary.category` is already validated
      // against the allowed list (undefined when the model omitted it).
      const title = summary.title || entry.title;
      const content = summary.content;
      const category = summary.category ?? entry.category;

      // Update entry with AI-generated title, category, and content
      await env.DB.prepare(
        "UPDATE entries SET title = ?, content = ?, category = ?, ai_status = ?, updated_at = datetime('now') WHERE id = ?",
      ).bind(title, content, category, 'completed', entryId).run();

      // Now that the rewrite has landed, honour a deferred auto-publish request.
      // This is the only point where ingested/auto-publish entries go public, so
      // the raw commit is never exposed before the AI rewrite.
      if (entry.publish_on_ai_complete) {
        await publishEntry(env.DB, appId, entryId);
        // Notify Slack now that this entry is genuinely public. notify* never
        // throws, so a Slack hiccup can't fail the job or trigger a retry that
        // re-runs the AI rewrite. Skip when a consolidated release message
        // already covers this entry, to avoid a duplicate notification.
        if (!suppressEntryNotify) {
          await notifyEntryPublished(env, entryId);
        }
      }

      // This entry's rewrite has landed — if it was the last one a published
      // release was waiting on, send that release's consolidated message now
      // (with post-AI titles). No-op when no release is waiting on it.
      await notifyPendingReleasesForEntry(env, entryId);

      // Purge cached public pages so the new content is visible. The queue has
      // no request to read a host from, so fall back to the origin cached from
      // admin/api traffic when BASE_URL isn't set explicitly.
      const baseUrl =
        env.BASE_URL || (await getSetting(env.DB, BASE_URL_SETTING));
      if (baseUrl) {
        // Only this entry's app has changed, so only its pages are purged (they
        // live under the app's base path).
        const app = await getApp(env.DB, appId);
        if (app) {
          const versions = await getReleaseVersionsForEntry(env.DB, entryId);
          await Promise.all([
            purgePublicCache(env, baseUrl, app),
            purgeReleasePages(env, baseUrl, app, versions),
          ]);
        }
      }

      message.ack();
    } catch (error) {
      console.error(`AI processing failed for entry ${entryId}:`, error);

      // Mark as failed
      await env.DB.prepare(
        'UPDATE entries SET ai_status = ? WHERE id = ?',
      ).bind('failed', entryId).run();

      // Retry by not acking (will be retried by the queue)
      message.retry();
    }
  }
}
