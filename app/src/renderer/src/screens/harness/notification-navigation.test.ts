import assert from 'node:assert/strict';
import test from 'node:test';
import type { HarnessNotificationTarget, ParticipationRequestRef } from '@purpleflow/core';
import { HarnessOperations } from './operations';
import { openNotificationReference } from './notification-navigation';

const project = 'D:/Projects/A';
const ref: ParticipationRequestRef = { id: 'notification-one', project, version: 1, sourceSeq: 1, bindingDigest: 'a'.repeat(64) };
const target: HarnessNotificationTarget = { projectPath: project, runId: 'owner-wait', cycle: 1, executionId: 'execution-one' };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

test('notification lookup respects newer selection, A-B-A, unmount and foreign target; no dispatch capability', async () => {
  for (const change of ['selection', 'A-B-A', 'unmount', 'foreign']) {
    const operations = new HarnessOperations(project),
      read = deferred<HarnessNotificationTarget>(),
      commits: HarnessNotificationTarget[] = [];
    let mounted = true,
      calls = 0;
    const pending = openNotificationReference({
      operations,
      selection: operations.selectionRef(),
      ref,
      mounted: () => mounted,
      api: {
        openHarnessNotification: async (p, r) => {
          calls++;
          assert.equal(p, project);
          assert.deepEqual(r, ref);
          return read.promise;
        },
      },
      commit: (_generation, target) => commits.push(target),
    });
    if (change === 'selection') operations.selectRun('different-owner-choice', true);
    if (change === 'A-B-A') {
      operations.selectProject('D:/Projects/B');
      operations.selectProject(project);
    }
    if (change === 'unmount') mounted = false;
    read.resolve(change === 'foreign' ? { ...target, projectPath: 'D:/Projects/B' } : target);
    assert.equal(await pending, false);
    assert.equal(calls, 1);
    assert.deepEqual(commits, []);
  }
});

test('current request opens exact target while stale rejection cannot overwrite a later navigation', async () => {
  const operations = new HarnessOperations(project),
    first = deferred<HarnessNotificationTarget>(),
    commits: string[] = [];
  const base = {
    operations,
    selection: operations.selectionRef(),
    ref,
    mounted: () => true,
    commit: (_generation: number, next: HarnessNotificationTarget) => {
      assert.ok('runId' in next);
      commits.push(next.runId);
    },
  };
  const old = openNotificationReference({ ...base, api: { openHarnessNotification: () => first.promise } });
  assert.equal(await openNotificationReference({ ...base, api: { openHarnessNotification: async () => target } }), true);
  first.reject(new Error('Old failed lookup'));
  assert.equal(await old, false);
  assert.deepEqual(commits, [target.runId]);
  assert.equal(operations.selectedRunId, target.runId);
});

test('an exact center-only request opens without changing the selected run; foreign or stale references are refused', async () => {
  for (const changed of [false, true]) {
    const operations = new HarnessOperations(project);
    operations.selectRun('retained-run', true);
    const commits: HarnessNotificationTarget[] = [];
    const result = await openNotificationReference({
      operations,
      selection: operations.selectionRef(),
      ref,
      mounted: () => true,
      api: { openHarnessNotification: async () => ({ projectPath: project, request: { ...ref, version: changed ? 2 : 1 } }) },
      commit: (_generation, next) => commits.push(next),
    });
    assert.equal(result, !changed);
    assert.equal(commits.length, changed ? 0 : 1);
    assert.equal(operations.selectedRunId, 'retained-run');
  }
});
