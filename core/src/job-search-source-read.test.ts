import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Json, ValueSchema } from './model/adapters.js';
import type { JobCommandInput, JobVersionRef } from './model/job-search.js';
import type { JobSourceOperationIdentity } from './model/job-search-source-workspace.js';
import type { JobSourceReadAuthorityFactory, JobSourceReadPort, JobSourceReadResult } from './model/job-search-source-read.js';
import { JobSearchService } from './services/job-search.js';
import { JobSearchStore } from './services/job-search-store.js';

const schema: ValueSchema = {
  type: 'object',
  properties: { filters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } },
  required: ['filters'],
  additionalProperties: false,
};
const draft: JobSourceReadResult = {
  state: 'draft',
  projectPath: 'D:/SyntheticProject',
  workflow: {
    version: 2,
    name: 'Проверочное чтение',
    stages: [
      {
        id: 'read',
        title: 'Получить карточку',
        role: 'checks',
        timeoutMs: 1000,
        kind: 'program',
        command: 'local-control',
        args: [],
        isolation: 'trusted-host',
      },
    ],
    edges: [],
  },
};
function fixture(t: { after(fn: () => void): void }, missingPort = false, missingAuthority = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-source-read-'));
  let allowed = true,
    revision = 0,
    membership = 1;
  let source: JobVersionRef;
  const requests: { input?: Json }[] = [];
  const hooks: {
    run?: (input?: Json) => Promise<void>;
    result?: JobSourceReadResult;
    fail?: boolean;
    authorize?: () => void;
    capture?: JobSourceReadAuthorityFactory;
  } = {};
  const identity = (): JobSourceOperationIdentity => ({
    projectId: 'p',
    source,
    connectionId: 'c',
    revision: 'r1',
    epoch: 1,
    packageDigest: 'a'.repeat(64),
    configHash: 'b'.repeat(64),
    policyEpoch: 1,
    trustEpoch: 1,
    destination: 'https://synthetic.example/',
    host: 'synthetic.example',
    account: {
      providerId: 'fixture',
      accountId: 'public',
      verification: { kind: 'anonymous', basis: 'local-control', evidenceRefs: ['fixture'] },
    },
    operation: 'search',
    operationId: 'search',
    capability: 'site.read',
    access: 'read',
    logicalSourceId: 'source',
    streamId: 'default',
    normalizerVersion: '1',
  });
  const port: JobSourceReadPort = {
    prepareSourceRead: async (projectId, request) => {
      assert.equal(projectId, 'p');
      assert.deepEqual(Object.keys(request).sort(), request.input === undefined ? ['optionId', 'source'] : ['input', 'optionId', 'source']);
      requests.push(request);
      await hooks.run?.(request.input);
      if (hooks.fail) throw new Error('PRIVATE_TOKEN/path/provider diagnostic');
      return hooks.result ?? (request.input === undefined ? { state: 'input', schema } : draft);
    },
  };
  const service = new JobSearchService(dir, {
    assertProject: () => {
      if (!allowed) throw new Error('PRIVATE access');
      hooks.authorize?.();
    },
    ...(missingAuthority
      ? {}
      : {
          sourceReadAuthority: (projectId: string) => {
            assert.equal(projectId, 'p');
            if (hooks.capture) return hooks.capture(projectId);
            const version = membership;
            return {
              assertCurrent: () => {
                if (!allowed || version !== membership) throw new Error('PRIVATE source authority changed');
              },
            };
          },
        }),
    ...(missingPort ? {} : { sourceRead: port }),
    sources: {
      listSourceOptions: async () => ({
        state: 'ready',
        options: [
          {
            optionId: 'read-option',
            operation: 'search',
            identity: identity(),
            state: 'available',
            reason: 'Локальная проверка',
            manualStep: null,
          },
        ],
      }),
    },
  });
  t.after(() => {
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const command = async (input: JobCommandInput) => {
    const result = await service.applyJobSearchCommand('p', { ...input, expectedRevision: revision });
    if (result.ok) revision = result.revision;
    return result;
  };
  const setup = async (select = true) => {
    const saved = await command({
      kind: 'saveSource',
      input: { address: 'https://synthetic.example', desiredOperations: ['search'], existingConnectionId: null },
    });
    assert.ok(saved.ok && saved.reference);
    source = saved.reference;
    if (select) assert.ok((await command({ kind: 'selectSourceConnection', source, optionId: 'read-option' })).ok);
  };
  const read = (input?: Json) =>
    command({ kind: 'prepareSourceRead', source, optionId: 'read-option', ...(input === undefined ? {} : { input }) });
  const snapshot = () => {
    const store = new JobSearchStore(dir);
    try {
      return store.read('p');
    } finally {
      store.close();
    }
  };
  const concurrentWrite = () => {
    const store = new JobSearchStore(dir);
    try {
      store.update('p', store.read('p').revision, (data) => {
        data.history.push({ id: 'concurrent-write', at: '2026-12-06T00:00:00.000Z', kind: 'synthetic-concurrent', reference: null });
      });
    } finally {
      store.close();
    }
  };
  return {
    service,
    command,
    setup,
    read,
    requests,
    hooks,
    snapshot,
    concurrentWrite,
    source: () => source,
    revision: () => revision,
    revoke: () => {
      allowed = false;
    },
    changeMembership: () => {
      membership++;
    },
  };
}

for (const stage of ['schema', 'draft'] as const) {
  test(`a concurrent CAS in the nested-helper return microtask cannot publish an old ${stage}`, async (t) => {
    const f = fixture(t);
    await f.setup();
    f.hooks.run = async (input) => {
      if ((stage === 'draft') !== (input !== undefined)) return;
      f.hooks.authorize = () => {
        f.hooks.authorize = undefined;
        queueMicrotask(() => queueMicrotask(f.concurrentWrite));
      };
    };
    const result = await f.read(stage === 'draft' ? { filters: { query: 'x' } } : undefined);
    assert.ok(!result.ok);
    assert.equal(result.code, 'conflict');
    assert.equal('sourceRead' in result, false);
  });
}

test('first read without receipt returns public schema/draft without storing, granting or executing', async (t) => {
  const f = fixture(t);
  await f.setup();
  const before = f.snapshot();
  const form = await f.read();
  assert.ok(form.ok);
  assert.deepEqual(form.sourceRead, { state: 'input', schema });
  const result = await f.read({ filters: { query: 'Разработчик' } });
  assert.ok(result.ok);
  assert.deepEqual(result.sourceRead, draft);
  assert.deepEqual(
    f.requests.map((request) => request.input),
    [undefined, undefined, { filters: { query: 'Разработчик' } }],
  );
  assert.deepEqual(f.snapshot(), before);
  assert.equal(
    before.data.sourceWorkspace.links.some((link) => link.kind === 'qualification'),
    false,
  );
});

test('absent port or absent selected read option is unavailable without preparation', async (t) => {
  const missing = fixture(t, true);
  await missing.setup();
  const result = await missing.read();
  assert.ok(!result.ok);
  assert.equal(result.code, 'unavailable');
  const unselected = fixture(t);
  await unselected.setup(false);
  const denied = await unselected.read();
  assert.ok(!denied.ok);
  assert.equal(denied.code, 'unavailable');
  assert.equal(unselected.requests.length, 0);
});

test('absent or asynchronous authority cannot authorize a port call', async (t) => {
  const missing = fixture(t, false, true);
  await missing.setup();
  const result = await missing.read();
  assert.ok(!result.ok);
  assert.equal(result.code, 'unavailable');
  assert.equal(missing.requests.length, 0);
  const asynchronous = fixture(t);
  await asynchronous.setup();
  asynchronous.hooks.capture = (() => Promise.resolve({ assertCurrent: () => {} })) as unknown as JobSourceReadAuthorityFactory;
  assert.equal((await asynchronous.read()).ok, false);
  assert.equal(asynchronous.requests.length, 0);
  asynchronous.hooks.capture = () => ({
    assertCurrent: async () => {
      throw new Error('PRIVATE asynchronous denial');
    },
  });
  const denied = await asynchronous.read();
  assert.ok(!denied.ok);
  assert.equal(denied.code, 'forbidden');
  assert.equal(asynchronous.requests.length, 0);
});

test('a predicate return cannot substitute for a synchronous throwing source-read authority', async (t) => {
  const f = fixture(t);
  await f.setup();
  const before = f.snapshot();
  for (const value of [false, true, null, 0, 'allowed', {}]) {
    f.hooks.capture = () => ({ assertCurrent: () => value });
    const result = await f.read();
    assert.ok(!result.ok && result.code === 'forbidden');
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.snapshot(), before);
  }
});

for (const phase of ['schema', 'draft'] as const) {
  test(`access revoked in the inner check return gap prevents ${phase} dispatch`, async (t) => {
    const f = fixture(t);
    await f.setup();
    let checks = 0;
    f.hooks.authorize = () => {
      if (++checks === (phase === 'schema' ? 2 : 3)) queueMicrotask(() => queueMicrotask(f.revoke));
    };
    const result = await f.read(phase === 'draft' ? { filters: { query: 'x' } } : undefined);
    assert.ok(!result.ok);
    assert.equal(result.code, 'forbidden');
    assert.equal(f.requests.length, phase === 'schema' ? 0 : 1);
    assert.ok(f.requests.every((request) => request.input === undefined));
  });
  for (const change of ['access', 'membership'] as const) {
    test(`${change} changed without SQLite write before ${phase} publication returns forbidden`, async (t) => {
      const f = fixture(t);
      await f.setup();
      const before = f.snapshot();
      f.hooks.run = async (input) => {
        if ((phase === 'draft') !== (input !== undefined)) return;
        f.hooks.authorize = () => {
          f.hooks.authorize = undefined;
          queueMicrotask(() => queueMicrotask(change === 'access' ? f.revoke : f.changeMembership));
        };
      };
      const result = await f.read(phase === 'draft' ? { filters: { query: 'x' } } : undefined);
      assert.ok(!result.ok);
      assert.equal(result.code, 'forbidden');
      assert.equal(result.revision, 0);
      assert.equal('sourceRead' in result, false);
      assert.doesNotMatch(result.message, /PRIVATE/);
      assert.deepEqual(f.snapshot(), before);
    });
  }
}

test('public draft rejects graph, stage and nested authority extensions', async (t) => {
  const f = fixture(t);
  await f.setup();
  const graph = draft.workflow;
  const marker = 'SYNTHETIC_HOST_NOTE';
  const variants = [
    { ...graph, hostOnlyNote: marker },
    { ...graph, stages: [{ ...graph.stages[0], localContext: { note: marker } }] },
    { ...graph, stages: [{ ...graph.stages[0], args: Object.assign([], { localContext: marker }) }] },
    { ...graph, stages: Object.assign([...graph.stages], { localContext: marker }) },
    {
      ...graph,
      stages: [
        { ...graph.stages[0], pageImport: { version: 1, sourceId: 's', accountId: 'public', streamId: 'default', authority: marker } },
      ],
    },
    { ...graph, stages: [{ ...graph.stages[0], instructionChoice: { enabled: [], disabled: [], extra: '', authority: marker } }] },
    {
      ...graph,
      stages: [
        {
          id: 'read',
          title: 'Проверка',
          role: 'checks',
          timeoutMs: 1000,
          kind: 'external',
          profile: { model: 'fixture', effort: 'low', instructions: '', skills: [], tools: [], localContext: marker },
        },
      ],
    },
    {
      ...graph,
      stages: [graph.stages[0], { ...graph.stages[0], id: 'next' }],
      edges: [{ from: 'read', to: 'next', on: 'pass', authority: marker }],
    },
  ];
  for (const workflow of variants) {
    f.hooks.run = async (input) => {
      f.hooks.result = input === undefined ? undefined : ({ ...draft, workflow } as JobSourceReadResult);
    };
    const result = await f.read({ filters: { query: 'x' } });
    assert.ok(!result.ok);
    assert.equal(result.code, 'unavailable');
    assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_HOST_NOTE|localContext|hostOnlyNote/);
  }
});

