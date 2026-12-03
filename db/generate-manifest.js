import {
  loadMigrationManifest,
  writeRuntimeManifest,
} from './migration-manifest.js';
const manifest = await loadMigrationManifest();
await writeRuntimeManifest(manifest);
console.log(`Generated schema manifest for ${manifest.length} migrations.`);
