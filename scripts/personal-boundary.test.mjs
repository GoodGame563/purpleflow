import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('retired supplier appears only in legal notices and migration quarantine', () => {
  const allowed = new Set([
    'LICENSE',
    'NOTICE',
    'core/src/retired-provider.ts',
    'core/src/retired-provider.test.ts',
    'app/src/main/proxy-policy.test.ts',
    'app/src/main/settings.test.ts',
    'scripts/personal-boundary.test.mjs',
  ]);
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\0');
  const matches = [];
  for (const filename of new Set(files)) {
    if (!filename || allowed.has(filename) || !fs.existsSync(filename)) continue;
    const stat = fs.statSync(filename);
    if (!stat.isFile()) continue;
    const bytes = fs.readFileSync(filename);
    if (bytes.includes(0)) continue;
    if (/purpleschool|purplecode|школ/iu.test(bytes.toString('utf8'))) matches.push(filename);
  }
  assert.deepEqual(matches, [], 'Remove supplier references outside the explicit legal/migration allowlist');
});

test('release packaging belongs to the personal fork and has no telemetry dependency', () => {
  const app = JSON.parse(fs.readFileSync('app/package.json', 'utf8'));
  const installer = JSON.parse(fs.readFileSync('installer/package.json', 'utf8'));
  assert.equal(app.productName, 'Harness');
  assert.equal(app.author, 'GoodGame563');
  assert.equal(app.homepage, 'https://github.com/GoodGame563/purpleflow');
  assert.equal(installer.author, 'GoodGame563');
  assert.equal(app.devDependencies['@sentry/electron'], undefined);
  const packaging = fs.readFileSync(path.join('app', 'electron-builder.yml'), 'utf8');
  assert.match(packaging, /^appId: dev\.goodgame563\.harness$/m);
  assert.match(packaging, /^\s+owner: GoodGame563$/m);
  assert.match(packaging, /^\s+repo: purpleflow$/m);
  assert.doesNotMatch(fs.readFileSync('package-lock.json', 'utf8'), /"@sentry\//);
});
