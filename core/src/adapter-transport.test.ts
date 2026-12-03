import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fixture, type FixtureMode } from './adapters/testing/fixture.js';
import type { AdapterMethod } from './model/adapters.js';
import { createLocalOwnerPort } from './windows-receipts.js';

function localOwner(preview: { dataDir: string }) {
  if (process.platform !== 'win32') return undefined;
  const exe = fileURLToPath(new URL('../../app/native-bin/win32-x64/ProcessOwner.exe', import.meta.url));
  return createLocalOwnerPort(preview.dataDir, '4f44fbc2-f6c4-48b5-a605-bda2a89a4403', {
    exe,
    sha256: createHash('sha256').update(fs.readFileSync(exe)).digest('hex'),
  });
}

test('undeclared status is denied before owner preparation or admission', async (t) => {
  const f = await fixture(t, 'node');
  const { invoke: transportInvoke } = await import('./adapters/transport.js');
  let prepares = 0;
  let admissions = 0;
  const owner = {
    prepare: () => {
      prepares++;
      return {
        binary: { exe: path.join(f.preview.dataDir, 'unavailable-owner.exe'), sha256: '0'.repeat(64) },
        target: {
          root: path.join(f.preview.dataDir, 'receipts'),
          ref: {
            profileId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
            attemptId: 'a14f47bd-427e-4e16-a1c3-1d3eb6cf490c',
            ownerId: 'b14f47bd-427e-4e16-a1c3-1d3eb6cf490c',
          },
        },
      };
    },
    lookup: () => 'unverified' as const,
  };
  await assert.rejects(
    transportInvoke(
      f.preview,
      {
        protocol: 1,
        method: 'status',
        key: 'undeclared-status',
        operation: 'add',
        connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
        destination: 'local-fixture',
        config: {},
        input: { x: 1, y: 2 },
        secrets: {},
      },
      'adapter-fixture',
      () => {},
      () => {
        admissions++;
      },
      owner,
    ),
    (error: unknown) => (error as { code?: string }).code === 'ACCESS',
  );
  assert.equal(prepares, 0);
  assert.equal(admissions, 0);
});

test('declared status reaches the trusted transport path', async (t) => {
  const f = await fixture(t, 'node', 'normal', { status: true });
  const { invoke: transportInvoke } = await import('./adapters/transport.js');
  let prepares = 0;
  let admissions = 0;
  const baseOwner = localOwner(f.preview);
  const owner = baseOwner
    ? {
        prepare: () => {
          prepares++;
          return baseOwner.prepare();
        },
        lookup: baseOwner.lookup.bind(baseOwner),
      }
    : undefined;
  const reply = await transportInvoke(
    f.preview,
    {
      protocol: 1,
      method: 'status',
      key: 'declared-status',
      operation: 'add',
      connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
      destination: 'local-fixture',
      config: {},
      input: { x: 1, y: 2 },
      secrets: {},
    },
    'adapter-fixture',
    () => {},
    () => {
      admissions++;
    },
    owner,
  );
  assert.equal(reply.state, 'unknown');
  assert.equal(admissions, 1);
  assert.equal(prepares, process.platform === 'win32' ? 1 : 0);
});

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

test(
  'Windows adapter transport refuses a missing trusted owner before the admission callback',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t, 'node');
    let gateCalled = false;
    const { invoke: transportInvoke } = await import('./adapters/transport.js');
    await assert.rejects(
      transportInvoke(
        f.preview,
        {
          protocol: 1,
          method: 'preflight',
          key: 'missing-owner',
          operation: 'add',
          connectionId: '4f44fbc2-f6c4-48b5-a605-bda2a89a4403',
          destination: 'local-fixture',
          config: {},
          input: { x: 1, y: 2 },
          secrets: {},
        },
        'adapter-fixture',
        () => {},
        () => {
          gateCalled = true;
        },
      ),
      (error: unknown) => (error as { code?: string }).code === 'OWNER_UNAVAILABLE',
    );
    assert.equal(gateCalled, false);
  },
);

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
  ['event-bad-json', 'JSON'],
  ['state-array', 'SCHEMA'],
  ['protocol-two', 'JSON'],
] as Array<[FixtureMode, string]>) {
  test(`transport maps ${mode} to ${code}`, async (t) => {
    const f = await fixture(t, 'node', mode);
    const opts = mode === 'secret-echo' ? { secrets: { token: 'fixture-secret-value' } } : {};
    await assert.rejects(f.invoke('execute', { x: 1, y: 2 }, opts), (error: unknown) => (error as { code?: string }).code === code);
  });
}

test('transport normalizes event callback errors for terminated and unterminated event lines', async (t) => {
  for (const mode of ['event-fragment', 'event-tail'] as const) {
    const f = await fixture(t, 'node', mode);
    await assert.rejects(
      f.invoke('execute', { x: 1, y: 2 }, {}, () => {
        throw new Error('synthetic-event-callback-secret');
      }),
      (error: unknown) =>
        (error as { code?: string }).code === 'EVENT_CONFLICT' &&
        !(error instanceof Error && error.message.includes('synthetic-event-callback-secret')),
    );
  }
});

