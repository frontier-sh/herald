import type { CachePurgeSecrets } from './services/cache';

/**
 * The Worker's bindings. `Env` is generated from wrangler.jsonc by
 * `npm run types` (worker-configuration.d.ts) — rerun it after changing a
 * binding there rather than editing this type by hand.
 *
 * Optional secrets are not declared in wrangler.jsonc (it stays byte-identical
 * to upstream), so they are added here: CACHE_PURGE_ZONE_ID and
 * CACHE_PURGE_API_TOKEN turn on global cache purges (see services/cache.ts).
 */
export type Bindings = Env & CachePurgeSecrets;
