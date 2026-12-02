import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  bootstrapIsolatedWsl,
  DASH_SYNTAX_REF,
  runIsolatedProgram,
  runIsolatedWslDiagnostics,
  type BlobEntry,
} from '../src/isolated/wsl.js';
import type { Policy } from '../src/isolated/policy.js';

const policy = (access: Policy['access']): Policy => ({
  version: 1,
  executionId: `wsl-diagnostic-${access}`,
  epoch: '1',
  model: 'gpt-6-luna',
  effort: 'high',
  access,
  roots: [{ repoId: 'main', sha: 'b'.repeat(40), access }],
  skills: [],
  tools: [],
  memory: [],
  instructions: [],
});

function makeFile(text: string): BlobEntry {
  const bytes = Buffer.from(text);
  return { repoId: 'main', path: 'check.sh', sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

async function main(): Promise<void> {
  await bootstrapIsolatedWsl();
  const readonlyCanary = await runIsolatedWslDiagnostics(policy('read-only'), new AbortController().signal);
  assert.deepEqual(readonlyCanary.files, []);
  const writableCanary = await runIsolatedWslDiagnostics(policy('project-only'), new AbortController().signal);
  assert.equal(Buffer.from(writableCanary.files[0]!.bytes).toString('utf8'), 'writable');
  for (const access of ['read-only', 'project-only'] as const) {
    const input = makeFile('echo ok\n');
    const result = await runIsolatedProgram(
      { policy: policy(access), program: DASH_SYNTAX_REF, files: [input], timeoutMs: 10_000 },
      new AbortController().signal,
    );
    assert.equal(result.exitCode, 0, `${access} positive dash syntax probe`);
    assert.deepEqual(Buffer.from(result.files[0]!.bytes), Buffer.from(input.bytes));
  }
  const negative = await runIsolatedProgram(
    {
      policy: policy('read-only'),
      program: DASH_SYNTAX_REF,
      files: [makeFile('if then\n')],
      timeoutMs: 10_000,
    },
    new AbortController().signal,
  );
  assert.notEqual(negative.exitCode, 0, 'invalid syntax must fail');
  const [first, second] = await Promise.all([
    runIsolatedProgram(
      { policy: policy('read-only'), program: DASH_SYNTAX_REF, files: [makeFile('echo first\n')], timeoutMs: 10_000 },
      new AbortController().signal,
    ),
    runIsolatedProgram(
      { policy: policy('read-only'), program: DASH_SYNTAX_REF, files: [makeFile('echo second\n')], timeoutMs: 10_000 },
      new AbortController().signal,
    ),
  ]);
  assert.deepEqual(Buffer.from(first.files[0]!.bytes), Buffer.from(makeFile('echo first\n').bytes));
  assert.deepEqual(Buffer.from(second.files[0]!.bytes), Buffer.from(makeFile('echo second\n').bytes));
  process.stdout.write('WSL isolated runtime probes passed\n');
}

await main();
