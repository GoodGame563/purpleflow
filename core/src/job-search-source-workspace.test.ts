import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  JobSourceWorkspaceService,
  validateJobSourceInput,
  validateJobSourceRecord,
  validateJobSourceWorkspaceData,
} from './services/job-search-source-workspace.js';
import type {
  JobSourceOperation,
  JobSourceOperationIdentity,
  JobSourceOption,
  JobSourceOptionsResult,
  JobSourceQualificationResult,
  JobSourceRecord,
  JobSourceRef,
  JobSourceTaskLookup,
  JobSourceWorkspaceData,
  JobSourceWorkspaceDependencies,
} from './model/job-search-source-workspace.js';

const projectId = 'project-a';
const source: JobSourceRecord = {
  id: 'hh',
  version: 1,
  address: 'https://hh.ru/',
  desiredOperations: ['search'],
  existingConnectionId: null,
};
const ref: JobSourceRef = { id: source.id, version: 1 };
function identity(operation: JobSourceOperation = 'search'): JobSourceOperationIdentity {
  const write = operation === 'apply' || operation === 'update-resume';
  return {
    projectId,
    source: ref,
    connectionId: 'connection-1',
    revision: 'r1',
    epoch: 1,
    packageDigest: 'a'.repeat(64),
    configHash: 'b'.repeat(64),
    policyEpoch: 1,
    trustEpoch: 1,
    destination: 'https://api.hh.ru/',
    host: 'api.hh.ru',
    account: {
      providerId: 'headhunter',
      accountId: 'account-1',
      verification: { kind: 'verified', basis: 'provider-account', evidenceRefs: ['account-proof'] },
    },
    operation,
    operationId: operation === 'search' ? 'search' : 'submit-application',
    capability: write ? 'site.apply' : 'site.read',
    access: write ? 'write' : 'read',
    logicalSourceId: 'headhunter-public-search',
    streamId: 'hh-public-search-snippet-v1',
    normalizerVersion: '1',
  };
}
function option(operation: JobSourceOperation = 'search'): JobSourceOption {
  return { optionId: `option-${operation}`, operation, identity: identity(operation), state: 'available', reason: '', manualStep: null };
}
function proof(bound = identity()): JobSourceQualificationResult {
  return {
    state: 'qualified',
    receipt: {
      id: 'receipt-1',
      identity: bound,
      contour: 'control',
      evidenceRefs: ['operation-1', 'artifact-1'],
      checkedAt: '2026-12-06T00:00:00.000Z',
    },
  };
}
function fixture(record = source) {
  const state = {
    catalog: { state: 'ready', options: [option()] } as JobSourceOptionsResult,
    qualification: proof(),
    allowed: true,
    optionsCalls: 0,
    qualificationCalls: 0,
    prepareCalls: 0,
    lookupCalls: 0,
    loseReply: false,
    lookupFailure: false,
    lookup: { state: 'missing', reason: 'No task' } as JobSourceTaskLookup,
    proposal: {
      projectId,
      kind: 'proposeSource' as const,
      key: 'analysis-1',
      address: source.address,
      operations: source.desiredOperations,
    },
  };
  const deps: JobSourceWorkspaceDependencies = {
    assertProject(id) {
      assert.equal(id, projectId);
      if (!state.allowed) throw new Error('Project access revoked');
    },
    async listSourceOptions() {
      state.optionsCalls++;
      return structuredClone(state.catalog);
    },
    async getQualifiedJobOperation() {
      state.qualificationCalls++;
      return structuredClone(state.qualification);
    },
    async getSourceProposal() {
      return structuredClone(state.proposal);
    },
    async lookupSourcePackageTask() {
      state.lookupCalls++;
      if (state.lookupFailure) throw new Error('private host failure');
      return structuredClone(state.lookup);
    },
    async prepareSourcePackage(_project, request) {
      state.prepareCalls++;
      assert.equal(request.address, record.address);
      assert.deepEqual(request.operations, record.desiredOperations);
      state.lookup = { state: 'linked', task: { kind: 'chat', id: 'ordinary-purpleflow-chat', state: 'running', resultSha: null } };
      if (state.loseReply) throw new Error('lost response');
      return structuredClone(state.lookup);
    },
  };
  return { state, deps, service: new JobSourceWorkspaceService(deps), data: { sources: [record], links: [] } as JobSourceWorkspaceData };
}

