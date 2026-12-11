import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Checked by every controller before inspecting or stopping a process. This
// marker lives inside the journal, so aliases to the same folder cannot bypass it.
export function assertProfileDirectory(directory, profile = '') {
  let saved;
  try {
    saved = JSON.parse(
      readFileSync(path.join(directory, 'profile.json'), 'utf8')
    );
  } catch (error) {
    if (error.code !== 'ENOENT')
      throw new Error(
        'The print-agent profile record is damaged. Preserve the journal and check its configuration.'
      );
    if (!profile || !existsSync(path.join(directory, 'instance.json')))
      return false;
    throw new Error(
      'This state folder contains an existing unprofiled print journal. Keep its original configuration; choose a new empty state folder for the additional company.'
    );
  }
  if (saved?.profile !== profile)
    throw new Error(
      'PRINT_AGENT_STATE_DIR belongs to a different print-agent profile. Restore the original profile or choose a separate state folder for the additional company.'
    );
  return true;
}
