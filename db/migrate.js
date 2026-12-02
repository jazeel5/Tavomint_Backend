import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pool } from '../src/db/pool.js';
export async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Migrations may build large indexes. Keep the lock timeout, but do not
    // apply the interactive API statement timeout to schema maintenance.
    await client.query('SET LOCAL statement_timeout = 0');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('poss-schema-migration'))"
    );
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())'
    );
    const directory = new URL('./migrations/', import.meta.url);
    const files = (await readdir(directory))
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const name of files) {
      const sql = await readFile(new URL(name, directory), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query(
        'SELECT checksum FROM schema_migrations WHERE name=$1',
        [name]
      );
      if (existing.rowCount) {
        if (existing.rows[0].checksum !== checksum)
          throw new Error(
            `Applied migration ${name} was modified. Create a new migration instead.`
          );
        continue;
      }
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)',
        [name, checksum]
      );
      console.log(`Applied ${name}`);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  try {
    await migrate();
  } catch (error) {
    console.error('Migration failed:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