test('source input normalizes HTTPS and canonical operations without any host or network calls', () => {
  const input = validateJobSourceInput({
    address: 'HTTPS://HH.RU:443',
    desiredOperations: ['apply', 'search'],
    existingConnectionId: null,
  });
  assert.equal(input.address, 'https://hh.ru/');
  assert.deepEqual(input.desiredOperations, ['search', 'apply']);
  for (const address of [
    'http://hh.ru',
    'https://a:b@hh.ru',
    'https://hh.ru?q=1',
    'https://hh.ru#',
    'https://hh.ru?',
    'javascript:alert(1)',
  ])
    assert.throws(() => validateJobSourceInput({ ...input, address }));
  for (const desiredOperations of [[], ['messages'], ['search', 'search']])
    assert.throws(() => validateJobSourceInput({ ...input, desiredOperations }));
  assert.throws(() => validateJobSourceInput({ ...input, receipt: proof() }));
  assert.ok(Object.isFrozen(input));
});

test('workspace keeps unbounded immutable history but rejects duplicate refs, dangling and cross-operation links', () => {
  const records = Array.from({ length: 1200 }, (_, index) => ({ ...source, version: index + 1 }));
  assert.equal(validateJobSourceWorkspaceData({ sources: records, links: [] }).sources.length, 1200);
  assert.throws(() => validateJobSourceWorkspaceData({ sources: [source, { ...source, address: 'https://other.invalid/' }], links: [] }));
  assert.throws(() =>
    validateJobSourceWorkspaceData({
      sources: [source],
      links: [{ kind: 'proposal', source: { id: 'absent', version: 1 }, proposalKey: 'key' }],
    }),
  );
  assert.throws(() => validateJobSourceRecord({ ...source, address: 'https://HH.RU' }));
  assert.throws(() =>
    validateJobSourceWorkspaceData({
      sources: [source],
      links: [{ kind: 'selection', source: ref, operation: 'apply', optionId: 'x', identity: identity('apply') }],
    }),
  );
});

test('URL and model text are not adapters; declared/preflight-ready package remains prepared and login needs owner', async () => {
  const f = fixture();
  f.state.catalog = { state: 'ready', options: [] };
  let view = await f.service.projectView(projectId, f.data);
  assert.equal(view.sources[0].operations[0].state, 'missingadapter');
  const proposal = await f.service.linkSourceProposal(projectId, f.data, ref, 'analysis-1');
  view = await f.service.projectView(projectId, { ...f.data, links: [proposal] });
  assert.equal(view.sources[0].operations[0].state, 'missingadapter');
  f.state.catalog = { state: 'ready', options: [{ ...option(), state: 'prepared', reason: 'Preflight only' }] };
  const selection = await f.service.selectOption(projectId, f.data, ref, 'option-search');
  view = await f.service.projectView(projectId, { ...f.data, links: [selection] });
  assert.equal(view.sources[0].operations[0].state, 'prepared');
  assert.equal(f.state.qualificationCalls, 0);
  f.state.catalog = {
    state: 'ready',
    options: [
      {
        ...option(),
        state: 'needs_owner',
        reason: 'Login required',
        manualStep: { kind: 'captcha', message: 'Continue in protected connection UI' },
      },
    ],
  };
  view = await f.service.projectView(projectId, { ...f.data, links: [selection] });
  assert.equal(view.sources[0].operations[0].state, 'needs_owner');
  assert.equal(view.sources[0].operations[0].manualStep?.kind, 'captcha');
  assert.equal(f.state.prepareCalls, 0);
});

