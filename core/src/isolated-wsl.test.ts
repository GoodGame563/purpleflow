import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  bootstrapIsolatedWsl,
  DASH_SYNTAX_REF,
  runIsolatedProgram,
  runIsolatedWslDiagnostics,
  runIsolatedWslTimeoutProbe,
  type BlobEntry,
  type Job,
} from './isolated/wsl.js';
import type { Policy } from './isolated/policy.js';

const policy = (access: Policy['access'] = 'read-only'): Policy => ({
  version: 1,
  executionId: 'wsl-check',
  epoch: '1',
  model: 'gpt-6-luna',
  effort: 'high',
  access,
  roots: [{ repoId: 'main', sha: 'a'.repeat(40), access }],
  skills: [],
  tools: [],
  memory: [],
  instructions: [],
});

function file(text: string): BlobEntry {
  const bytes = Buffer.from(text);
  return { repoId: 'main', path: 'check.sh', sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

function job(access: Policy['access'], script: string): Job {
  return { policy: policy(access), program: DASH_SYNTAX_REF, files: [file(script)], timeoutMs: 10_000 };
}

test('isolated WSL uses a verified private runtime and both filesystem policies', async () => {
  await bootstrapIsolatedWsl();
  const readonly = job('read-only', 'echo ok\n');
  const accepted = await runIsolatedProgram(readonly, new AbortController().signal);
  assert.equal(accepted.exitCode, 0, JSON.stringify(accepted));
  assert.deepEqual(Buffer.from(accepted.files[0]!.bytes), Buffer.from(readonly.files[0]!.bytes));

  const writable = job('project-only', 'echo ok\n');
  const writeResult = await runIsolatedProgram(writable, new AbortController().signal);
  assert.equal(writeResult.exitCode, 0, JSON.stringify(writeResult));
  assert.deepEqual(Buffer.from(writeResult.files[0]!.bytes), Buffer.from(writable.files[0]!.bytes));
});

test('isolated WSL reports real dash syntax failures and denies external access', async () => {
  await bootstrapIsolatedWsl();
  const invalid = await runIsolatedProgram(job('read-only', 'if then\n'), new AbortController().signal);
  assert.notEqual(invalid.exitCode, 0);
  const readonly = await runIsolatedWslDiagnostics(policy('read-only'), new AbortController().signal);
  assert.deepEqual(readonly.files, []);
  const writable = await runIsolatedWslDiagnostics(policy('project-only'), new AbortController().signal);
  assert.equal(Buffer.from(writable.files[0]!.bytes).toString('utf8'), 'writable');
});

test('isolated WSL wall-time and abort stop the Linux process group', async () => {
  await bootstrapIsolatedWsl();
  const timed = await runIsolatedWslTimeoutProbe(policy(), new AbortController().signal, 100);
  assert.equal(timed.exitCode, 124);
  const controller = new AbortController();
  const pending = runIsolatedWslTimeoutProbe(policy(), controller.signal, 30_000);
  const timer = setTimeout(() => controller.abort(), 1200);
  await assert.rejects(pending, /aborted/);
  clearTimeout(timer);
  const after = await runIsolatedProgram(job('read-only', 'echo ok\n'), new AbortController().signal);
  assert.equal(after.exitCode, 0);
});

test('concurrent WSL jobs use independent Linux copies', async () => {
  await bootstrapIsolatedWsl();
  const [first, second] = await Promise.all([
    runIsolatedProgram(job('read-only', 'echo first\n'), new AbortController().signal),
    runIsolatedProgram(job('read-only', 'echo second\n'), new AbortController().signal),
  ]);
  assert.equal(first.exitCode, 0);
  assert.equal(second.exitCode, 0);
  assert.notDeepEqual(first.files[0]!.bytes, second.files[0]!.bytes);
});

test('rejects unregistered program and changed input before WSL dispatch', async () => {
  const invalid = job('read-only', 'echo ok\n');
  invalid.program = { ...DASH_SYNTAX_REF, digest: '0'.repeat(64) };
  await assert.rejects(runIsolatedProgram(invalid, new AbortController().signal), /unregistered isolated program/);
  const corrupt = job('read-only', 'echo ok\n');
  corrupt.files[0]!.bytes = Buffer.from('changed');
  await assert.rejects(runIsolatedProgram(corrupt, new AbortController().signal), /digest mismatch/);
});