test('declared nested graph fields survive closed draft validation', async (t) => {
  const f = fixture(t);
  await f.setup();
  const workflow = {
    ...draft.workflow,
    stages: [
      {
        ...draft.workflow.stages[0],
        pageImport: { version: 1, sourceId: 's', accountId: 'public', streamId: 'default' },
        instructionChoice: { enabled: [], disabled: [], extra: '' },
      },
      {
        id: 'next',
        title: 'Проверка',
        role: 'checks',
        timeoutMs: 1000,
        kind: 'external',
        profile: { model: 'fixture', effort: 'low', instructions: '', skills: [], tools: [] },
      },
    ],
    edges: [{ from: 'read', to: 'next', on: 'pass' }],
  };
  f.hooks.run = async (input) => {
    f.hooks.result = input === undefined ? undefined : ({ ...draft, workflow } as JobSourceReadResult);
  };
  const result = await f.read({ filters: { query: 'x' } });
  assert.ok(result.ok);
  assert.deepEqual(result.sourceRead, { ...draft, workflow });
});

test('registered read draft retains declared binding/job pins while rejecting nested extensions and public host fields', async (t) => {
  const f = fixture(t);
  await f.setup();
  const workflow = structuredClone(draft.workflow);
  const stage = workflow.stages[0];
  assert.ok(stage.kind === 'program');
  stage.command = '@harness/adapter-operation';
  stage.adapterCall = {
    connectionId: 'c',
    revision: 'r1',
    operation: 'search',
    digest: 'a'.repeat(64),
    configHash: 'b'.repeat(64),
    accountId: 'public',
    destination: 'https://synthetic.example/',
    epoch: 1,
    input: { filters: { query: 'Owner filter' }, firstPageOfPass: true },
  };
  stage.pageImport = {
    version: 1,
    sourceId: 's',
    accountId: 'public',
    streamId: 'vacancies',
    job: {
      ruleVersion: 'v1',
      rules: [{ id: 'source', kind: 'vacancy', category: 'open', status: 'new' }],
      qualification: {
        version: 1,
        projectId: 'p',
        source: f.source(),
        optionId: 'read-option',
        descriptorHash: 'c'.repeat(64),
        proofContractId: 'job-read-control-v1',
        contour: 'control',
      },
    },
  };
  const setGraph = (value: typeof workflow) => {
    f.hooks.run = async (input) => {
      f.hooks.result = input === undefined ? undefined : { ...draft, workflow: value };
    };
  };
  setGraph(workflow);
  const result = await f.read({ filters: { query: 'Owner filter' } });
  assert.ok(result.ok && result.sourceRead?.state === 'draft');
  assert.deepEqual(result.sourceRead.workflow, workflow);
  const before = f.snapshot();
  const callInput = (value: typeof stage) => value.adapterCall!.input as { filters: Record<string, Json>; firstPageOfPass?: Json };
  for (const mutate of [
    (value: typeof stage) => Object.assign(value.adapterCall!, { authority: true }),
    (value: typeof stage) => Object.assign(value.pageImport!.job!, { authority: true }),
    (value: typeof stage) => Object.assign(value.pageImport!.job!.rules[0], { authority: true }),
    (value: typeof stage) => Object.assign(value.pageImport!.job!.qualification!, { authority: true }),
    (value: typeof stage) => Object.assign(value.pageImport!.job!.qualification!.source, { authority: true }),
    (value: typeof stage) => {
      callInput(value).filters.cursor = 'nested-private-cursor';
    },
    (value: typeof stage) => {
      callInput(value).filters.localNote = 'undeclared';
    },
    (value: typeof stage) => {
      callInput(value).filters.query = 'Changed confirmed query';
    },
    (value: typeof stage) => {
      callInput(value).filters.query = 7;
    },
    (value: typeof stage) => {
      callInput(value).firstPageOfPass = 'true';
    },
    (value: typeof stage) => {
      callInput(value).firstPageOfPass = false;
    },
  ]) {
    const changed = structuredClone(workflow);
    const row = changed.stages[0];
    assert.ok(row.kind === 'program');
    mutate(row);
    setGraph(changed);
    assert.equal((await f.read({ filters: { query: 'Owner filter' } })).ok, false);
    assert.deepEqual(f.snapshot(), before);
  }
  const requests = f.requests.length;
  assert.equal((await f.read({ filters: { query: 'x' }, firstPageOfPass: true })).ok, false);
  assert.equal(f.requests.length, requests);
});