test('only a current exact trusted receipt qualifies and returned snapshots cannot be mutated', async () => {
  const f = fixture();
  const selection = await f.service.selectOption(projectId, f.data, ref, 'option-search');
  const data = { ...f.data, links: [selection] };
  const qualified = await f.service.qualifyOption(projectId, data, ref, 'option-search', 'search');
  assert.ok(Object.isFrozen(qualified.receipt.identity.account.verification.evidenceRefs));
  let view = await f.service.projectView(projectId, { ...data, links: [selection, qualified] });
  assert.equal(view.sources[0].operations[0].state, 'qualified');
  assert.equal(view.sources[0].operations[0].receipt?.contour, 'control');
  f.state.qualification = { state: 'unavailable', reason: 'No actual receipt', manualStep: null };
  view = await f.service.projectView(projectId, { ...data, links: [selection, qualified] });
  assert.equal(view.sources[0].operations[0].state, 'unavailable', 'historical receipt is not a current qualification');
  assert.equal(view.sources[0].operations[0].receipt, null);
});

test('project/account/operation/epoch/digest/config/normalizer identity mismatches never qualify', async () => {
  const f = fixture();
  const selection = await f.service.selectOption(projectId, f.data, ref, 'option-search');
  const data = { ...f.data, links: [selection] };
  const bound = identity();
  const variants = [
    { ...bound, projectId: 'other' },
    { ...bound, source: { id: source.id, version: 2 } },
    { ...bound, account: { ...bound.account, accountId: 'other-account' } },
    { ...bound, epoch: 2 },
    { ...bound, packageDigest: 'c'.repeat(64) },
    { ...bound, configHash: 'd'.repeat(64) },
    { ...bound, policyEpoch: 2 },
    { ...bound, trustEpoch: 2 },
    { ...bound, normalizerVersion: '2' },
    { ...bound, logicalSourceId: 'other-source' },
    { ...bound, streamId: 'other-stream' },
    { ...bound, operationId: 'get' },
  ];
  for (const changed of variants) {
    f.state.qualification = proof(changed);
    await assert.rejects(f.service.qualifyOption(projectId, data, ref, 'option-search', 'search'));
  }
  f.state.catalog = { state: 'ready', options: [{ ...option(), identity: { ...bound, epoch: 2 } }] };
  const view = await f.service.projectView(projectId, data);
  assert.equal(view.sources[0].operations[0].state, 'unavailable');
  assert.equal(view.sources[0].operations[0].selectedOptionId, null, 'stale single-option selection must permit explicit reselect');
  assert.equal(view.sources[0].operations[0].options[0].optionId, 'option-search');
});

test('read receipt cannot grant apply; verified account and exact write qualification are required', async () => {
  const record = { ...source, desiredOperations: ['search', 'apply'] as const };
  const f = fixture(record);
  f.state.catalog = { state: 'ready', options: [option(), option('apply')] };
  const selected = await f.service.selectOption(projectId, f.data, ref, 'option-apply');
  const data = { ...f.data, links: [selected] };
  await assert.rejects(f.service.qualifyOption(projectId, data, ref, 'option-apply', 'apply'));
  f.state.qualification = proof(identity('apply'));
  assert.equal((await f.service.qualifyOption(projectId, data, ref, 'option-apply', 'apply')).operation, 'apply');
  const anonymous = {
    ...identity('apply'),
    account: {
      providerId: 'headhunter',
      accountId: 'anonymous-public',
      verification: { kind: 'anonymous' as const, basis: 'public', evidenceRefs: [] },
    },
  };
  f.state.catalog = { state: 'ready', options: [{ ...option('apply'), identity: anonymous }] };
  const anonSelection = await f.service.selectOption(projectId, f.data, ref, 'option-apply');
  f.state.qualification = proof(anonymous);
  await assert.rejects(
    f.service.qualifyOption(projectId, { ...f.data, links: [anonSelection] }, ref, 'option-apply', 'apply'),
    /подтверждённый аккаунт/,
  );
});

