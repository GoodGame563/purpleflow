import assert from 'node:assert/strict';
import test from 'node:test';
import { SiteTaskWork } from './services/site-task-work.js';
import type { RunFile } from './types.js';
import type { RunResult } from './proc.js';
import { emptyUsage } from './agents/common.js';

const run = () =>
  ({ id: 'assigned', sourcePackage: { version: 2, kind: 'site-automation', purpose: 'create', requestKey: 'key' } }) as RunFile;
const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((done) => (release = done));
  return { promise, release };
};
const normal = (): RunResult => ({ code: 0, signal: null, stdout: '', stderr: '', timedOut: false, killed: false, durationMs: 1 });

test('ordinary and v1 work keeps the original Promise and cannot acquire a site completion witness', async () => {
  const work = new SiteTaskWork(),
    value = run(),
    original = Promise.resolve(7);
  value.sourcePackage = { version: 1 } as RunFile['sourcePackage'];
  work.begin(value);
  let calls = 0;
  assert.equal(
    work.track(value.id, 'learn', () => (++calls, original)),
    original,
  );
  assert.equal(calls, 1);
  assert.equal(await work.settle(value), null);
});

test('completion waits for the issued outer function through its last write and refuses a later issuance', async () => {
  const work = new SiteTaskWork(),
    value = run(),
    gate = deferred();
  work.begin(value);
  let calls = 0,
    writes = 0,
    completed = false;
  const issued = work.track(value.id, 'summary', async () => {
    calls++;
    await gate.promise;
    writes++;
  });
  const settling = work.settle(value).then((proof) => {
    completed = true;
    return proof;
  });
  await Promise.resolve();
  assert.equal(completed, false);
  assert.equal(writes, 0);
  gate.release();
  await issued;
  const proof = await settling;
  assert.ok(proof);
  proof.assertCurrent();
  assert.equal(calls, 1);
  assert.equal(writes, 1);
  await work.track(value.id, 'manager', async () => undefined);
  assert.throws(() => proof.assertCurrent(), /SITE_TASK_COMPLETION_UNAVAILABLE/);
});

test('a pending control cannot deadlock its own drive, and Stop or restart cannot rearm completion', async () => {
  const work = new SiteTaskWork(),
    value = run(),
    gate = deferred();
  work.begin(value);
  const pending = work.track(value.id, 'control', () => gate.promise);
  assert.equal(await work.settle(value), null);
  gate.release();
  await pending;
  assert.ok(await work.settle(value));
  work.invalidate(value.id);
  work.begin(value);
  assert.equal(await work.settle(value), null);
  assert.equal(await new SiteTaskWork().settle(value), null);
});

test('uncertain process and agent outcomes are recorded before a caller can swallow the result', async () => {
  for (const abnormal of [{ timedOut: true }, { killed: true }, { localStop: 'unverified' as const }, { callbackError: true }]) {
    const work = new SiteTaskWork(),
      value = run();
    work.begin(value);
    await work.observeProcess(value.id, Promise.resolve({ ...normal(), ...abnormal }));
    assert.equal(await work.settle(value), null);
  }
  const work = new SiteTaskWork(),
    value = run();
  work.begin(value);
  await work.observeAgent(`${value.id}:learn`, Promise.resolve({ ok: false, text: '', timedOut: true, usage: emptyUsage() }));
  assert.equal(await work.settle(value), null);
  const fresh = new SiteTaskWork();
  fresh.begin(value);
  await assert.rejects(fresh.observeProcess(value.id, Promise.reject(Error('unknown process outcome'))));
  assert.equal(await fresh.settle(value), null);
  const malformed = new SiteTaskWork();
  malformed.begin(value);
  await assert.rejects(malformed.observeProcess(value.id, Promise.resolve(undefined as never)));
  assert.equal(await malformed.settle(value), null);
});