test('only declared public input reaches draft builder; private fields/raw command context fail closed', async (t) => {
  const f = fixture(t);
  await f.setup();
  const invalidInputs: Json[] = [
    { filters: { query: 'x', cursor: 'private' } },
    { filters: { query: 'x' }, firstPageOfPass: true },
    { filters: { query: 'x' }, proof: {} },
    { filters: { query: 'x' }, claim: {} },
    { filters: { query: 'x', extra: 'undeclared' } },
  ];
  for (const input of invalidInputs) {
    const result = await f.read(input);
    assert.ok(!result.ok);
    assert.equal(result.code, 'invalid');
  }
  const raw = await f.command({
    kind: 'prepareSourceRead',
    source: f.source(),
    optionId: 'read-option',
    permissions: 'automatic',
  } as JobCommandInput);
  assert.ok(!raw.ok);
  assert.equal(raw.code, 'invalid');
  assert.ok(f.requests.every((request) => request.input === undefined));
});

test('provider failures and invalid public schemas/drafts expose safe unavailable only', async (t) => {
  const f = fixture(t);
  await f.setup();
  f.hooks.fail = true;
  let result = await f.read();
  assert.ok(!result.ok);
  assert.equal(result.code, 'unavailable');
  assert.doesNotMatch(result.message, /PRIVATE|provider/);
  f.hooks.fail = false;
  f.hooks.result = {
    state: 'input',
    schema: { type: 'object', properties: { cursor: { type: 'string' } }, required: [], additionalProperties: false },
  };
  result = await f.read();
  assert.ok(!result.ok);
  assert.equal(result.code, 'unavailable');
  f.hooks.result = draft;
  result = await f.read();
  assert.ok(!result.ok);
  assert.equal(result.code, 'unavailable');
  f.hooks.run = async (input) => {
    f.hooks.result = input === undefined ? undefined : { ...draft, workflow: { version: 2, name: 'Invalid', stages: [], edges: [] } };
  };
  result = await f.read({ filters: { query: 'x' } });
  assert.ok(!result.ok);
  assert.equal(result.code, 'unavailable');
});

