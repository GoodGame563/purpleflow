import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, type FixtureMode } from './adapters/testing/fixture.js';
import type { AdapterMethod } from './model/adapters.js';

for (const runtime of ['python', 'node'] as const) {
  test(`bounded adapter protocol runs a real ${runtime} process`, async (t) => {
    const f = await fixture(t, runtime);
    assert.equal((await f.invoke('preflight', { x: 3, y: 4 })).state, 'ready');
    const result = await f.invoke('execute', { x: 3, y: 4 });
    assert.equal(result.state, 'succeeded');
    if (result.state === 'succeeded') {
      assert.deepEqual(result.output, { sum: 7 });
      assert.equal(result.artifacts.receipt, '7');
    }
  });
}

test('transport buffers fragmented event prefixes, CRLF and Unicode before publishing notices', async (t) => {
  const f = await fixture(t, 'node', 'event-fragment');
  const notices: string[] = [];
  const result = await f.invoke('execute', { x: 2, y: 5 }, {}, (notice) => notices.push(`${notice.id}:${notice.externalId}`));
  assert.equal(result.state, 'succeeded');
  assert.deepEqual(notices, ['n1:✓']);
});

for (const [mode, code] of [
  ['bad-utf8', 'JSON'],
  ['wrong-key', 'JSON'],
  ['exit-one', 'EXIT'],
  ['stdout-overflow', 'LIMIT'],
  ['stderr-overflow', 'LIMIT'],
  ['secret-echo', 'SECRET_ECHO'],
  ['missing-artifact', 'ARTIFACT'],
  ['event-conflict', 'EVENT_CONFLICT'],
] as Array<[FixtureMode, string]>) {
  test(`transport maps ${mode} to ${code}`, async (t) => {
    const f = await fixture(t, 'node', mode);
    const opts = mode === 'secret-echo' ? { secrets: { token: 'fixture-secret-value' } } : {};
    await assert.rejects(f.invoke('execute', { x: 1, y: 2 }, opts), (error: unknown) => (error as { code?: string }).code === code);
  });
}

test('transport enforces the request byte limit and the synchronous pre-spawn gate', async (t) => {
  const f = await fixture(t, 'node');
  await assert.rejects(
    f.invoke('execute', { x: 1, y: 2 }, { secrets: { token: 'x'.repeat(1024 * 1024) } }),
    (error: unknown) => (error as { code?: string }).code === 'LIMIT',
  );
  let spawned = false;
  const request = {
    protocol: 1 as const,
    method: 'execute' as AdapterMethod,
    key: 'denied',
    operation: 'add',
    connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
    destination: 'local-fixture',
    config: {},
    input: { x: 1, y: 2 },
    secrets: {},
  };
  const { invoke } = await import('./adapters/transport.js');
  await assert.rejects(
    invoke(
      f.preview,
      request,
      'adapter-fixture',
      () => {},
      () => {
        spawned = true;
        throw new Error('denied');
      },
    ),
    (error: unknown) => (error as { code?: string }).code === 'ACCESS',
  );
  assert.equal(spawned, true);
});

test('transport checks pinned bytes and runtime availability before the pre-spawn gate', async (t) => {
  const f = await fixture(t, 'node');
  let gateCalled = false;
  const request = {
    protocol: 1 as const,
    method: 'execute' as AdapterMethod,
    key: 'corrupt-revision',
    operation: 'add',
    connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
    destination: 'local-fixture',
    config: {},
    input: { x: 1, y: 2 },
    secrets: {},
  };
  const { invoke } = await import('./adapters/transport.js');
  const entry = path.join(f.preview.installedPath!, f.preview.manifest.entry);
  fs.chmodSync(entry, 0o666);
  fs.appendFileSync(entry, '\n// changed after install');
  await assert.rejects(
    invoke(
      f.preview,
      request,
      'adapter-fixture',
      () => {},
      () => {
        gateCalled = true;
      },
    ),
    (error: unknown) => (error as { code?: string }).code === 'PACKAGE_CHANGED',
  );
  assert.equal(gateCalled, false);

  const runtimeFixture = await fixture(t, 'node');
  const runtime = runtimeFixture.preview.runtimePath!;
  runtimeFixture.preview.runtimePath = path.join(path.dirname(runtime), 'missing-runtime.exe');
  await assert.rejects(
    invoke(
      runtimeFixture.preview,
      request,
      'adapter-fixture',
      () => {},
      () => {
        gateCalled = true;
      },
    ),
    (error: unknown) => (error as { code?: string }).code === 'RUNTIME',
  );
  assert.equal(gateCalled, false);
});
