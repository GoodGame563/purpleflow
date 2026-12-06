import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JobSearchService, type JobSearchDependencies } from './services/job-search.js';
import type { JobCommandInput, JobVersionRef } from './model/job-search.js';
import type { JobAnalysisTask } from './model/job-search-analysis.js';

const profile = { name: 'Инженер', directions: ['Backend'], constraints: [], preferences: ['Удалённо'], notes: 'PRIVATE_NOTES_OPTIONAL' };
const vacancy = {
  reference: { sourceId: 'fixture', accountId: 'owner', id: 'vacancy', version: '1' },
  title: 'Backend',
  text: 'Работа над сервисом',
  company: 'Fixture',
  location: '',
  employment: '',
};
const answer = { summary: 'Предложение', score: 80, sections: [], proposedConstraints: [], unsupportedClaims: [] };
const unknownMeasurement = { modelCalls: null, inputTokens: null, outputTokens: null, costUsd: null };
function fixture(t: { after(fn: () => void): void }, dependencies: Partial<JobSearchDependencies> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-analysis-command-'));
  const services: JobSearchService[] = [];
  t.after(() => {
    for (const service of services) {
      try {
        service.close();
      } catch {
        /* Closed for restart. */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = () => {
    const service = new JobSearchService(dir, {
      assertProject: (id) => {
        if (id !== 'p') throw new Error('Access denied');
      },
      getVacancy: async () => structuredClone(vacancy),
      listVacancies: async () => [structuredClone(vacancy)],
      ...dependencies,
    });
    services.push(service);
    return service;
  };
  return { dir, open };
}
async function apply(service: JobSearchService, command: JobCommandInput) {
  return service.applyJobSearchCommand('p', { ...command, expectedRevision: (await service.getJobSearchWorkspace('p')).revision });
}
async function saved(service: JobSearchService, command: JobCommandInput): Promise<JobVersionRef> {
  const result = await apply(service, command);
  assert.ok(result.ok, JSON.stringify(result));
  if (!result.ok || !result.reference) throw new Error('Reference missing');
  return result.reference;
}

test('reference-only analysis resolves saved inputs, opt-in notes, deduplicates results and preserves cache after restart', async (t) => {
  let calls = 0;
  const tasks: JobAnalysisTask[] = [];
  const { open } = fixture(t, {
    model: {
      authorize: async () => {},
      run: async (request) => {
        calls++;
        tasks.push(request.task);
        return { output: answer, measurement: unknownMeasurement };
      },
    },
  });
  let service = open();
  const ref = await saved(service, { kind: 'saveProfile', input: profile });
  const command = { kind: 'evaluateVacancy' as const, profile: ref, vacancy: vacancy.reference, includeNotes: false };
  const first = await apply(service, command);
  assert.ok(first.ok && first.analysis);
  if (!first.ok || !first.analysis) return;
  assert.equal(first.analysis.modelCalls, null);
  assert.equal(first.analysis.measurement.costUsd, null);
  assert.equal(tasks[0].kind === 'vacancy-evaluation' && tasks[0].profile.notes, '');
  const second = await apply(service, command);
  assert.ok(second.ok && second.analysis?.cacheHit);
  assert.equal(calls, 1);
  assert.equal((await service.getJobSearchWorkspace('p')).analyses.length, 1);
  service.close();
  service = open();
  await apply(service, command);
  assert.equal(calls, 1);
  await apply(service, { ...command, includeNotes: true });
  assert.equal(calls, 2);
  assert.equal(tasks[1].kind === 'vacancy-evaluation' && tasks[1].profile.notes, profile.notes);
});

test('model resume suggestions cite selected confirmed facts and remain unconfirmed until owner reviews exact wording', async (t) => {
  const { open } = fixture(t, {
    model: {
      authorize: async () => {},
      run: async (request) => ({
        output: {
          ...answer,
          sections: [
            {
              heading: 'Опыт',
              text: 'Предлагаемая формулировка',
              facts: request.task.kind === 'resume-adaptation' ? request.task.facts.map(({ id, version }) => ({ id, version })) : [],
            },
          ],
          unsupportedClaims: ['Новое достижение требует подтверждения'],
        },
        measurement: unknownMeasurement,
      }),
    },
  });
  const service = open();
  const profileRef = await saved(service, { kind: 'saveProfile', input: profile });
  const fact = await saved(service, {
    kind: 'saveFact',
    input: { kind: 'project', title: 'Проект', text: 'Подтверждённый опыт', source: '', confirmed: true },
  });
  const resume = await saved(service, {
    kind: 'saveDocument',
    input: {
      title: 'Основа',
      kind: 'base-resume',
      source: 'owner',
      base: null,
      profile: profileRef,
      vacancy: null,
      platform: '',
      sections: [{ heading: 'Опыт', text: 'Подтверждённый опыт', facts: [fact], confirmedByOwner: true }],
    },
  });
  const result = await apply(service, {
    kind: 'adaptResume',
    profile: profileRef,
    vacancy: vacancy.reference,
    resume,
    facts: [fact],
    includeNotes: false,
  });
  assert.ok(result.ok && result.analysis);
  if (!result.ok || !result.analysis) return;
  assert.equal(result.analysis.output.sections[0].confirmedByOwner, false);
  const draft = {
    title: 'Вариант',
    kind: 'resume-variant' as const,
    source: 'model' as const,
    analysisKey: result.analysis.key,
    base: resume,
    profile: profileRef,
    vacancy: vacancy.reference,
    platform: '',
    sections: result.analysis.output.sections,
  };
  const savedDraft = await saved(service, { kind: 'saveDocument', input: draft });
  const exportResult = await apply(service, { kind: 'exportDocument', reference: savedDraft, format: 'markdown', template: null });
  assert.equal(exportResult.ok, false);
  await saved(service, {
    kind: 'saveDocument',
    input: { ...draft, id: savedDraft.id, sections: draft.sections.map((s) => ({ ...s, confirmedByOwner: true })) },
  });
  const view = await service.getJobSearchWorkspace('p');
  assert.equal(view.previews.at(-1)?.ready, true);
  assert.equal(view.facts.length, 1);
});

test('profile interpretation only proposes rules; missing model and source text are explicit and leave data unchanged', async (t) => {
  let calls = 0;
  const { open } = fixture(t, {
    model: {
      authorize: async () => {},
      run: async () => {
        calls++;
        return {
          output: { ...answer, proposedConstraints: [{ field: 'title', operator: 'contains', value: 'Backend' }] },
          measurement: unknownMeasurement,
        };
      },
    },
    getVacancy: async () => ({ ...vacancy, text: '' }),
  });
  const service = open();
  const ref = await saved(service, { kind: 'saveProfile', input: profile });
  await apply(service, { kind: 'interpretProfile', profile: ref });
  assert.deepEqual((await service.getJobSearchWorkspace('p')).profiles[0].constraints, []);
  const rejected = await apply(service, { kind: 'evaluateVacancy', profile: ref, vacancy: vacancy.reference, includeNotes: false });
  assert.ok(!rejected.ok && rejected.code === 'unavailable');
  assert.equal(calls, 1);
  const noModel = fixture(t).open();
  const otherRef = await saved(noModel, { kind: 'saveProfile', input: profile });
  const unavailable = await apply(noModel, { kind: 'interpretProfile', profile: otherRef });
  assert.ok(!unavailable.ok && unavailable.code === 'unavailable');
  assert.equal((await noModel.getJobSearchWorkspace('p')).analyses.length, 0);
});

test('concurrent owner edit invalidates analysis attachment without rerunning the cached immutable task on retry', async (t) => {
  let finish: (() => void) | undefined;
  let calls = 0;
  const { open } = fixture(t, {
    model: {
      authorize: async () => {},
      run: async () => {
        calls++;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { output: answer, measurement: unknownMeasurement };
      },
    },
  });
  const service = open();
  const ref = await saved(service, { kind: 'saveProfile', input: profile });
  const command = { kind: 'interpretProfile' as const, profile: ref };
  const pending = apply(service, command);
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  await saved(service, { kind: 'saveProfile', input: { ...profile, id: ref.id, name: 'Новое название' } });
  finish();
  const conflicted = await pending;
  assert.ok(!conflicted.ok && conflicted.code === 'conflict');
  const repeated = await apply(service, command);
  assert.ok(repeated.ok && repeated.analysis?.cacheHit);
  assert.equal(calls, 1);
  assert.equal((await service.getJobSearchWorkspace('p')).analyses.length, 1);
});

test('schema 2 profile copy migrates without changing saved materials or original backup', async (t) => {
  const { dir, open } = fixture(t);
  let service = open();
  const ref = await saved(service, { kind: 'saveProfile', input: profile });
  service.close();
  const file = path.join(dir, 'job-search.sqlite');
  const db = new DatabaseSync(file);
  const data = JSON.parse((db.prepare('SELECT payload FROM workspaces').get() as { payload: string }).payload);
  delete data.analyses;
  db.prepare('UPDATE workspaces SET payload=?').run(JSON.stringify(data));
  db.exec('PRAGMA user_version=2');
  db.close();
  service = open();
  const view = await service.getJobSearchWorkspace('p');
  assert.equal(view.profiles[0].id, ref.id);
  assert.deepEqual(view.analyses, []);
  const backup = fs.readdirSync(dir).find((file) => file.includes('.v2-') && file.endsWith('.backup'));
  assert.ok(backup);
  const original = new DatabaseSync(path.join(dir, backup!));
  assert.equal((original.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2);
  original.close();
});