for (const stage of ['schema', 'draft'] as const) {
  test(`concurrent source revision change during ${stage} preparation cannot publish stale result`, async (t) => {
    const f = fixture(t);
    await f.setup();
    f.hooks.run = async (input) => {
      if ((stage === 'draft') !== (input !== undefined)) return;
      f.hooks.run = undefined;
      const saved = await f.command({
        kind: 'saveSource',
        input: { id: f.source().id, address: 'https://changed.example', desiredOperations: ['search'], existingConnectionId: null },
      });
      assert.ok(saved.ok);
    };
    const result = await f.read(stage === 'draft' ? { filters: { query: 'x' } } : undefined);
    assert.ok(!result.ok);
    assert.equal(result.code, 'conflict');
    assert.equal('sourceRead' in result, false);
    assert.equal(f.snapshot().data.sourceWorkspace.sources.length, 2);
  });
  test(`access revoked during ${stage} preparation returns no schema/draft or owner data`, async (t) => {
    const f = fixture(t);
    await f.setup();
    f.hooks.run = async (input) => {
      if ((stage === 'draft') === (input !== undefined)) f.revoke();
    };
    const result = await f.read(stage === 'draft' ? { filters: { query: 'x' } } : undefined);
    assert.ok(!result.ok);
    assert.equal(result.code, 'forbidden');
    assert.equal('sourceRead' in result, false);
    assert.doesNotMatch(result.message, /PRIVATE/);
  });
}
