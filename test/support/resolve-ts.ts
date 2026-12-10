/**
 * Lets `node --test` load the Worker's source modules directly.
 *
 * The app is bundled by Vite, so its relative imports carry no extension
 * (`'../services/entries'`). Node's ESM loader needs the real file name; this
 * hook retries an unresolved relative specifier with `.ts` appended. Loaded
 * with `--import` from the npm test script, before any test file.
 */
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const relative = specifier.startsWith('./') || specifier.startsWith('../');
      if (!relative || /\.[cm]?[jt]sx?$/.test(specifier)) throw err;
      return nextResolve(`${specifier}.ts`, context);
    }
  },
});
