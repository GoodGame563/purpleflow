import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { JobCommandInput } from './model/job-search.js';
import type { JobApplicationOption, JobApplicationPort } from './model/job-search-applications.js';
import type { JobPreparedApplicationRequest } from './model/job-search-prepared-application.js';
import { JobSearchService } from './services/job-search.js';
import { JobSearchStore } from './services/job-search-store.js';

function fixture(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-prepared-host-'));
  const db = new DatabaseSync(path.join(dir, 'job-search.sqlite'));
  let ports = 0,
    acl = 0,
    forbiddenPorts = false,
    revision = 0;
  const option: JobApplicationOption = {
    id: 'opaque-option',
    source: { id: 'source', version: 1 },
    title: 'SYNTHETIC_OPTION_TITLE',
    connectionId: 'connection',
    connectionRevision: 'r1',
    connectionEpoch: 1,
    packageDigest: 'a'.repeat(64),
    configHash: 'b'.repeat(64),
    operation: 'apply',
    accountId: 'control-account',
    destination: 'https://control.jobs.harness.invalid/',
    policyEpoch: 1,
    trustEpoch: 1,
    mode: 'ask',
  };
  const vacancy = {
    reference: { sourceId: 'fixture', accountId: 'control-account', id: 'vacancy', version: 'v1' },
    title: 'SYNTHETIC_VACANCY_TITLE',
    text: 'SYNTHETIC_VACANCY_TEXT',
    company: 'Fixture',
    location: '',
    employment: '',
  };
  const called = () => {
    ports++;
    if (forbiddenPorts) throw Error('Forbidden host callback');
  };
  const port: JobApplicationPort = {
    listOptions: async () => {
      called();
      return [option];
    },
    listOperations: async () => {
      called();
      return [];
    },
    bind: async (_project, selected) => {
      called();
      return {
        option,
        targetKey: 'opaque-project-target',
        binding: {
          connectionId: option.connectionId,
          revision: option.connectionRevision,
          operation: option.operation,
          input: {
            vacancy: { ...selected.vacancy.reference },
            resume: selected.resume.representation,
            letter: selected.letter?.representation ?? null,
            note: 'SYNTHETIC_BINDING_INPUT',
          },
        },
      };
    },
    submit: async () => {
      throw Error('No dispatch');
    },
    act: async () => {
      throw Error('No action');
    },
  };
  const service = new JobSearchService(dir, {
    assertProject: () => {
      acl++;
      if (forbiddenPorts) throw Error('Forbidden ACL callback');
    },
    getVacancy: async () => {
      called();
      return vacancy;
    },
    applications: port,
  });
  t.after(() => {
    service.close();
    db.close();
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const command = async (input: JobCommandInput) => {
    const result = await service.applyJobSearchCommand('p', { ...input, expectedRevision: revision });
    assert.ok(result.ok, JSON.stringify(result));
    revision = result.revision;
    return result;
  };
  const prepare = async (text = 'SYNTHETIC_RESUME_TEXT') => {
    const resume = await command({
      kind: 'saveDocument',
      input: {
        kind: 'base-resume',
        title: 'SYNTHETIC_RESUME_TITLE',
        source: 'owner',
        base: null,
        profile: null,
        vacancy: null,
        platform: '',
        sections: [{ heading: 'Experience', text, facts: [], confirmedByOwner: true }],
      },
    });
    const letter = await command({
      kind: 'saveDocument',
      input: {
        kind: 'cover-letter',
        title: 'SYNTHETIC_LETTER_TITLE',
        source: 'owner',
        base: null,
        profile: null,
        vacancy: vacancy.reference,
        platform: '',
        sections: [{ heading: 'Letter', text: 'SYNTHETIC_LETTER_TEXT', facts: [], confirmedByOwner: true }],
      },
    });
    const result = await command({
      kind: 'prepareApplication',
      source: option.source,
      optionId: option.id,
      vacancy: vacancy.reference,
      resume: resume.reference!,
      letter: letter.reference!,
      resumeTemplate: null,
    });
    assert.ok(result.application);
    return result.application.prepared;
  };
  const row = () => db.prepare('SELECT revision,payload FROM workspaces WHERE project=?').get('p') as { revision: number; payload: string };
  return {
    service,
    db,
    prepare,
    row,
    revision: () => revision,
    option,
    vacancy,
    counts: () => ({ ports, acl }),
    forbid: () => {
      forbiddenPorts = true;
    },
  };
}

test('host prepared getter uses one Store snapshot and returns only closed frozen pins without callbacks', async (t) => {
  const f = fixture(t);
  const prepared = await f.prepare();
  const before = f.row(),
    calls = f.counts();
  f.forbid();
  const original = JobSearchStore.prototype.read;
  let reads = 0;
  JobSearchStore.prototype.read = function (projectId) {
    reads++;
    return original.call(this, projectId);
  };
  let result: ReturnType<JobSearchService['readPreparedJobApplication']>;
  try {
    result = f.service.readPreparedJobApplication('p', { intent: prepared.intent, bindingHash: prepared.bindingHash });
  } finally {
    JobSearchStore.prototype.read = original;
  }
  assert.ok(result);
  assert.equal(reads, 1);
  assert.deepEqual(f.counts(), calls);
  assert.deepEqual(f.row(), before);
  assert.equal(result.workspaceRevision, f.revision());
  assert.equal(result.intent, prepared.intent);
  assert.equal(result.fingerprint, prepared.fingerprint);
  assert.equal(result.bindingHash, prepared.bindingHash);
  assert.deepEqual(
    Object.keys(result).sort(),
    ['workspaceRevision', 'intent', 'fingerprint', 'bindingHash', 'option', 'vacancy', 'binding', 'targetKey'].sort(),
  );
  assert.deepEqual(Object.keys(result.binding).sort(), ['connectionId', 'revision', 'operation'].sort());
  assert.deepEqual(result.vacancy, f.vacancy.reference);
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_|representation|sections|documentHash|createdAt|input|resume|letter|title/);
  assert.ok(
    Object.isFrozen(result) &&
      Object.isFrozen(result.option) &&
      Object.isFrozen(result.option.source) &&
      Object.isFrozen(result.binding) &&
      Object.isFrozen(result.vacancy),
  );
  assert.equal(Reflect.set(result.option.source, 'version', 99), false);
  assert.equal(Reflect.set(result.binding, 'operation', 'other'), false);
  assert.deepEqual(f.row(), before);
});

test('exact intent and bindingHash must match the same retained artifact in the requested project', async (t) => {
  const f = fixture(t);
  const first = await f.prepare(),
    second = await f.prepare('SYNTHETIC_OTHER_RESUME_TEXT');
  assert.notEqual(first.intent, second.intent);
  assert.notEqual(first.bindingHash, second.bindingHash);
  const before = f.row(),
    calls = f.counts();
  f.forbid();
  const get = (request: JobPreparedApplicationRequest, project = 'p') => f.service.readPreparedJobApplication(project, request);
  for (const request of [
    { intent: first.intent, bindingHash: second.bindingHash },
    { intent: second.intent, bindingHash: first.bindingHash },
    { intent: 'missing', bindingHash: first.bindingHash },
    { intent: first.intent, bindingHash: 'f'.repeat(64) },
    { intent: first.intent, bindingHash: 'invalid' },
    { intent: first.intent } as JobPreparedApplicationRequest,
    { intent: first.intent, bindingHash: first.bindingHash, context: 'not-accepted' } as JobPreparedApplicationRequest,
  ])
    assert.equal(get(request), null);
  assert.equal(get({ intent: first.intent, bindingHash: first.bindingHash }, 'foreign'), null);
  assert.equal(get({ intent: first.intent, bindingHash: first.bindingHash.toUpperCase() })?.intent, first.intent);
  assert.equal(get({ intent: second.intent, bindingHash: second.bindingHash })?.fingerprint, second.fingerprint);
  assert.deepEqual(f.counts(), calls);
  assert.deepEqual(f.row(), before);
});

test('corrupt binding, fingerprint or duplicate identity cannot yield a partial private match', async (t) => {
  const f = fixture(t);
  const prepared = await f.prepare();
  const before = f.row();
  f.forbid();
  const mutations: ((data: ReturnType<typeof JSON.parse>) => void)[] = [
    (data) => {
      data.preparedApplications[0].binding.input.changed = 'SYNTHETIC_FORGED_INPUT';
    },
    (data) => {
      data.preparedApplications[0].fingerprint = 'e'.repeat(64);
    },
    (data) => {
      data.preparedApplications.push(structuredClone(data.preparedApplications[0]));
    },
  ];
  for (const mutate of mutations) {
    const data = JSON.parse(before.payload);
    mutate(data);
    f.db.prepare('UPDATE workspaces SET payload=? WHERE project=?').run(JSON.stringify(data), 'p');
    assert.equal(f.service.readPreparedJobApplication('p', { intent: prepared.intent, bindingHash: prepared.bindingHash }), null);
  }
  f.db.prepare('UPDATE workspaces SET payload=? WHERE project=?').run(before.payload, 'p');
  assert.equal(
    f.service.readPreparedJobApplication('p', { intent: prepared.intent, bindingHash: prepared.bindingHash })?.fingerprint,
    prepared.fingerprint,
  );
  assert.deepEqual(f.row(), before);
});

test('invalid stored revisions cannot publish pins and restoring the original revision preserves the snapshot', async (t) => {
  const f = fixture(t);
  const prepared = await f.prepare();
  const request = { intent: prepared.intent, bindingHash: prepared.bindingHash };
  const before = f.row(),
    calls = f.counts();
  f.forbid();
  const initial = f.service.readPreparedJobApplication('p', request);
  assert.ok(initial);
  for (const revision of [-1, 1.5, 'not-a-revision']) {
    f.db.prepare('UPDATE workspaces SET revision=? WHERE project=?').run(revision, 'p');
    const corrupt = f.row();
    assert.equal(f.service.readPreparedJobApplication('p', request), null);
    assert.deepEqual(f.row(), corrupt);
  }
  for (const revision of [0, Number.MAX_SAFE_INTEGER]) {
    f.db.prepare('UPDATE workspaces SET revision=? WHERE project=?').run(revision, 'p');
    assert.equal(f.service.readPreparedJobApplication('p', request)?.workspaceRevision, revision);
  }
  f.db.prepare('UPDATE workspaces SET revision=? WHERE project=?').run(before.revision, 'p');
  assert.deepEqual(f.service.readPreparedJobApplication('p', request), initial);
  assert.deepEqual(f.row(), before);
  assert.deepEqual(f.counts(), calls);
});
