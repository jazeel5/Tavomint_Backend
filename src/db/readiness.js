import { assertSchemaCurrent } from '../../db/schema-state.js';

// Check once per warm API instance, and share work when requests arrive together.
// Health probes bypass the successful-result cache. Failed checks are never
// cached, so the next request recovers as soon as the migration is applied.
export function createSchemaReadiness({
  db,
  manifest,
  cacheMs = 30_000,
  now = Date.now,
}) {
  let readyUntil = 0;
  let readyState;
  let inFlight;

  return function checkSchema({ fresh = false } = {}) {
    if (inFlight) return inFlight;
    if (!fresh && readyState && now() < readyUntil)
      return Promise.resolve(readyState);

    readyUntil = 0;
    inFlight = Promise.resolve()
      .then(() => assertSchemaCurrent(db, manifest))
      .then((state) => {
        readyState = state;
        readyUntil = now() + cacheMs;
        return state;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}