test('HH projections are distinct options and one invalid operation cannot suppress another valid operation', async () => {
  const record = { ...source, desiredOperations: ['search', 'apply'] as const };
  const f = fixture(record);
  const detail = {
    ...option(),
    optionId: 'hh-detail',
    identity: { ...identity(), operationId: 'get', logicalSourceId: 'headhunter-public-detail', streamId: 'hh-public-full-detail-v1' },
  };
  f.state.catalog = {
    state: 'ready',
    options: [option(), detail, { ...option('apply'), identity: { ...identity('apply'), projectId: 'foreign' } }],
  };
  const selected = await f.service.selectOption(projectId, f.data, ref, 'hh-detail');
  f.state.qualification = proof(detail.identity);
  const view = await f.service.projectView(projectId, { ...f.data, links: [selected] });
  assert.equal(view.sources[0].operations[0].options.length, 2);
  assert.equal(view.sources[0].operations[0].receipt?.identity.streamId, 'hh-public-full-detail-v1');
  assert.equal(view.sources[0].operations[1].state, 'unavailable');
  assert.equal(view.sources[0].operations[1].options.length, 0);
});

test('source input versions and duplicate option IDs fail closed without losing historical links', async () => {
  const f = fixture();
  const selected = await f.service.selectOption(projectId, f.data, ref, 'option-search');
  const updated = { ...source, version: 2, address: 'https://other.invalid/' };
  const data = { sources: [source, updated], links: [selected] };
  await assert.rejects(f.service.selectOption(projectId, data, ref, 'option-search'), /Обновите/);
  assert.equal(data.links[0].source.version, 1);
  f.state.catalog = { state: 'ready', options: [option(), option()] };
  await assert.rejects(f.service.selectOption(projectId, f.data, ref, 'option-search'), /Обновите/);
});

test('proposal links require the saved task kind and exact project/address/canonical operations', async () => {
  const f = fixture();
  assert.equal((await f.service.linkSourceProposal(projectId, f.data, ref, 'analysis-1')).proposalKey, 'analysis-1');
  for (const changed of [
    { ...f.state.proposal, projectId: 'other' },
    { ...f.state.proposal, address: 'https://other.invalid/' },
    { ...f.state.proposal, operations: ['apply'] as const },
  ]) {
    f.state.proposal = changed;
    await assert.rejects(f.service.linkSourceProposal(projectId, f.data, ref, 'analysis-1'));
  }
  assert.equal(f.state.prepareCalls, 0);
});

test('task intent is reserved before await, lost reply reuses ordinary task and recovery never creates', async () => {
  const f = fixture();
  const reserved = f.service.reservePackage(f.data, ref, 'request-key', 'Prepare a job adapter');
  await assert.rejects(f.service.preparePackage(projectId, f.data, reserved), /Сохраните/);
  const data = { ...f.data, links: [reserved] };
  f.state.loseReply = true;
  const unknown = await f.service.preparePackage(projectId, data, reserved);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.requestKey, 'request-key');
  assert.equal(unknown.reason, reserved.reason);
  const saved = { ...data, links: [reserved, unknown] };
  assert.equal(f.service.reservePackage(saved, ref, 'different-key', reserved.reason).requestKey, 'request-key');
  const result = await f.service.recoverPackage(projectId, saved, ref, 'request-key');
  assert.equal(result.task?.id, 'ordinary-purpleflow-chat');
  assert.equal(f.state.prepareCalls, 1);
  f.state.lookup = { state: 'missing', reason: 'Lookup cannot confirm outcome' };
  const absent = await f.service.recoverPackage(projectId, { ...saved, links: [...saved.links, result] }, ref, 'request-key');
  assert.equal(absent.state, 'unknown');
  assert.equal(f.state.prepareCalls, 1);
  const view = await f.service.projectView(projectId, { ...saved, links: [...saved.links, absent] });
  assert.equal(view.sources[0].taskPreparation?.requestKey, 'request-key');
  assert.equal(view.sources[0].taskPreparation?.state, 'unknown');
  assert.equal(view.sources[0].taskRef?.state, 'unknown');
});

test('historical task recovery survives concurrent source input and ACL revocation does not return sensitive task refs', async () => {
  const f = fixture();
  const reserved = f.service.reservePackage(f.data, ref, 'request-key', 'Prepare');
  const data = { ...f.data, links: [reserved] };
  await assert.rejects(
    f.service.preparePackage(projectId, { ...data, sources: [source, { ...source, version: 2 }] }, reserved),
    /Обновите/,
  );
  assert.equal(f.state.prepareCalls, 0, 'a stale unissued source reservation cannot start new preparation');
  await f.service.preparePackage(projectId, data, reserved);
  const concurrent = { sources: [source, { ...source, version: 2 }], links: [reserved] };
  assert.equal((await f.service.recoverPackage(projectId, concurrent, ref, 'request-key')).source.version, 1);
  const deny = new JobSourceWorkspaceService({
    ...f.deps,
    async lookupSourcePackageTask() {
      f.state.allowed = false;
      return f.state.lookup;
    },
  });
  await assert.rejects(deny.recoverPackage(projectId, data, ref, 'request-key'), /revoked/);
  assert.equal(data.links[0].requestKey, 'request-key');
});

