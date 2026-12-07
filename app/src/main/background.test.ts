import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  backgroundLogin,
  backgroundProfileId,
  nativeBackgroundEnabled,
  qaOffscreenRenderingEnabled,
  trustedBackgroundOwner,
  type LoginItemPort,
} from './background';
import { createBackgroundTimer, type BackgroundTimerCore } from './background-timer';
const LOGIN_PROFILE = 'C:\\Users\\fixture\\AppData\\Roaming\\Harness';
const LOGIN_ARGS = ['--background', '--background-profile=' + LOGIN_PROFILE];

test('native background test opt-in is limited to hidden unpackaged Windows', () => {
  const enabled = new Set([
    'win32|visible|development|off',
    'win32|visible|development|on',
    'win32|visible|packaged|off',
    'win32|visible|packaged|on',
    'win32|hidden|development|on',
  ]);
  let cases = 0;
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    for (const hidden of [false, true]) {
      for (const packaged of [false, true]) {
        for (const testOptIn of [false, true]) {
          const key = [platform, hidden ? 'hidden' : 'visible', packaged ? 'packaged' : 'development', testOptIn ? 'on' : 'off'].join('|');
          assert.equal(nativeBackgroundEnabled(platform, hidden, packaged, testOptIn), enabled.has(key), key);
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 24);
});

test('offscreen rendering opt-in is limited to hidden unpackaged test windows', () => {
  const cases: Array<[boolean, boolean, boolean, boolean]> = [
    [false, false, false, false],
    [false, false, true, false],
    [true, false, false, false],
    [true, false, true, true],
    [true, true, true, false],
    [false, true, true, false],
  ];
  for (const [hidden, packaged, testOptIn, expected] of cases) {
    assert.equal(qaOffscreenRenderingEnabled(hidden, packaged, testOptIn), expected);
  }
});

function loginFixture() {
  const executable = 'C:\\Program Files\\Harness\\Harness.exe';
  const writes: unknown[] = [];
  let value: ReturnType<LoginItemPort['get']> = { openAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [] };
  const port: LoginItemPort = {
    get: (options) => {
      assert.deepEqual(options, { path: executable, args: LOGIN_ARGS });
      return value;
    },
    set: (options) => {
      writes.push(options);
      value = {
        openAtLogin: options.openAtLogin,
        executableWillLaunchAtLogin: options.openAtLogin,
        launchItems: [{ path: executable, args: options.args, scope: 'user', enabled: options.openAtLogin }],
      };
    },
  };
  return {
    executable,
    writes,
    port,
    setReadback: (next: typeof value) => {
      value = next;
    },
  };
}

test('login state reads exact current-user EXE/args and observes OS disable without registering', () => {
  const f = loginFixture(),
    login = backgroundLogin('win32', true, f.executable, f.port, LOGIN_PROFILE);
  assert.equal(login.status().enabled, false);
  assert.deepEqual(f.writes, []);
  assert.equal(login.set(true).enabled, true);
  assert.deepEqual(f.writes, [{ openAtLogin: true, enabled: true, path: f.executable, args: LOGIN_ARGS }]);
  for (const patch of [{ enabled: false }, { path: 'C:\\Foreign.exe' }, { args: ['--other'] }, { scope: 'machine' as const }]) {
    f.setReadback({
      openAtLogin: true,
      executableWillLaunchAtLogin: true,
      launchItems: [{ path: f.executable, args: LOGIN_ARGS, scope: 'user', enabled: true, ...patch }],
    });
    assert.equal(login.status().enabled, false);
  }
  assert.equal(login.set(false).enabled, false);
  assert.equal(f.writes.length, 2);
});

test('login refusal/readback mismatch is visible; dev and other platforms never register', () => {
  const f = loginFixture();
  const refusal = backgroundLogin(
    'win32',
    true,
    f.executable,
    {
      ...f.port,
      set() {
        throw new Error('registration denied');
      },
    },
    LOGIN_PROFILE,
  );
  assert.match(refusal.set(true).error!, /registration denied/);
  const mismatch = backgroundLogin('win32', true, f.executable, { ...f.port, set() {} }, LOGIN_PROFILE);
  assert.match(mismatch.set(true).error!, /Windows/);
  for (const [platform, packaged] of [
    ['win32', false],
    ['linux', true],
  ] as const) {
    const unsupported = backgroundLogin(
      platform,
      packaged,
      f.executable,
      f.port,
      platform === 'linux' ? '/home/fixture/Harness' : LOGIN_PROFILE,
    );
    assert.equal(unsupported.status().supported, false);
    assert.ok(unsupported.set(true).error);
  }
  assert.deepEqual(f.writes, []);
});

test('private identity survives reopen and corrupt metadata is not replaced; helper expected hash is independent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-background-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = backgroundProfileId(dir);
  assert.equal(backgroundProfileId(dir), id);
  const file = path.join(dir, 'background-profile-id');
  fs.writeFileSync(file, 'invalid');
  assert.throws(() => backgroundProfileId(dir), /Invalid private/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'invalid');
  const helper = path.join(dir, 'helper.exe');
  fs.writeFileSync(helper, 'owned fixture');
  const expected = createHash('sha256').update('owned fixture').digest('hex');
  assert.deepEqual(trustedBackgroundOwner(helper, expected), { exe: helper, sha256: expected });
  fs.writeFileSync(helper, 'tampered');
  assert.throws(() => trustedBackgroundOwner(helper, expected), /digest mismatch/);
  assert.throws(() => trustedBackgroundOwner(helper, null), /trusted build identity/);
  assert.throws(() => trustedBackgroundOwner(path.join(dir, 'missing'), expected), /ENOENT/);
});

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function timerFixture(core: BackgroundTimerCore) {
  let now = 100;
  let seq = 0;
  const timers = new Map<number, { delay: number; work: () => void }>();
  const errors: unknown[] = [];
  const host = createBackgroundTimer(
    core,
    {
      now: () => now,
      set(delay, work) {
        const id = ++seq;
        timers.set(id, { delay, work });
        return id;
      },
      clear(id) {
        timers.delete(id as number);
      },
    },
    (error) => errors.push(error),
  );
  return {
    host,
    timers,
    errors,
    time(value: number) {
      now = value;
    },
    fire() {
      const [id, timer] = [...timers][0];
      timers.delete(id);
      timer.work();
    },
  };
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

test('a due-read failure is reported without escaping an ordinary Core call wake; a later explicit wake can recover', async () => {
  let broken = true;
  const f = timerFixture({
    recoverBackground: async () => {},
    tickBackground: async () => {},
    closeBackground: async () => {},
    nextBackgroundDue: () => {
      if (broken) throw new Error('NOTIFICATION_COORDINATOR_UNAVAILABLE');
      return 150;
    },
  });
  await f.host.start();
  assert.equal(f.errors.length, 1);
  assert.equal(f.timers.size, 0);
  assert.doesNotThrow(() => f.host.changed());
  assert.equal(f.errors.length, 2);
  broken = false;
  f.host.changed();
  assert.equal(f.timers.size, 1);
  await f.host.close();
});

test('one utility timer starts only after recover; completion and resume re-evaluate Core due time', async () => {
  const recovery = deferred();
  let recovers = 0,
    due: number | null = 150;
  const ticks: number[] = [];
  const f = timerFixture({
    recoverBackground() {
      recovers++;
      return recovery.promise;
    },
    async tickBackground(now) {
      ticks.push(now!);
      due = null;
    },
    nextBackgroundDue: () => due,
    async closeBackground() {},
  });
  f.host.changed();
  assert.equal(f.timers.size, 0);
  const first = f.host.start(),
    second = f.host.start();
  assert.equal(recovers, 1);
  assert.equal(f.timers.size, 0);
  recovery.release();
  await Promise.all([first, second]);
  assert.equal([...f.timers.values()][0].delay, 50);
  f.time(500);
  f.host.changed();
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 0);
  f.fire();
  await settle();
  assert.deepEqual(ticks, [500]);
  assert.equal(f.timers.size, 0);
  due = 700;
  f.host.changed();
  assert.equal([...f.timers.values()][0].delay, 200);
  await f.host.close();
  assert.equal(f.timers.size, 0);
  f.host.changed();
  assert.equal(f.timers.size, 0);
});

test('shutdown closes Core admission immediately and awaits admitted tick and recovery; no late rearm', async () => {
  const work = deferred();
  let closed = 0,
    ticks = 0;
  const f = timerFixture({
    async recoverBackground() {},
    async tickBackground() {
      ticks++;
      await work.promise;
    },
    nextBackgroundDue: () => 0,
    async closeBackground() {
      closed++;
    },
  });
  await f.host.start();
  f.fire();
  await settle();
  assert.equal(ticks, 1);
  let finished = false;
  const closing = f.host.close().then(() => {
    finished = true;
  });
  assert.equal(closed, 1);
  f.host.changed();
  assert.equal(f.timers.size, 0);
  await settle();
  assert.equal(finished, false);
  work.release();
  await closing;
  await f.host.close();
  assert.equal(closed, 1);
  assert.equal(f.timers.size, 0);
  const recovery = deferred();
  let recoveryClose = 0;
  const pending = timerFixture({
    recoverBackground: () => recovery.promise,
    async tickBackground() {
      assert.fail('closed');
    },
    nextBackgroundDue: () => 0,
    async closeBackground() {
      recoveryClose++;
    },
  });
  const start = pending.host.start();
  const stop = pending.host.close();
  assert.equal(recoveryClose, 1);
  recovery.release();
  await Promise.all([start, stop]);
  assert.equal(pending.timers.size, 0);
});

test('failed tick is reported without automatic effect retry; failed close remains a failure', async () => {
  const failure = new Error('unknown outcome');
  const f = timerFixture({
    async recoverBackground() {},
    async tickBackground() {
      throw failure;
    },
    nextBackgroundDue: () => 0,
    async closeBackground() {
      throw new Error('not confirmed closed');
    },
  });
  await f.host.start();
  f.fire();
  await settle();
  assert.deepEqual(f.errors, [failure]);
  assert.equal(f.timers.size, 0);
  await assert.rejects(f.host.close(), /Background shutdown failed/);
  assert.equal(f.timers.size, 0);
});
