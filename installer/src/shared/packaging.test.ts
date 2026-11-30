import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

// Use the YAML parser shipped with electron-builder's app-builder-lib.
const require = createRequire(import.meta.url);
const { load } = require('js-yaml') as {
  load(text: string): { extraResources?: (string | { from: string; to: string })[] };
};

for (const workspace of ['app', 'installer']) {
  test(`${workspace} package ships root LICENSE and NOTICE as readable resources`, () => {
    const config = load(readFileSync(new URL(`../../../${workspace}/electron-builder.yml`, import.meta.url), 'utf8'));
    for (const file of ['LICENSE', 'NOTICE']) {
      assert.ok(
        config.extraResources?.some((resource) => typeof resource !== 'string' && resource.from === `../${file}` && resource.to === file),
        `${workspace} must copy root ${file} into resources/${file}`,
      );
    }
  });
}