test('view tolerates transient host catalog/receipt/task failures without inventing ready capabilities', async () => {
  const f = fixture();
  const selected = await f.service.selectOption(projectId, f.data, ref, 'option-search');
  const reserved = f.service.reservePackage(f.data, ref, 'request-key', 'Prepare');
  const service = new JobSourceWorkspaceService({
    ...f.deps,
    async listSourceOptions() {
      throw new Error('private catalog fault');
    },
    async lookupSourcePackageTask() {
      throw new Error('private task fault');
    },
  });
  const view = await service.projectView(projectId, { ...f.data, links: [selected, reserved] });
  assert.equal(view.sources[0].operations[0].state, 'unavailable');
  assert.equal(view.sources[0].taskPreparation?.state, 'unknown');
  assert.ok(!JSON.stringify(view).includes('private catalog fault'));
  assert.equal(f.state.prepareCalls, 0);
  const denied = new JobSourceWorkspaceService({
    ...f.deps,
    async listSourceOptions() {
      f.state.allowed = false;
      return f.state.catalog;
    },
  });
  await assert.rejects(denied.projectView(projectId, f.data), /revoked/);
});

test('qualification rechecks identity after await and unavailable metadata or nested extensions never become prepared', async () => {
  const f = fixture();
  const selected = await f.service.selectOption(projectId, f.data, ref, 'option-search');
  const data = { ...f.data, links: [selected] };
  const changing = new JobSourceWorkspaceService({
    ...f.deps,
    async getQualifiedJobOperation() {
      f.state.catalog = { state: 'ready', options: [{ ...option(), identity: { ...identity(), policyEpoch: 2 } }] };
      return proof();
    },
  });
  await assert.rejects(changing.qualifyOption(projectId, data, ref, 'option-search', 'search'), /устарели/);
  f.state.catalog = {
    state: 'ready',
    options: [
      { ...option(), state: 'unavailable', reason: 'Connection disabled', manualStep: { kind: 'configure', message: 'Open connections' } },
    ],
  };
  assert.equal((await f.service.projectView(projectId, f.data)).sources[0].operations[0].state, 'unavailable');
  f.state.catalog = {
    state: 'ready',
    options: [{ ...option(), identity: { ...identity(), secretRefs: {} } } as unknown as JobSourceOption],
  };
  assert.equal((await f.service.projectView(projectId, f.data)).sources[0].operations[0].state, 'unavailable');
  f.state.catalog = { state: 'pending', reason: 'Waiting for host catalog', manualStep: null };
  assert.equal((await f.service.projectView(projectId, f.data)).sources[0].operations[0].state, 'desired');
});

test('stored proof snapshots and task keys cannot be rewritten for another immutable identity', () => {
  const bound = identity();
  const good = proof(bound);
  assert.equal(good.state, 'qualified');
  if (good.state !== 'qualified') throw new Error('test fixture');
  const qualification = {
    kind: 'qualification' as const,
    source: ref,
    operation: 'search' as const,
    optionId: 'option-search',
    receipt: good.receipt,
  };
  assert.throws(
    () =>
      validateJobSourceWorkspaceData({
        sources: [source],
        links: [qualification, { ...qualification, receipt: { ...good.receipt, identity: { ...bound, epoch: 2 } } }],
      }),
    /неизменяемое/,
  );
  const task = { kind: 'task' as const, source: ref, requestKey: 'same-key', state: 'requested' as const, task: null, reason: 'Prepare' };
  assert.throws(
    () =>
      validateJobSourceWorkspaceData({
        sources: [source, { ...source, version: 2 }],
        links: [task, { ...task, source: { id: source.id, version: 2 } }],
      }),
    /другой версии/,
  );
});

