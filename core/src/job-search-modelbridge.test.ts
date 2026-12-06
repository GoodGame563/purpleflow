import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filterJobVacancy, JobSearchModelBridge, type JobAnalysisRequest, type JobModelPort } from './services/job-search-modelbridge.js';
import { jobModelMeasurement } from './services/job-search-measurement.js';

const profile = {
  id: 'profile',
  version: 1,
  createdAt: '2026-12-06T00:00:00.000Z',
  name: 'Инженер',
  directions: ['Backend'],
  constraints: [],
  preferences: ['Удалённо'],
  notes: 'Возможно, неполная неделя',
};
const vacancy = {
  reference: { sourceId: 'fixture', accountId: 'owner', id: 'a', version: '1' },
  title: 'Backend',
  text: 'Работа над сервисом',
  company: 'Fixture',
  location: '',
  employment: 'full',
};
const request = (): JobAnalysisRequest => ({
  projectId: 'p',
  logicVersion: 'evaluation-1',
  task: { kind: 'vacancy-evaluation', profile, vacancy },
});
const generated = { summary: 'Подходит по направлению', score: 80, sections: [], proposedConstraints: [], unsupportedClaims: [] };

test('execution telemetry stays immutable across cache/restart and excludes arbitrary runner payloads', async (t) => {
  const execution = {
    startedAt: '2026-12-06T01:00:00.000Z',
    finishedAt: '2026-12-06T01:00:01.000Z',
    sessionId: 'session-fixture',
    model: 'fixture-model',
    reportedUsage: { input: 12, output: 4, cacheRead: 2, cacheWrite: null, costUsd: null },
    tools: [{ name: 'read-file', calls: 1 }],
  };
  let calls = 0;
  const open = fixture(t, {
    authorize: async () => {},
    run: async () => {
      calls++;
      return {
        output: generated,
        measurement: {
          modelCalls: null,
          inputTokens: 12,
          outputTokens: 4,
          costUsd: null,
          execution: { ...execution, rawPrompt: 'must not persist', tools: [{ ...execution.tools[0], arguments: 'private path' }] },
        },
      };
    },
  });
  let bridge = open();
  const first = await bridge.analyze(request());
  assert.deepEqual(first.measurement.execution, execution);
  bridge.close();
  bridge = open();
  const hit = await bridge.analyze(request());
  assert.equal(hit.runnerCalls, 0);
  assert.equal(hit.modelCalls, 0);
  assert.equal(first.modelCalls, null);
  assert.deepEqual(hit.measurement.execution, execution);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(hit).includes('must not persist'), false);
  assert.equal(JSON.stringify(hit).includes('private path'), false);
  const base = { modelCalls: null, inputTokens: null, outputTokens: null, costUsd: null };
  assert.deepEqual(jobModelMeasurement(base), base);
  assert.throws(() => jobModelMeasurement({ ...base, execution: { ...execution, finishedAt: '2026-12-05T00:00:00Z' } }), /предшествует/);
  assert.throws(() => jobModelMeasurement({ ...base, execution: { ...execution, tools: [{ name: 'x'.repeat(129), calls: 1 }] } }), /метка/);
});
function fixture(t: { after(fn: () => void): void }, port: JobModelPort) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-job-analysis-'));
  const bridges: JobSearchModelBridge[] = [];
  t.after(() => {
    for (const bridge of bridges) {
      try {
        bridge.close();
      } catch {
        /* Already closed for restart. */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const bridge = new JobSearchModelBridge(dir, port);
    bridges.push(bridge);
    return bridge;
  };
}
test('unchanged and parallel inputs call the runner once, restart reuses the saved result, cost remains unknown', async (t) => {
  let calls = 0;
  let access = 0;
  const open = fixture(t, {
    authorize: async () => {
      access++;
    },
    run: async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { output: generated, measurement: { modelCalls: 1, inputTokens: 10, outputTokens: 5, costUsd: null } };
    },
  });
  let bridge = open();
  const [first, second] = await Promise.all([bridge.analyze(request()), bridge.analyze(request())]);
  assert.equal(calls, 1);
  assert.equal(first.runnerCalls + second.runnerCalls, 1);
  assert.equal(first.key, second.key);
  assert.equal(second.measurement.costUsd, null);
  bridge.close();
  bridge = open();
  const repeated = await bridge.analyze(request());
  assert.equal(calls, 1);
  assert.equal(repeated.modelCalls, 0);
  assert.equal(repeated.cacheHit, true);
  assert.equal(access, 7);
});
test('only changed vacancy/profile/material/logic keys are recomputed while prior history remains reusable', async (t) => {
  let calls = 0;
  const bridge = fixture(t, {
    authorize: async () => {},
    run: async () => {
      calls++;
      return { output: generated, measurement: { modelCalls: 1, inputTokens: null, outputTokens: null, costUsd: null } };
    },
  })();
  const a = request();
  const b = request();
  if (b.task.kind === 'vacancy-evaluation') b.task = { ...b.task, vacancy: { ...vacancy, reference: { ...vacancy.reference, id: 'b' } } };
  await bridge.analyze(a);
  await bridge.analyze(b);
  assert.equal(calls, 2);
  const changedA = structuredClone(a);
  if (changedA.task.kind === 'vacancy-evaluation')
    changedA.task.vacancy = { ...vacancy, reference: { ...vacancy.reference, version: '2' }, text: 'Изменённая задача' };
  await bridge.analyze(changedA);
  await bridge.analyze(b);
  assert.equal(calls, 3);
  const changedProfile = structuredClone(changedA);
  if (changedProfile.task.kind === 'vacancy-evaluation')
    changedProfile.task.profile = { ...profile, version: 2, preferences: ['Гибкий график'] };
  await bridge.analyze(changedProfile);
  await bridge.analyze(b);
  assert.equal(calls, 4);
  await bridge.analyze({ ...changedProfile, logicVersion: 'evaluation-2' });
  assert.equal(calls, 5);
  assert.equal((await bridge.analyze(a)).cacheHit, true);
  assert.equal(calls, 5);
});
test('revoked access rejects even a cache hit and denied access never calls the runner', async (t) => {
  let allowed = true;
  let calls = 0;
  const bridge = fixture(t, {
    authorize: async () => {
      if (!allowed) throw new Error('Access revoked');
    },
    run: async () => {
      calls++;
      return { output: generated, measurement: { modelCalls: 1, inputTokens: null, outputTokens: null, costUsd: null } };
    },
  })();
  await bridge.analyze(request());
  allowed = false;
  await assert.rejects(bridge.analyze(request()), /Access revoked/);
  assert.equal(calls, 1);
});
test('model cannot confirm wording or cite unknown facts, errors are not cached', async (t) => {
  let invalid = true;
  let calls = 0;
  const bridge = fixture(t, {
    authorize: async () => {},
    run: async () => {
      calls++;
      return {
        output: {
          ...generated,
          sections: [
            { heading: 'Опыт', text: 'Новый текст', facts: invalid ? [{ id: 'invented', version: 1 }] : [], confirmedByOwner: false },
          ],
        },
        measurement: { modelCalls: 1, inputTokens: null, outputTokens: null, costUsd: null },
      };
    },
  })();
  await assert.rejects(bridge.analyze(request()), /неподключённый/);
  invalid = false;
  const result = await bridge.analyze(request());
  assert.equal(calls, 2);
  assert.equal(result.output.sections[0].confirmedByOwner, false);
});
test('formal filters use only structured constraints and unknown fields remain visible without model work', () => {
  const p = { ...profile, constraints: [{ field: 'title' as const, operator: 'contains' as const, value: 'backend' }] };
  assert.equal(filterJobVacancy(vacancy, p).state, 'pass');
  assert.equal(filterJobVacancy({ ...vacancy, title: 'Accountant' }, p).state, 'reject');
  assert.equal(filterJobVacancy({ ...vacancy, title: '' }, p).state, 'unknown');
  assert.equal(filterJobVacancy(vacancy, profile).state, 'pass');
});

test('unlisted profile/task/request data never reaches authorization, runner or changes the cache key', async (t) => {
  let calls = 0;
  const check = (request: JobAnalysisRequest) => assert.equal(JSON.stringify(request).includes('PRIVATE_SENTINEL'), false);
  const bridge = fixture(t, {
    authorize: async (request) => {
      check(request);
    },
    run: async (request) => {
      check(request);
      calls++;
      return { output: generated, measurement: { modelCalls: 1, inputTokens: null, outputTokens: null, costUsd: null } };
    },
  })();
  const plain = request();
  const first = await bridge.analyze(plain);
  const extra = structuredClone(plain) as JobAnalysisRequest & { credentials: string };
  extra.credentials = 'PRIVATE_SENTINEL';
  Object.assign(extra.task, { unrelatedMail: 'PRIVATE_SENTINEL' });
  if (extra.task.kind === 'vacancy-evaluation') Object.assign(extra.task.profile, { secret: 'PRIVATE_SENTINEL' });
  const second = await bridge.analyze(extra);
  assert.equal(second.key, first.key);
  assert.equal(second.cacheHit, true);
  assert.equal(calls, 1);
});

test('revocation while the runner is pending prevents publication and the denied generation is not cached', async (t) => {
  let allowed = true;
  let calls = 0;
  let finish: (() => void) | undefined;
  const bridge = fixture(t, {
    authorize: async () => {
      if (!allowed) throw new Error('Access revoked');
    },
    run: async () => {
      calls++;
      if (calls === 1)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return { output: generated, measurement: { modelCalls: 1, inputTokens: null, outputTokens: null, costUsd: null } };
    },
  })();
  const pending = bridge.analyze(request());
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  allowed = false;
  finish();
  await assert.rejects(pending, /Access revoked/);
  allowed = true;
  await bridge.analyze(request());
  assert.equal(calls, 2);
});
