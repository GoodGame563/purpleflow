import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HarnessRun } from './model/harness.js';
import { resolveHarnessArtifact } from './services/harness-artifacts.js';

test('artifact navigation binds the exact attempt and real file within host-authorized roots', (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-artifact-'));
  const root = path.join(fixture, 'project'),
    outside = path.join(fixture, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  t.after(() => {
    assert.ok(path.resolve(fixture).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(fixture, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, 'result.txt'), 'result');
  fs.writeFileSync(path.join(outside, 'private.txt'), 'private');
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const run = {
    projectPath: root,
    attempts: [
      {
        cycle: 1,
        stages: [
          {
            executionId: 'execution',
            artifacts: ['result.txt', '../outside/private.txt', 'escape/private.txt', 'missing.txt', 'https://example.org/file'],
          },
        ],
      },
    ],
  } as HarnessRun;
  assert.equal(resolveHarnessArtifact(run, 1, 'execution', 0, [root]), fs.realpathSync.native(path.join(root, 'result.txt')));
  for (const index of [1, 2]) assert.throws(() => resolveHarnessArtifact(run, 1, 'execution', index, [root]), /outside/);
  assert.throws(() => resolveHarnessArtifact(run, 2, 'execution', 0, [root]), /missing/);
  assert.throws(() => resolveHarnessArtifact(run, 1, 'execution', 3, [root]), /ENOENT/);
  assert.throws(() => resolveHarnessArtifact(run, 1, 'execution', 4, [root]), /not a local file/);
  assert.throws(() => resolveHarnessArtifact(run, 1, 'other', 0, [root]), /missing/);
});
