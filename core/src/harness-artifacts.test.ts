import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HarnessRun } from './model/harness.js';
import { resolveHarnessArtifact } from './services/harness-artifacts.js';
import { harnessExecutionRef } from './services/harness-execution-ref.js';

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
  const legacy = {
    ...run,
    workflow: { version: 1, stages: [{ id: 'ext' }] },
    attempts: [{ cycle: 1, stages: [{ stageId: 'ext', artifacts: ['result.txt'] }] }],
  } as HarnessRun;
  const reference = harnessExecutionRef(legacy, 1, 0)!;
  assert.equal(resolveHarnessArtifact(legacy, 1, reference, 0, [root]), fs.realpathSync.native(path.join(root, 'result.txt')));
  assert.throws(() => resolveHarnessArtifact(legacy, 1, `${reference}-other`, 0, [root]), /missing/);
});

test('network/device/drive-relative and lexical outside paths are rejected before filesystem resolution', () => {
  const root = path.join(os.tmpdir(), 'harness-local-root');
  const artifacts = [
    '\\\\server\\share\\file',
    '//server/share/file',
    '\\\\?\\C:\\private\\file',
    '\\\\.\\NUL',
    '\\??\\C:\\private\\file',
    'C:relative.txt',
    path.resolve(root, '..', 'outside.txt'),
  ];
  if (process.platform === 'win32') artifacts.push('NUL', 'result.txt:secret', '\\root-relative\\file', 'CON.txt');
  const value = { projectPath: root, attempts: [{ cycle: 1, stages: [{ executionId: 'execution', artifacts }] }] } as HarnessRun;
  const original = fs.realpathSync.native;
  let accesses = 0;
  fs.realpathSync.native = () => {
    accesses++;
    throw new Error('Unexpected filesystem access');
  };
  try {
    for (let index = 0; index < artifacts.length; index++)
      assert.throws(() => resolveHarnessArtifact(value, 1, 'execution', index, [root]), /not a local file|outside/);
    assert.throws(() => resolveHarnessArtifact(value, 1, 'execution', artifacts.length - 1, ['\\\\server\\share']), /not a local file/);
    assert.equal(accesses, 0);
  } finally {
    fs.realpathSync.native = original;
  }
});