test('transport preserves event parser diagnostics on LF and rejects async journal callbacks', async (t) => {
  const malformed = await fixture(t, 'node', 'event-bad-json');
  await assert.rejects(malformed.invoke('execute', { x: 1, y: 2 }), (error: unknown) => (error as { code?: string }).code === 'JSON');
  const secret = await fixture(t, 'node', 'event-secret');
  await assert.rejects(
    secret.invoke('execute', { x: 1, y: 2 }, { secrets: { token: 'synthetic-event-secret' } }),
    (error: unknown) => (error as { code?: string }).code === 'SECRET_ECHO',
  );
  const asyncEvent = await fixture(t, 'node', 'event-fragment');
  await assert.rejects(
    asyncEvent.invoke('execute', { x: 1, y: 2 }, {}, async () => {}),
    (error: unknown) => (error as { code?: string }).code === 'EVENT_CONFLICT',
  );
  const reasonArray = await fixture(t, 'node', 'reason-array');
  await assert.rejects(reasonArray.invoke('preflight', { x: 1, y: 2 }), (error: unknown) => (error as { code?: string }).code === 'SCHEMA');
});

for (const runtime of ['node', 'python'] as const) {
  test(`transport clears inherited PATH and Python search variables for ${runtime}`, async (t) => {
    const f = await fixture(t, runtime, 'env-report');
    const originalPath = process.env.PATH;
    const originalPythonPath = process.env.PYTHONPATH;
    const originalNodeOptions = process.env.NODE_OPTIONS;
    const marker = 'SYNTHETIC_ADAPTER_PATH_MARKER';
    try {
      process.env.PYTHONPATH = marker;
      process.env.NODE_OPTIONS = marker;
      for (const parentKey of ['Path', 'PATH']) {
        process.env[parentKey] = `${marker};${originalPath ?? ''}`;
        await f.invoke('execute', { x: 1, y: 2 });
        const env = JSON.parse(fs.readFileSync(path.join(f.preview.workDirectory!, 'env-report.json'), 'utf8')) as Record<string, string>;
        assert.equal(env.PATH, '');
        assert.equal(
          Object.values(env).some((value) => value.includes(marker)),
          false,
        );
        assert.equal(env.PYTHONPATH, '');
        assert.equal(env.PYTHONHOME, '');
        assert.equal(env.NODE_OPTIONS, undefined);
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalPythonPath === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = originalPythonPath;
      if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = originalNodeOptions;
    }
  });
}

test('Python imports an immutable neighboring module across repeated runs without bytecode writes', async (t) => {
  const f = await fixture(t, 'python', 'import-helper');
  assert.equal((await f.invoke('execute', { x: 1, y: 2 })).state, 'succeeded');
  assert.equal((await f.invoke('execute', { x: 3, y: 4 })).state, 'succeeded');
  const installed = f.preview.installedPath!;
  assert.equal(fs.existsSync(path.join(installed, '__pycache__')), false);
});

test('bounded timeout and output limit preserve local stop proof', async (t) => {
  const expectedLocalStop = process.platform === 'win32' ? undefined : 'unverified';
  for (const [mode, code] of [
    ['timeout', 'TIMEOUT'],
    ['stdout-overflow', 'LIMIT'],
  ] as const) {
    const f = await fixture(t, 'node', mode);
    await assert.rejects(
      f.invoke('execute', { x: 1, y: 2 }),
      (error: unknown) =>
        (error as { code?: string; localStop?: string }).code === code && (error as { localStop?: string }).localStop === expectedLocalStop,
    );
  }
});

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
      localOwner(f.preview),
    ),
    (error: unknown) => (error as { code?: string }).code === 'ACCESS',
  );
  assert.equal(spawned, true);
  const invalidProtocol = { ...request, protocol: 2 as unknown as 1 };
  await assert.rejects(
    invoke(
      f.preview,
      invalidProtocol,
      'adapter-fixture',
      () => {},
      () => {},
    ),
    (error: unknown) => (error as { code?: string }).code === 'ACCESS',
  );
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

test('transport checks the installed snapshot again after the synchronous pre-spawn gate', async (t) => {
  const f = await fixture(t, 'node');
  const entry = path.join(f.preview.installedPath!, f.preview.manifest.entry);
  const request = {
    protocol: 1 as const,
    method: 'execute' as AdapterMethod,
    key: 'post-gate-change',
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
        fs.chmodSync(entry, 0o666);
        fs.appendFileSync(entry, '\n// changed during the gate');
      },
      localOwner(f.preview),
    ),
    (error: unknown) => (error as { code?: string }).code === 'PACKAGE_CHANGED',
  );
});

test(
  'Windows transport preserves receipt publication failure and unverified stop state',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const fWithOwner = await fixture(t, 'node', 'receipt-failure', {
      localOwner: (preview) => {
        const port = localOwner(preview)!;
        const seed = port.prepare();
        const target = { ...seed.target, ref: { ...seed.target.ref, attemptId: 'a14f47bd-427e-4e16-a1c3-1d3eb6cf490c' } };
        return { prepare: () => ({ binary: seed.binary, target }), lookup: port.lookup.bind(port) };
      },
    });
    await assert.rejects(
      fWithOwner.invoke('execute', { x: 1, y: 2 }),
      (error: unknown) =>
        (error as { code?: string; localStop?: string }).code === 'RECEIPT_FAILED' &&
        (error as { localStop?: string }).localStop === 'unverified',
    );
  },
);
