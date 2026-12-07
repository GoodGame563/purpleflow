import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { JobSearchService } from './services/job-search.js';
import { hashJobValue } from './services/job-search-documents.js';
import { JobSourceWorkspaceError } from './services/job-search-source-workspace.js';
import type { JobCommandInput, JobVersionRef } from './model/job-search.js';
import type { JobSourceOperation, JobSourceOperationIdentity } from './model/job-search-source-workspace.js';
import { JobSearchStore } from './services/job-search-store.js';
import type { JobApplicationPort, JobApplicationOption } from './model/job-search-applications.js';

const input = { address: 'https://synthetic.example', desiredOperations: ['search', 'apply'] as const, existingConnectionId: null };
function fixture(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-source-authority-'));
  let revision = 0,
    ports = 0,
    epoch = 1,
    generation = 1,
    acl = 0;
  let source: JobVersionRef;
  const identity = (operation: JobSourceOperation): JobSourceOperationIdentity => ({
    projectId: 'p',
    source,
    connectionId: 'c',
    revision: 'r1',
    epoch,
    packageDigest: 'a'.repeat(64),
    configHash: 'b'.repeat(64),
    policyEpoch: 1,
    trustEpoch: 1,
    destination: 'https://synthetic.example/',
    host: 'synthetic.example',
    account: {
      providerId: 'fixture',
      accountId: operation === 'apply' ? 'verified-owner' : 'public',
      verification: { kind: operation === 'apply' ? 'verified' : 'anonymous', basis: 'local-control', evidenceRefs: ['fixture-account'] },
    },
    operation,
    operationId: operation === 'apply' ? 'submit-application' : 'search',
    capability: operation === 'apply' ? 'site.apply' : 'site.read',
    access: operation === 'apply' ? 'write' : 'read',
    logicalSourceId: `fixture-${operation}`,
    streamId: 'default',
    normalizerVersion: 'v1',
  });
  const receipt = (operation: JobSourceOperation) => ({
    id: `proof-${operation}-${epoch}-${generation}`,
    identity: identity(operation),
    contour: 'control' as const,
    evidenceRefs: ['fixture-proof'],
    checkedAt: '2026-12-06T00:00:00.000Z',
  });
  const appOption = (): JobApplicationOption => ({
    id: hashJobValue({ optionId: 'raw-apply', receiptId: receipt('apply').id, identity: identity('apply') }),
    source,
    title: 'Fixture apply',
    connectionId: 'c',
    connectionRevision: 'r1',
    connectionEpoch: epoch,
    configHash: 'b'.repeat(64),
    packageDigest: 'a'.repeat(64),
    operation: 'submit-application',
    accountId: 'verified-owner',
    destination: 'https://synthetic.example/',
    policyEpoch: 1,
    trustEpoch: 1,
    mode: 'ask',
  });
  const apps: JobApplicationPort = {
    listOptions: async () => {
      ports++;
      return [appOption()];
    },
    listOperations: async () => {
      ports++;
      return [];
    },
    bind: async (_p, selected) => {
      ports++;
      return {
        option: appOption(),
        binding: {
          connectionId: 'c',
          revision: 'r1',
          operation: 'submit-application',
          input: { resume: selected.resume.representation, letter: selected.letter?.representation ?? null },
        },
        targetKey: 'project-opaque-target',
      };
    },
    submit: async () => {
      throw Error('No sends');
    },
    act: async () => {
      throw Error('No effects');
    },
  };
  const vacancy = {
    reference: { sourceId: 'fixture-search', accountId: 'public', id: 'vacancy', version: '1' },
    title: 'Role',
    text: 'Task',
    company: 'Fixture',
    location: '',
    employment: '',
  };
  const service = new JobSearchService(dir, {
    assertProject: () => {
      acl++;
    },
    getVacancy: async () => {
      ports++;
      return vacancy;
    },
    applications: apps,
    sources: {
      listSourceOptions: async () => {
        ports++;
        return {
          state: 'ready',
          options: (['search', 'apply'] as const).map((operation) => ({
            optionId: `raw-${operation}`,
            operation,
            identity: identity(operation),
            state: 'available' as const,
            reason: 'Local fixture',
            manualStep: null,
          })),
        };
      },
      getQualifiedJobOperation: async (_p, _s, _c, operation) => {
        ports++;
        return { state: 'qualified', receipt: receipt(operation) };
      },
    },
  });
  t.after(() => {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const command = async (body: JobCommandInput) => {
    const result = await service.applyJobSearchCommand('p', { ...body, expectedRevision: revision });
    assert.ok(result.ok, JSON.stringify(result));
    revision = result.revision;
    return result;
  };
  const save = async () => {
    const result = await command({ kind: 'saveSource', input });
    source = result.reference!;
    return source;
  };
  const select = async (operation: JobSourceOperation) => command({ kind: 'selectSourceConnection', source, optionId: `raw-${operation}` });
  const qualify = async (operation: JobSourceOperation) =>
    command({ kind: 'qualifySource', source, optionId: `raw-${operation}`, operation });
  return {
    service,
    command,
    save,
    select,
    qualify,
    receipt,
    identity,
    vacancy,
    appOption,
    source: () => source,
    counts: () => ({ ports, acl }),
    changeEpoch: () => {
      epoch++;
    },
    changeProof: () => {
      generation++;
    },
  };
}
const typedFailure = (code: 'stale' | 'unavailable') => (error: unknown) => error instanceof JobSourceWorkspaceError && error.code === code;

test('one synchronous source snapshot permits initial selection without self-attestation and reads exact current proof', async (t) => {
  const f = fixture(t),
    source = await f.save();
  await f.select('search');
  const before = f.counts();
  const actualRead = JobSearchStore.prototype.read;
  let reads = 0;
  JobSearchStore.prototype.read = function (this: JobSearchStore, projectId: string) {
    reads++;
    return actualRead.call(this, projectId);
  };
  let initial;
  try {
    initial = f.service.readJobSourceAuthority('p', { kind: 'selection', source, operation: 'search', optionId: 'raw-search' });
  } finally {
    JobSearchStore.prototype.read = actualRead;
  }
  assert.equal(reads, 1);
  assert.equal('then' in initial, false);
  assert.equal(initial.qualification, null);
  assert.equal(initial.prepared, null);
  assert.deepEqual(f.counts(), before);
  assert.ok(Object.isFrozen(initial) && Object.isFrozen(initial.selection.identity));
  assert.throws(
    () =>
      f.service.readJobSourceAuthority('p', {
        kind: 'qualified',
        source,
        operation: 'search',
        optionId: 'raw-search',
        receiptId: 'missing',
      }),
    typedFailure('unavailable'),
  );
  await f.qualify('search');
  const current = f.service.readJobSourceAuthority('p', {
    kind: 'qualified',
    source,
    operation: 'search',
    optionId: 'raw-search',
    receiptId: f.receipt('search').id,
  });
  assert.equal(current.qualification?.contour, 'control');
  assert.equal(current.qualification?.identity.access, 'read');
  assert.throws(
    () =>
      f.service.readJobSourceAuthority('p', {
        kind: 'qualified',
        source,
        operation: 'search',
        optionId: 'raw-search',
        receiptId: 'another-proof',
      }),
    typedFailure('stale'),
  );
  assert.throws(
    () => f.service.readJobSourceAuthority('q', { kind: 'selection', source, operation: 'search', optionId: 'raw-search' }),
    typedFailure('unavailable'),
  );
});

test('new versions and latest selections invalidate historical proof rather than falling back', async (t) => {
  const f = fixture(t),
    source = await f.save();
  await f.select('search');
  await f.qualify('search');
  f.changeEpoch();
  await f.select('search');
  assert.throws(
    () =>
      f.service.readJobSourceAuthority('p', {
        kind: 'qualified',
        source,
        operation: 'search',
        optionId: 'raw-search',
        receiptId: 'proof-search-1-1',
      }),
    typedFailure('unavailable'),
  );
  await f.qualify('search');
  await f.command({ kind: 'saveSource', input: { ...input, id: source.id, address: 'https://changed.example' } });
  assert.throws(
    () => f.service.readJobSourceAuthority('p', { kind: 'selection', source, operation: 'search', optionId: 'raw-search' }),
    typedFailure('stale'),
  );
});

test('prepared authority returns only immutable metadata and current write proof, with opaque and raw option IDs separate', async (t) => {
  const f = fixture(t),
    source = await f.save();
  await f.select('apply');
  await f.qualify('apply');
  await f.command({
    kind: 'saveProfile',
    input: { name: 'Owner', directions: [], constraints: [], preferences: [], notes: 'PRIVATE_PROFILE_NOTES' },
  });
  const resume = await f.command({
    kind: 'saveDocument',
    input: {
      kind: 'base-resume',
      source: 'owner',
      title: 'Resume',
      base: null,
      profile: null,
      vacancy: null,
      platform: '',
      sections: [{ heading: 'Experience', text: 'PRIVATE_CV_TEXT', facts: [], confirmedByOwner: true }],
    },
  });
  const letter = await f.command({
    kind: 'saveDocument',
    input: {
      kind: 'cover-letter',
      source: 'owner',
      title: 'Letter',
      base: null,
      profile: null,
      vacancy: null,
      platform: '',
      sections: [{ heading: 'Letter', text: 'PRIVATE_COVER_TEXT', facts: [], confirmedByOwner: true }],
    },
  });
  const prepared = await f.command({
    kind: 'prepareApplication',
    source,
    optionId: f.appOption().id,
    vacancy: f.vacancy.reference,
    resume: resume.reference!,
    letter: letter.reference!,
    resumeTemplate: null,
  });
  assert.ok(prepared.application);
  const artifact = prepared.application.prepared;
  const request = {
    kind: 'prepared-application' as const,
    intent: artifact.intent,
    fingerprint: artifact.fingerprint,
    bindingHash: artifact.bindingHash,
  };
  const before = f.counts(),
    result = f.service.readJobSourceAuthority('p', request);
  assert.deepEqual(f.counts(), before);
  assert.equal(result.selection.optionId, 'raw-apply');
  assert.equal(result.prepared?.optionId, artifact.option.id);
  assert.notEqual(result.selection.optionId, result.prepared?.optionId);
  assert.deepEqual(result.prepared?.vacancy, f.vacancy.reference);
  assert.equal(result.qualification?.identity.access, 'write');
  assert.ok(!JSON.stringify(result).includes('PRIVATE_'));
  assert.ok(!JSON.stringify(result).includes('"binding"'));
  assert.throws(() => f.service.readJobSourceAuthority('p', { ...request, fingerprint: 'd'.repeat(64) }), typedFailure('stale'));
  assert.throws(() => f.service.readJobSourceAuthority('p', { ...request, bindingHash: 'e'.repeat(64) }), typedFailure('stale'));
  f.changeProof();
  await f.qualify('apply');
  const newer = f.service.readJobSourceAuthority('p', request);
  assert.equal(newer.qualification?.id, f.receipt('apply').id);
  assert.notEqual(newer.prepared?.optionId, f.appOption().id); // 05 must reject its recomputed proof pin mismatch.
  f.changeEpoch();
  await f.select('apply');
  await f.qualify('apply');
  assert.throws(() => f.service.readJobSourceAuthority('p', request), typedFailure('stale'));
});
