import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunFile, SiteAutomationTaskView } from '@purpleflow/core';
import { resolveSiteAutomationTask } from './open-site-task';

const ref = { automationId: 'site-a', briefRevision: 1, requestKey: 'request-a' };
function fixture() {
  const linked: SiteAutomationTaskView = {
    state: 'linked',
    ref,
    task: { requestKey: ref.requestKey, runId: 'run-a', state: 'running' },
    candidate: null,
  };
  const run = { id: 'run-a', sourcePackage: { version: 2, kind: 'site-automation', projectId: 'project-a', ...ref } } as unknown as RunFile;
  return { linked, run, api: { lookupSiteAutomationTask: async () => linked, getRun: async () => run } };
}
test('site Open resolves the retained reference twice and mounts only the exact existing site RunFile', async () => {
  const f = fixture();
  let lookups = 0,
    reads = 0;
  const value = await resolveSiteAutomationTask('project-a', ref, {
    lookupSiteAutomationTask: async () => {
      lookups++;
      return f.linked;
    },
    getRun: async () => {
      reads++;
      return f.run;
    },
  });
  assert.deepEqual(value, { state: 'ready', id: 'run-a' });
  assert.equal(lookups, 2);
  assert.equal(reads, 1);
});
test('a different retained ref cannot read a run, and job/foreign identities never mount', async () => {
  const f = fixture();
  let reads = 0;
  const wrong = await resolveSiteAutomationTask(
    'project-a',
    { ...ref, requestKey: 'another' },
    {
      ...f.api,
      getRun: async () => {
        reads++;
        return f.run;
      },
    },
  );
  assert.equal(wrong.state, 'unavailable');
  assert.equal(reads, 0);
  for (const patch of [
    { version: 1 },
    { projectId: 'project-b' },
    { automationId: 'site-b' },
    { briefRevision: 2 },
    { requestKey: 'other' },
  ]) {
    const item = fixture();
    item.run.sourcePackage = { ...item.run.sourcePackage!, ...patch } as RunFile['sourcePackage'];
    assert.equal((await resolveSiteAutomationTask('project-a', ref, item.api)).state, 'unavailable');
  }
});
test('late loss of the retained reference and missing profile refuse Open without leaking raw diagnostics', async () => {
  const f = fixture();
  let lookups = 0;
  const lost = await resolveSiteAutomationTask('project-a', ref, {
    ...f.api,
    lookupSiteAutomationTask: async () => (++lookups === 1 ? f.linked : { state: 'unknown', reason: 'Missing' }),
  });
  assert.equal(lost.state, 'unavailable');
  assert.equal((await resolveSiteAutomationTask('project-a', ref, { ...f.api, getRun: async () => null })).state, 'unavailable');
  const denied = await resolveSiteAutomationTask('project-a', ref, {
    ...f.api,
    getRun: async () => {
      throw Error('D:/PRIVATE_FOREIGN_PROFILE');
    },
  });
  assert.equal(JSON.stringify(denied).includes('PRIVATE_'), false);
});

test('a final unknown retained task needs a fresh matching profile, while an existing unknown run remains openable', async () => {
  for (const exists of [false, true]) {
    const f = fixture();
    let lookups = 0,
      reads = 0;
    const result = await resolveSiteAutomationTask('project-a', ref, {
      lookupSiteAutomationTask: async () => (++lookups === 1 ? f.linked : { ...f.linked, task: { ...f.linked.task, state: 'unknown' } }),
      getRun: async () => (++reads === 1 || exists ? f.run : null),
    });
    assert.equal(result.state, exists ? 'ready' : 'unavailable');
    assert.equal(reads, 2);
  }
});
