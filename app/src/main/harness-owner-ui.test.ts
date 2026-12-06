import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  HARNESS_NOTIFICATION_TEXT,
  revealHarnessArtifact,
  showHarnessNotification,
  type HarnessNotificationPorts,
} from './harness-owner-ui';

const tempRoot = () => fs.mkdtempSync(path.join('D:/CodexTemp', `harness-owner-ui-${process.pid}-`));

function artifactProof(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  return { path: file, dev: stat.dev.toString(), ino: stat.ino.toString() };
}

function notificationPorts(overrides: Partial<HarnessNotificationPorts> = {}) {
  const listeners = new Map<string, () => void>();
  const calls = { create: 0, show: 0, clicked: [] as Array<[string, number]>, options: undefined as unknown };
  let timeout: (() => void) | undefined;
  const ports: HarnessNotificationPorts = {
    supported: () => true,
    create: (options) => {
      calls.create++;
      calls.options = options;
      return {
        on: (event, listener) => listeners.set(event, listener),
        show: () => calls.show++,
      };
    },
    onClick: (requestId, requestVersion) => {
      calls.clicked.push([requestId, requestVersion]);
    },
    setTimeout: (callback) => {
      timeout = callback;
      return 'timer';
    },
    clearTimeout: () => undefined,
    ...overrides,
  };
  return { ports, listeners, calls, fireTimeout: () => timeout?.() };
}

test('notification sends only the fixed envelope, acknowledges show, and click uses the captured exact reference once', async () => {
  const input = { requestId: 'request-7', requestVersion: 3, text: HARNESS_NOTIFICATION_TEXT };
  const harness = notificationPorts();
  const pending = showHarnessNotification(input, harness.ports);
  input.requestId = 'mutated';
  input.requestVersion = 99;
  assert.deepEqual(harness.calls.options, { title: 'Harness', body: HARNESS_NOTIFICATION_TEXT, silent: true });
  assert.equal(harness.calls.show, 1);
  harness.listeners.get('click')?.();
  harness.listeners.get('show')?.();
  assert.equal(await pending, 'delivered');
  assert.deepEqual(harness.calls.clicked, [['request-7', 3]]);
});

test('invalid and unsupported notification envelopes fail closed without creating a notification', async () => {
  const invalid = notificationPorts();
  assert.equal(
    await showHarnessNotification(
      { requestId: 'r', requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT, body: 'secret' } as never,
      invalid.ports,
    ),
    'failed',
  );
  assert.equal(invalid.calls.create, 0);

  for (const requestId of ['two words', 'a'.repeat(201)]) {
    const invalidId = notificationPorts();
    assert.equal(
      await showHarnessNotification({ requestId, requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT }, invalidId.ports),
      'failed',
    );
    assert.deepEqual(invalidId.calls, { create: 0, show: 0, clicked: [], options: undefined });
  }

  const unsupported = notificationPorts({ supported: () => false });
  assert.equal(
    await showHarnessNotification({ requestId: 'r', requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT }, unsupported.ports),
    'failed',
  );
  assert.equal(unsupported.calls.create, 0);

  const supportThrows = notificationPorts({
    supported: () => {
      throw new Error('private support failure');
    },
  });
  assert.equal(
    await showHarnessNotification({ requestId: 'r', requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT }, supportThrows.ports),
    'unknown',
  );
  assert.equal(supportThrows.calls.create, 0);
});

test('default notification timer is cleared after the first synchronous acknowledgement', async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const scheduled: unknown[] = [];
  const cleared: unknown[] = [];
  const listeners = new Map<string, () => void>();
  globalThis.setTimeout = ((callback: () => void) => {
    const handle = { callback };
    scheduled.push(handle);
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: unknown) => {
    cleared.push(handle);
  }) as typeof clearTimeout;
  let pending: Promise<'delivered' | 'failed' | 'unknown'>;
  try {
    pending = showHarnessNotification(
      { requestId: 'job-7.read:v1', requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT },
      {
        supported: () => true,
        create: () => ({
          on: (event, listener) => listeners.set(event, listener),
          show: () => listeners.get('show')?.(),
        }),
        onClick: () => undefined,
      },
    );
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
  assert.equal(await pending!, 'delivered');
  assert.equal(scheduled.length, 1);
  assert.deepEqual(cleared, scheduled);
});

