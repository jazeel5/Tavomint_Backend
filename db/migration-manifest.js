import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export const migrationDirectory = new URL('./migrations/', import.meta.url);
export async function loadMigrationManifest(directory = migrationDirectory) {
  const names = (await readdir(directory))
    .filter((name) => name.endsWith('.sql'))
    .sort();
  if (
    !names.length ||
    names.some((name) => !/^\d{3}_[a-z0-9_]+\.sql$/.test(name))
  ) {
    throw new Error('Migration files must use numbered SQL filenames.');
  }
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(new URL(name, directory), 'utf8');
      return {
        name,
        checksum: createHash('sha256').update(sql).digest('hex'),
        sql,
      };
    })
  );
}

export function renderRuntimeManifest(manifest) {
  const records = manifest.map(({ name, checksum }) => ({ name, checksum }));
  return `// Generated from db/migrations by npm run db:manifest. Do not edit by hand.\n// Static import keeps expected schema checksums in the Vercel function bundle.\n// prettier-ignore\nexport default ${JSON.stringify(records, null, 2)};\n`;
}

export async function writeRuntimeManifest(manifest) {
  await mkdir(new URL('../src/generated/', import.meta.url), {
    recursive: true,
  });
  await writeFile(
    new URL('../src/generated/company-migrations.js', import.meta.url),
    '// Generated business schema for new companies. Do not edit.\n// prettier-ignore\nexport default ' +
      JSON.stringify(manifest.filter((m) => m.name !== '027_companies.sql')) +
      ';\n'
  );
  await writeFile(
    new URL('../src/generated/schema-manifest.js', import.meta.url),
    renderRuntimeManifest(manifest)
  );
}
