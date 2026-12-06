import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { JobSearchService } from './services/job-search.js';

test('host source getters return closed immutable latest/exact records without invoking view ports', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-source-host-'));
  let ports = 0,
    aclCalls = 0,
    denyAt = Infinity;
  let mutateAt = Infinity;
  const mutation: { run?: () => Promise<void> } = {};
  const fail = async (): Promise<never> => {
    ports++;
    throw new Error('View port must not run');
  };
  const service = new JobSearchService(dir, {
    assertProject: async () => {
      aclCalls++;
      if (aclCalls >= denyAt) throw new Error('Project access revoked');
      if (aclCalls === mutateAt) {
        mutateAt = Infinity;
        await mutation.run?.();
      }
    },
    sources: { listSourceOptions: fail, getQualifiedJobOperation: fail, prepareSourcePackage: fail, lookupSourcePackageTask: fail },
    applications: { listOptions: fail, listOperations: fail, bind: fail, submit: fail, act: fail },
    model: { authorize: fail, run: fail },
  });
  t.after(() => {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const input = { address: 'https://synthetic.example', desiredOperations: ['search'] as const, existingConnectionId: null };
  const first = await service.applyJobSearchCommand('p', { kind: 'saveSource', expectedRevision: 0, input });
  assert.ok(first.ok && first.reference);
  const firstRef = first.reference;
  const second = await service.applyJobSearchCommand('p', {
    kind: 'saveSource',
    expectedRevision: first.revision,
    input: { ...input, id: first.reference.id, address: 'https://changed.example' },
  });
  assert.ok(second.ok && second.reference);
  const other = await service.applyJobSearchCommand('p', {
    kind: 'saveSource',
    expectedRevision: second.revision,
    input: { ...input, address: 'https://another.example' },
  });
  assert.ok(other.ok && other.reference);
  const records = await service.listCurrentJobSources('p');
  assert.equal(records.length, 2);
  assert.equal(records.find((item) => item.id === firstRef.id)?.version, 2);
  const old = await service.getJobSourceRecord('p', first.reference);
  assert.equal(old?.address, 'https://synthetic.example/');
  assert.deepEqual(Object.keys(old!).sort(), ['id', 'version', 'address', 'desiredOperations', 'existingConnectionId'].sort());
  assert.ok(Object.isFrozen(records) && Object.isFrozen(old) && Object.isFrozen(old!.desiredOperations));
  assert.equal(Reflect.set(old!, 'address', 'https://tampered.example'), false);
  assert.equal(await service.getJobSourceRecord('p', { id: 'legacy-prepared-source', version: 1 }), null);
  assert.deepEqual(await service.listCurrentJobSources('q'), []);
  assert.equal(ports, 0);
  denyAt = aclCalls + 2;
  await assert.rejects(service.listCurrentJobSources('p'), /revoked/);
  assert.equal(ports, 0);
  denyAt = aclCalls + 2;
  await assert.rejects(service.getJobSourceRecord('p', first.reference), /revoked/);
  assert.equal(ports, 0);
  denyAt = Infinity;
  mutateAt = aclCalls + 2;
  mutation.run = async () => {
    const result = await service.applyJobSearchCommand('p', {
      kind: 'saveSource',
      expectedRevision: other.revision,
      input: { ...input, id: firstRef.id, address: 'https://newer.example' },
    });
    assert.ok(result.ok);
  };
  await assert.rejects(service.listCurrentJobSources('p'), /Источники изменились/);
  assert.equal((await service.getJobSourceRecord('p', firstRef))?.address, 'https://synthetic.example/');
  assert.equal(ports, 0);
});
