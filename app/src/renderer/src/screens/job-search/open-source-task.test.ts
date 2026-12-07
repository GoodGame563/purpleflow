import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunFile } from '@purpleflow/core';
import type { JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import { resolveJobSourceTask } from './open-source-task';

const target = { kind: 'harness' as const, id: 'retained-task' };
function fixture() {
  const identity = { version: 1, projectId: 'project-a', source: { id: 'source-a', version: 1 }, requestKey: 'original-request' };
  const item = { source: identity.source, taskRef: target, taskPreparation: { requestKey: identity.requestKey } };
  const view = { projectId: identity.projectId, sourceWorkspaceView: { sources: [item] } } as unknown as JobWorkspaceView;
  const run = { id: target.id, sourcePackage: identity } as unknown as RunFile;
  return { view, run, api: { getJobSearchWorkspace: async () => view, getRun: async () => run } };
}
test('opens only the exact existing ordinary coding task after current retained scope is rechecked', async () => {
  const f = fixture();
  let reads = 0,
    runReads = 0;
  const result = await resolveJobSourceTask('project-a', target, {
    getJobSearchWorkspace: async () => {
      reads++;
      return f.view;
    },
    getRun: async () => {
      runReads++;
      return f.run;
    },
  });
  assert.deepEqual(result, { state: 'ready', id: target.id });
  assert.equal(reads, 2);
  assert.equal(runReads, 1);
});
test('missing retained task and legacy chat do not read a run or start a replacement', async () => {
  const f = fixture();
  let runReads = 0;
  const api = {
    ...f.api,
    getJobSearchWorkspace: async () => ({ ...f.view, sourceWorkspaceView: { sources: [] } }),
    getRun: async () => {
      runReads++;
      return f.run;
    },
  };
  assert.equal((await resolveJobSourceTask('project-a', target, api)).state, 'unavailable');
  assert.equal((await resolveJobSourceTask('project-a', { kind: 'chat', id: 'legacy-chat' }, api)).state, 'unavailable');
  assert.equal(runReads, 0);
});
test('foreign project/source/request metadata and a missing profile never mount the run', async () => {
  for (const changed of [
    { projectId: 'project-b' },
    { source: { id: 'other', version: 1 } },
    { source: { id: 'source-a', version: 2 } },
    { requestKey: 'other-request' },
  ]) {
    const f = fixture();
    f.run.sourcePackage = { ...f.run.sourcePackage!, ...changed };
    assert.equal((await resolveJobSourceTask('project-a', target, f.api)).state, 'unavailable');
  }
  const f = fixture();
  assert.equal((await resolveJobSourceTask('project-a', target, { ...f.api, getRun: async () => null })).state, 'unavailable');
});
test('late retained-link removal refuses publication and raw backend paths stay out of the diagnostic', async () => {
  const f = fixture();
  let reads = 0;
  const result = await resolveJobSourceTask('project-a', target, {
    ...f.api,
    getJobSearchWorkspace: async () => {
      reads++;
      return reads === 1 ? f.view : { ...f.view, sourceWorkspaceView: { sources: [] } };
    },
  });
  assert.equal(result.state, 'unavailable');
  const denied = await resolveJobSourceTask('project-a', target, {
    ...f.api,
    getRun: async () => {
      throw new Error('D:/PRIVATE_FOREIGN_PROFILE');
    },
  });
  assert.equal(denied.state, 'unavailable');
  assert.equal(JSON.stringify(denied).includes('PRIVATE_'), false);
});
test('a site assignment cannot be opened through a job-source link, even with matching extra job fields', async () => {
  const f = fixture();
  f.run.sourcePackage = {
    ...f.run.sourcePackage!,
    version: 2,
    kind: 'site-automation',
    automationId: 'site-task',
    purpose: 'create',
  } as unknown as NonNullable<RunFile['sourcePackage']>;
  assert.equal((await resolveJobSourceTask('project-a', target, f.api)).state, 'unavailable');
});
