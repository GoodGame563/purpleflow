import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackgroundDesktopStatus } from '../../../../shared/ipc';
import { BackgroundSettingsOperations, type BackgroundSettingsApi } from './background-settings-operations';

const status = (enabled = false): BackgroundDesktopStatus => ({
  enabled: true,
  trayAvailable: true,
  error: null,
  login: { supported: true, enabled, executable: 'C:/Harness/Harness.exe', args: ['--background'], error: null },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((a) => {
    resolve = a;
  });
  return { promise, resolve };
}
function api(overrides: Partial<BackgroundSettingsApi> = {}): BackgroundSettingsApi {
  return { backgroundStatus: async () => status(), setBackgroundAutostart: async (enabled) => status(enabled), ...overrides };
}

test('construction and repeated status reads never register a login item', async () => {
  let reads = 0;
  const operations = new BackgroundSettingsOperations(
    api({
      backgroundStatus: async () => {
        reads++;
        return status();
      },
      setBackgroundAutostart: async () => assert.fail('registration without explicit click'),
    }),
  );
  assert.equal(reads, 0);
  await operations.refresh();
  await operations.refresh();
  assert.equal(reads, 2);
  assert.equal(operations.snapshot().status?.login.enabled, false);
});

test('explicit enable uses actual OS readback; denied registration cannot show desired state', async () => {
  const operations = new BackgroundSettingsOperations(
    api({
      setBackgroundAutostart: async (enabled) => {
        assert.equal(enabled, true);
        const result = status(false);
        result.login.error = 'Registration rejected';
        return result;
      },
    }),
  );
  await operations.refresh();
  await operations.setAutostart(true);
  assert.equal(operations.snapshot().status?.login.enabled, false);
  assert.equal(operations.snapshot().status?.login.error, 'Registration rejected');
});

test('old read cannot overwrite explicit disable; pending action prevents double-click and automatic reads', async () => {
  const oldRead = deferred<BackgroundDesktopStatus>();
  const mutation = deferred<BackgroundDesktopStatus>();
  let reads = 0;
  let changes = 0;
  const operations = new BackgroundSettingsOperations(
    api({
      backgroundStatus: async () => (++reads === 1 ? status(true) : oldRead.promise),
      setBackgroundAutostart: async (enabled) => {
        assert.equal(enabled, false);
        changes++;
        return mutation.promise;
      },
    }),
  );
  await operations.refresh();
  const stale = operations.refresh();
  const change = operations.setAutostart(false);
  await operations.setAutostart(false);
  await operations.refresh();
  assert.equal(changes, 1);
  assert.equal(reads, 2);
  mutation.resolve(status(false));
  await change;
  oldRead.resolve(status(true));
  await stale;
  assert.equal(operations.snapshot().status?.login.enabled, false);
});

test('unsupported or unknown OS status cannot be toggled; mutation error clears stale OS claims', async () => {
  const unsupported = status();
  unsupported.login.supported = false;
  const unavailable = new BackgroundSettingsOperations(
    api({
      backgroundStatus: async () => unsupported,
      setBackgroundAutostart: async () => assert.fail('unsupported mutation'),
    }),
  );
  await unavailable.setAutostart(true);
  await unavailable.refresh();
  await unavailable.setAutostart(true);
  const failing = new BackgroundSettingsOperations(
    api({
      setBackgroundAutostart: async () => {
        throw new Error('IPC failed');
      },
    }),
  );
  await failing.refresh();
  await failing.setAutostart(true);
  assert.equal(failing.snapshot().status, null);
  assert.equal(failing.snapshot().error, 'IPC failed');
  assert.equal(failing.snapshot().busy, false);
});

test('responses after leaving settings do not update a disposed observer', async () => {
  const pending = deferred<BackgroundDesktopStatus>();
  const operations = new BackgroundSettingsOperations(api({ backgroundStatus: () => pending.promise }));
  const read = operations.refresh();
  operations.dispose();
  pending.resolve(status(true));
  await read;
  assert.equal(operations.snapshot().status, null);
});

test('resolved OS read error is unknown and cannot authorize a toggle until a successful recheck', async () => {
  const unreadable = status(false);
  unreadable.login.error = 'Cannot read login item';
  let reads = 0;
  const changes: boolean[] = [];
  const operations = new BackgroundSettingsOperations(
    api({
      backgroundStatus: async () => (++reads === 1 ? unreadable : status(true)),
      setBackgroundAutostart: async (enabled) => {
        changes.push(enabled);
        return status(enabled);
      },
    }),
  );
  await operations.refresh();
  await operations.setAutostart(true);
  assert.deepEqual(changes, []);
  assert.equal(operations.snapshot().status?.login.error, 'Cannot read login item');
  await operations.refresh();
  await operations.setAutostart(false);
  assert.deepEqual(changes, [false]);
  assert.equal(operations.snapshot().status?.login.enabled, false);
});
