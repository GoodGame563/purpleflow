import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobSourceContext, JobSourcePorts } from './model/job-search-sources.js';
import type { SitePageWriter } from './model/sites.js';
import { JobSearchSourcesService, JobSourceResponseError, validateJobSourcePage } from './services/job-search-sources.js';

const context: JobSourceContext = {
  claim: { scheduleId: 'schedule', revision: 1, runId: 'run', slot: 0, generation: 'generation' },
  stageId: 'read',
  executionId: 'execution',
  filters: {},
  job: {
    projectId: 'project',
    scope: { sourceId: 'source', accountId: 'account', streamId: 'stream' },
    ruleVersion: 'v1',
    rules: [{ id: 'open', kind: 'vacancy', category: 'open' }],
  },
};
const handle = { passId: 'pass', pageNo: 1, previous: null };
const page = {
  items: [{ id: 'vacancy', revision: 'v1', kind: 'vacancy', fields: { title: 'Engineer' } }],
  next: 'watermark-1',
  coverage: 'partial',
};

test('one canonical content validator rejects adapter-compatible unknown fields before completion while policy errors stay distinct', () => {
  assert.throws(
    () => validateJobSourcePage({ ...page, items: [{ ...page.items[0], fields: { workMode: 'onsite' } }] }, context, handle),
    JobSourceResponseError,
  );
  assert.throws(() => validateJobSourcePage({ ...page, next: null }, context, handle), JobSourceResponseError);
  const invalidPolicy = { ...context, job: { ...context.job, rules: [...context.job.rules, ...context.job.rules] } };
  assert.throws(
    () => validateJobSourcePage(page, invalidPolicy, handle),
    (error) => error instanceof TypeError && !(error instanceof JobSourceResponseError),
  );
  assert.equal(validateJobSourcePage(page, context, handle).items.length, 1);
});

test('reference authority and writer failures are never caught as provider response errors', () => {
  const authorityFailure = new TypeError('authority unavailable');
  const storageFailure = new Error('synthetic SQLite integrity failure');
  let writes = 0;
  let failReference = true;
  const writer: Pick<SitePageWriter, 'openJobPass' | 'commitJobPage'> = {
    openJobPass: () => ({ passId: handle.passId, cursor: null }),
    commitJobPage: () => {
      writes++;
      throw storageFailure;
    },
  };
  const ports: JobSourcePorts = {
    assertReadable() {},
    position: () => ({ pageNo: 1, previous: null }),
    readState: () => 'next',
    assertIssuedPage() {},
    assertCompletedPage() {},
    readPage: async () => {
      throw new Error('No read allowed in validation');
    },
    verifyReference: () => {
      if (failReference) throw authorityFailure;
      return true;
    },
  };
  const source = new JobSearchSourcesService(
    writer,
    {
      listVacancies: async () => [],
      getVacancy: async () => {
        throw new Error('No retained read');
      },
    },
    ports,
  );
  const confirmed = {
    ...page,
    items: [
      {
        ...page.items[0],
        fields: {
          confirmed: [
            {
              kind: 'source-reference',
              evidenceId: 'proof',
              target: { scope: { projectId: context.job.projectId, ...context.job.scope }, id: 'vacancy' },
            },
          ],
        },
      },
    ],
  };
  assert.throws(
    () => source.validateResponse(context, handle, confirmed),
    (error) => error === authorityFailure,
  );
  assert.equal(writes, 0);
  failReference = false;
  const prepared = source.preparePage(context);
  assert.throws(
    () => source.commitPage(prepared, page),
    (error) => error === storageFailure,
  );
  assert.equal(writes, 1);
});