test('trusted recovery lookup receives an immutable validated source ref across caller mutation', async () => {
  const f = fixture();
  const reserved = f.service.reservePackage(f.data, ref, 'request-key', 'Prepare');
  const data = { ...f.data, links: [reserved] };
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const supplied = { ...ref };
  let seen: unknown;
  const service = new JobSourceWorkspaceService({
    ...f.deps,
    async assertProject() {
      await waiting;
    },
    async lookupSourcePackageTask(_project, exact) {
      seen = exact;
      return { state: 'unknown', reason: 'Existing task needs reconciliation' };
    },
  });
  const recovering = service.recoverPackage(projectId, data, supplied, 'request-key');
  supplied.id = 'foreign-source';
  supplied.version = 2;
  release();
  assert.equal((await recovering).source.id, ref.id);
  assert.deepEqual(seen, ref);
  assert.ok(Object.isFrozen(seen));
});

test('historical requested reservation cannot reissue after a later unknown or linked task', async () => {
  const f = fixture();
  const reserved = f.service.reservePackage(f.data, ref, 'stable-request', 'Prepare');
  const data = { ...f.data, links: [reserved] };
  f.state.loseReply = true;
  const unknown = await f.service.preparePackage(projectId, data, reserved);
  assert.equal(unknown.state, 'unknown');
  assert.equal(f.state.prepareCalls, 1);
  f.state.lookup = { state: 'missing', reason: 'No visible task does not prove no launch' };
  const retained = { ...data, links: [reserved, unknown] };
  assert.equal((await f.service.preparePackage(projectId, retained, reserved)).state, 'unknown');
  const restarted = new JobSourceWorkspaceService(f.deps);
  assert.equal((await restarted.preparePackage(projectId, retained, reserved)).state, 'unknown');
  assert.equal(f.state.prepareCalls, 1);
  f.state.lookup = { state: 'linked', task: { kind: 'chat', id: 'existing', state: 'running', resultSha: null } };
  const linked = await f.service.recoverPackage(projectId, retained, ref, reserved.requestKey);
  f.state.lookup = { state: 'missing', reason: 'Temporary discovery failure' };
  const recovered = await restarted.preparePackage(projectId, { ...retained, links: [...retained.links, linked] }, reserved);
  assert.equal(recovered.state, 'unknown');
  assert.equal(recovered.task?.id, 'existing');
  assert.equal(f.state.prepareCalls, 1);
});

test('simultaneous prepare calls for one active owner coalesce one host start', async () => {
  const f = fixture();
  const reserved = f.service.reservePackage(f.data, ref, 'concurrent-request', 'Prepare');
  const data = { ...f.data, links: [reserved] };
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const service = new JobSourceWorkspaceService({
    ...f.deps,
    async prepareSourcePackage(project, request) {
      const result = await f.deps.prepareSourcePackage(project, request);
      started();
      await waiting;
      return result;
    },
  });
  const first = service.preparePackage(projectId, data, reserved);
  const second = service.preparePackage(projectId, data, reserved);
  await entered;
  assert.equal(f.state.prepareCalls, 1);
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].task?.id, 'ordinary-purpleflow-chat');
  assert.equal(f.state.prepareCalls, 1);
});

test('restart with only requested history relies on the mandatory idempotent host task identity', async () => {
  const f = fixture();
  const reserved = f.service.reservePackage(f.data, ref, 'restart-request', 'Prepare');
  const data = { ...f.data, links: [reserved] };
  let hostCalls = 0;
  let actualStarts = 0;
  let existingTask: JobSourceTaskLookup | null = null;
  const deps: JobSourceWorkspaceDependencies = {
    ...f.deps,
    async lookupSourcePackageTask() {
      return { state: 'missing', reason: 'Discovery cannot confirm' };
    },
    async prepareSourcePackage(_project, request) {
      hostCalls++;
      assert.equal(request.requestKey, reserved.requestKey);
      if (!existingTask) {
        actualStarts++;
        existingTask = { state: 'linked', task: { kind: 'chat', id: 'same-durable-task', state: 'running', resultSha: null } };
        throw new Error('Host reply lost before caller persisted unknown');
      }
      return existingTask;
    },
  };
  assert.equal((await new JobSourceWorkspaceService(deps).preparePackage(projectId, data, reserved)).state, 'unknown');
  const result = await new JobSourceWorkspaceService(deps).preparePackage(projectId, data, reserved);
  assert.equal(result.task?.id, 'same-durable-task');
  assert.equal(hostCalls, 2, 'restart may invoke the idempotent host with the same retained key');
  assert.equal(actualStarts, 1, 'host contract must retain task identity beyond the leaf instance');
});

