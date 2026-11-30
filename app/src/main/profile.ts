import fs from 'node:fs';
import path from 'node:path';

/** Keep the personal profile once in use; otherwise retain the previous application's active-profile order. */
export function existingProfile(appData: string): string | undefined {
  return ['Harness', 'PS Flow', 'PurpleFlow']
    .map((name) => path.join(appData, name))
    .find((dir) => fs.existsSync(path.join(dir, 'settings.json')) || fs.existsSync(path.join(dir, 'data')));
}
