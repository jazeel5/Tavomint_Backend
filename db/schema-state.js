// Pure database inspection shared by deploy checks and runtime readiness. It
// never imports a connection, reads filesystem secrets or changes the database.
export class SchemaMismatchError extends Error {
  constructor(state) {
    const details = [
      state.pending.length
        ? `Pending migrations: ${state.pending.join(', ')}.`
        : '',
      state.mismatched.length
        ? `Changed migration checksums: ${state.mismatched.join(', ')}. Restore applied migration files; add a new migration instead.`
        : '',
    ]
      .filter(Boolean)
      .join(' ');
    super(`Database schema is not ready for this release. ${details}`);
    this.name = 'SchemaMismatchError';
    this.code = 'SCHEMA_NOT_READY';
    this.state = state;
  }
}

export function compareSchema(manifest, applied) {
  if (
    !Array.isArray(manifest) ||
    !manifest.length ||
    manifest.some(
      ({ name, checksum }) =>
        !/^\d{3}_[a-z0-9_]+\.sql$/.test(name) ||
        !/^[a-f0-9]{64}$/.test(checksum)
    ) ||
    new Set(manifest.map(({ name }) => name)).size !== manifest.length
  ) {
    throw new Error(
      'A complete migration manifest is required for schema verification.'
    );
  }
  const existing = new Map(
    applied.map(({ name, checksum }) => [name, checksum])
  );
  const expected = new Set(manifest.map(({ name }) => name));
  const pending = manifest
    .filter(({ name }) => !existing.has(name))
    .map(({ name }) => name);
  const mismatched = manifest
    .filter(
      ({ name, checksum }) =>
        existing.has(name) && existing.get(name) !== checksum
    )
    .map(({ name }) => name);
  return {
    ready: !pending.length && !mismatched.length,
    expectedCount: manifest.length,
    pending,
    mismatched,
    // Extra additive migrations can exist during rollback or a staged release.
    // Only the complete expected manifest establishes compatibility here.
    aheadCount: applied.filter(({ name }) => !expected.has(name)).length,
  };
}

export async function inspectSchema(db, manifest) {
  // Validate the manifest before connecting to data; an empty list must never
  // accidentally approve a release whose migration files were not bundled.
  compareSchema(manifest, []);
  const ledger = (
    await db.query("SELECT to_regclass('public.schema_migrations') AS ledger")
  ).rows[0]?.ledger;
  const applied = ledger
    ? (
        await db.query(
          'SELECT name,checksum FROM public.schema_migrations ORDER BY name'
        )
      ).rows
    : [];
  return compareSchema(manifest, applied);
}

export async function assertSchemaCurrent(db, manifest) {
  const state = await inspectSchema(db, manifest);
  if (!state.ready) throw new SchemaMismatchError(state);
  return state;
}

export function maintenanceErrorMessage(error) {
  if (error instanceof SchemaMismatchError) return error.message;
  // Drivers can put hosts, usernames or connection strings in their messages.
  // Logs deliberately retain only a bounded machine-readable error code.
  const code =
    typeof error?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code)
      ? error.code
      : 'UNKNOWN';
  return `Database maintenance failed (${code}). Check the database connection, permissions and migration files. Credentials are not logged.`;
}