test('notification reports failure event, timeout, and thrown creation without retry or raw errors', async () => {
  const failed = notificationPorts();
  const failedPending = showHarnessNotification({ requestId: 'r', requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT }, failed.ports);
  failed.listeners.get('failed')?.();
  assert.equal(await failedPending, 'failed');
  assert.equal(failed.calls.show, 1);

  const timed = notificationPorts();
  const timedPending = showHarnessNotification({ requestId: 'r', requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT }, timed.ports);
  timed.fireTimeout();
  assert.equal(await timedPending, 'unknown');
  assert.equal(timed.calls.show, 1);

  const thrown = notificationPorts({
    create: () => {
      throw new Error('private raw failure');
    },
  });
  assert.equal(
    await showHarnessNotification({ requestId: 'r', requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT }, thrown.ports),
    'unknown',
  );

  const showThrows = notificationPorts({
    create: () => ({
      on: () => undefined,
      show: () => {
        throw new Error('private show failure');
      },
    }),
  });
  assert.equal(
    await showHarnessNotification({ requestId: 'r', requestVersion: 1, text: HARNESS_NOTIFICATION_TEXT }, showThrows.ports),
    'unknown',
  );
});

test('reveal accepts only an unchanged local regular file with matching bigint identity', (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'artifact.txt');
  fs.writeFileSync(file, 'local artifact');
  const proof = artifactProof(file);
  const revealed: string[] = [];
  revealHarnessArtifact(proof, { reveal: (value) => revealed.push(value) });
  assert.deepEqual(revealed, [file]);

  assert.throws(() => revealHarnessArtifact({ ...proof, ino: `${proof.ino}-wrong` }, { reveal: (value) => revealed.push(value) }), {
    message: 'HARNESS_ARTIFACT_UNAVAILABLE',
  });
  assert.equal(revealed.length, 1);
});

test('reveal rejects symlink, URL, UNC and extra fields with one fixed error', (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'artifact.txt');
  const link = path.join(root, 'link.txt');
  fs.writeFileSync(file, 'artifact');
  fs.symlinkSync(file, link);
  const proof = artifactProof(file);
  let reveals = 0;
  const ports = { reveal: () => reveals++ };

  for (const bad of [
    { ...artifactProof(link) },
    { ...proof, path: 'file:///C:/secret.txt' },
    { ...proof, path: '\\\\server\\share\\secret.txt' },
    { ...proof, path: '\\\\?\\C:\\secret.txt' },
    { ...proof, path: '\\secret.txt' },
    { ...proof, extra: true },
  ]) {
    assert.throws(() => revealHarnessArtifact(bad as never, ports), { message: 'HARNESS_ARTIFACT_UNAVAILABLE' });
  }
  assert.equal(reveals, 0);
});

test('reserved Windows device components are rejected before the first filesystem probe', (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'artifact.txt');
  fs.writeFileSync(file, 'artifact');
  const proof = artifactProof(file);
  const fsMutable = fs as unknown as { lstatSync: typeof fs.lstatSync };
  const originalLstat = fsMutable.lstatSync;
  let filesystemTouched = false;
  fsMutable.lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
    filesystemTouched = true;
    return originalLstat(...args);
  }) as typeof fs.lstatSync;
  try {
    for (const invalidPath of [
      'D:\\CON .exe\\artifact.txt',
      'D:\\COM¹.txt\\artifact.txt',
      'D:\\NUL\\artifact.txt',
      'D:\\CONIN$.txt\\artifact.txt',
    ]) {
      assert.throws(() => revealHarnessArtifact({ ...proof, path: invalidPath }, { reveal: () => undefined }), {
        message: 'HARNESS_ARTIFACT_UNAVAILABLE',
      });
    }
  } finally {
    fsMutable.lstatSync = originalLstat;
  }
  assert.equal(filesystemTouched, false);
});

test('notification click rejection is contained and does not change the delivery result', async () => {
  const harness = notificationPorts({ onClick: async () => Promise.reject(new Error('private callback error')) });
  const pending = showHarnessNotification({ requestId: 'r', requestVersion: 2, text: HARNESS_NOTIFICATION_TEXT }, harness.ports);
  harness.listeners.get('click')?.();
  harness.listeners.get('show')?.();
  assert.equal(await pending, 'delivered');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.calls.show, 1);
});