test('known receipt IDs cannot change contour, evidence or time before qualification is displayed', async () => {
  const f = fixture();
  const selected = await f.service.selectOption(projectId, f.data, ref, 'option-search');
  const original = await f.service.qualifyOption(projectId, { ...f.data, links: [selected] }, ref, 'option-search', 'search');
  const data = { ...f.data, links: [selected, original] };
  for (const changed of [
    { ...original.receipt, contour: 'live' as const, evidenceRefs: ['distinct-live-witness'] },
    { ...original.receipt, evidenceRefs: ['different-proof'] },
    { ...original.receipt, checkedAt: '2026-12-06T01:00:00.000Z' },
  ]) {
    f.state.qualification = { state: 'qualified', receipt: changed };
    await assert.rejects(f.service.qualifyOption(projectId, data, ref, 'option-search', 'search'), /неизменяемое/);
    const row = (await f.service.projectView(projectId, data)).sources[0].operations[0];
    assert.equal(row.state, 'unavailable');
    assert.equal(row.receipt, null);
    assert.deepEqual(row.evidenceRefs, []);
  }
  f.state.qualification = {
    state: 'qualified',
    receipt: { ...original.receipt, id: 'new-live-receipt', contour: 'live', evidenceRefs: ['new-witness'] },
  };
  const row = (await f.service.projectView(projectId, data)).sources[0].operations[0];
  assert.equal(row.state, 'qualified');
  assert.equal(row.receipt?.contour, 'live', 'a genuinely new qualification must use its own ID');
});

test('validated qualification reason and manual step survive projection, while malformed or transport errors do not', async () => {
  const f = fixture();
  const selected = await f.service.selectOption(projectId, f.data, ref, 'option-search');
  const data = { ...f.data, links: [selected] };
  const action = { kind: 'login' as const, message: 'Откройте защищённую настройку подключения' };
  f.state.qualification = { state: 'unavailable', reason: 'Требуется вход владельца', manualStep: action };
  let row = (await f.service.projectView(projectId, data)).sources[0].operations[0];
  assert.equal(row.state, 'needs_owner');
  assert.equal(row.reason, 'Требуется вход владельца');
  assert.deepEqual(row.manualStep, action);
  assert.equal(row.receipt, null);
  assert.ok(Object.isFrozen(row.manualStep));
  f.state.qualification = { state: 'unavailable', reason: 'Площадка временно недоступна', manualStep: null };
  row = (await f.service.projectView(projectId, data)).sources[0].operations[0];
  assert.equal(row.state, 'unavailable');
  assert.equal(row.reason, 'Площадка временно недоступна');
  f.state.qualification = {
    state: 'unavailable',
    reason: 'unvalidated-private-reason',
    manualStep: { ...action, secretRefs: {} },
  } as unknown as JobSourceQualificationResult;
  row = (await f.service.projectView(projectId, data)).sources[0].operations[0];
  assert.equal(row.state, 'unavailable');
  assert.equal(row.manualStep, null);
  assert.ok(!JSON.stringify(row).includes('unvalidated-private-reason'));
  const failing = new JobSourceWorkspaceService({
    ...f.deps,
    async getQualifiedJobOperation() {
      throw new Error('private-transport-diagnostic');
    },
  });
  row = (await failing.projectView(projectId, data)).sources[0].operations[0];
  assert.equal(row.state, 'unavailable');
  assert.equal(row.manualStep, null);
  assert.ok(!JSON.stringify(row).includes('private-transport-diagnostic'));
});
