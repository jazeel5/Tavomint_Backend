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

export function validateCompanySchema(schema = 'public') {
  if (
    typeof schema !== 'string' ||
    !/^(public|company_[0-9a-f]{32})$/.test(schema)
  )
    throw new Error('Invalid company schema for database verification.');
  return schema;
}

export async function activeCompanySchemas(db) {
  const registry = (
    await db.query(
      "SELECT to_regclass('tavomint_control.companies') AS registry"
    )
  ).rows[0]?.registry;
  if (!registry) return ['public'];
  const { rows } = await db.query(
    'SELECT schema_name FROM tavomint_control.companies WHERE active ORDER BY schema_name'
  );
  return [
    'public',
    ...new Set(
      rows
        .map(({ schema_name }) => validateCompanySchema(schema_name))
        .filter((schema) => schema !== 'public')
    ),
  ];
}

export async function inspectSchema(db, manifest, { schema = 'public' } = {}) {
  // Validate the manifest before connecting to data; an empty list must never
  // accidentally approve a release whose migration files were not bundled.
  compareSchema(manifest, []);
  validateCompanySchema(schema);
  const ledger = (
    await db.query('SELECT to_regclass($1) AS ledger', [
      `${schema}.schema_migrations`,
    ])
  ).rows[0]?.ledger;
  const applied = ledger
    ? (
        await db.query(
          `SELECT name,checksum FROM ${schema}.schema_migrations ORDER BY name`
        )
      ).rows
    : [];
  return compareSchema(manifest, applied);
}

export async function assertSchemaCurrent(db, manifest, options = {}) {
  const state = await inspectSchema(db, manifest, options);
  if (!state.ready) {
    const error = new SchemaMismatchError(state);
    error.schema = options.schema || 'public';
    throw error;
  }
  return state;
}

export async function checkAllCompanySchemas(db, manifest) {
  // Always establish the shared registry's release first. A missing ledger in
  // any company must fail, even when public is fully migrated.
  const state = await assertSchemaCurrent(db, manifest);
  const schemas = await activeCompanySchemas(db);
  for (const schema of schemas.filter((name) => name !== 'public'))
    await assertSchemaCurrent(db, manifest, { schema });
  return { ...state, companyCount: schemas.length };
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
