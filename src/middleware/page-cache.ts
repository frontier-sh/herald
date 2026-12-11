import type { MiddlewareHandler } from 'hono';
import { getCachedPage, type CachePurgeSecrets } from '../services/cache';

/**
 * Answer a public page from the edge cache before anything else runs.
 *
 * It sits in front of app resolution on purpose: resolving the app is a D1
 * query, and from a data centre far from the database that round trip would
 * cost every cache hit as much as a small render. Skipping it is safe because
 * only rendered pages are stored, never the 404s and redirects that resolution
 * produces, and every change that moves or removes an app's pages (slug
 * rename, default-app switch, app deletion) purges them.
 */
export const servePageFromCache: MiddlewareHandler = async (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    const hit = await getCachedPage(c.req.raw, c.env as CachePurgeSecrets);
    if (hit) return hit;
  }
  await next();
};
