import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { existingProfile } from './profile';

test('profile discovery preserves prior active data order and prefers an existing personal profile', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-profiles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(existingProfile(dir), undefined);
  for (const name of ['PurpleFlow', 'PS Flow']) {
    fs.mkdirSync(path.join(dir, name, 'data'), { recursive: true });
    assert.equal(existingProfile(dir), path.join(dir, name));
  }
  fs.mkdirSync(path.join(dir, 'Harness'));
  assert.equal(existingProfile(dir), path.join(dir, 'PS Flow'), 'empty directory is not an existing personal profile');
  fs.writeFileSync(path.join(dir, 'Harness', 'settings.json'), '{}');
  assert.equal(existingProfile(dir), path.join(dir, 'Harness'));
});
