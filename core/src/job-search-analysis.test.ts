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

test('new source proposals distinguish recruiter messages from mail without granting source rights', async (t) => {
  const tasks: JobAnalysisTask[] = [];
  const { open } = fixture(t, {
    model: {
      authorize: async () => {},
      run: async (request) => {
        tasks.push(request.task);
        return { output: answer, measurement: unknownMeasurement };
      },
    },
  });
  const service = open();
  const result = await apply(service, {
    kind: 'proposeSource',
    url: 'https://synthetic.example',
    operations: ['read-recruiter-messages', 'read-mail'],
  });
  assert.ok(result.ok);
  assert.deepEqual(tasks[0].kind === 'adapter-proposal' && tasks[0].operations, ['read-recruiter-messages', 'read-mail']);
  const legacy = await apply(service, { kind: 'proposeSource', url: 'https://synthetic.example', operations: ['messages'] });
  assert.ok(!legacy.ok && legacy.code === 'invalid');
  assert.equal(tasks.length, 1);
  assert.equal((await service.getJobSearchWorkspace('p')).sourceWorkspace.sources.length, 0);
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
  const mismatched = await apply(service, { kind: 'saveDocument', input: { ...draft, id: savedDraft.id, profile: null } });
  assert.equal(mismatched.ok, false);
  await saved(service, { kind: 'saveDocument', input: { ...draft, id: savedDraft.id, source: 'owner', profile: null } });
  assert.equal((await service.getJobSearchWorkspace('p')).documents.at(-1)?.analysisKey, result.analysis.key);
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

test('cache retrieval keeps immutable original execution and cost while recording zero new calls separately', async (t) => {
  const { open } = fixture(t, {
    model: {
      authorize: async () => {},
      run: async () => ({ output: answer, measurement: { modelCalls: 2, inputTokens: 10, outputTokens: 20, costUsd: '1.25' } }),
    },
  });
  const service = open();
  const ref = await saved(service, { kind: 'saveProfile', input: profile });
  const command = { kind: 'interpretProfile' as const, profile: ref };
  await apply(service, command);
  const original = (await service.getJobSearchWorkspace('p')).analyses[0].result;
  const again = await apply(service, command);
  assert.ok(again.ok && again.analysis?.cacheHit);
  if (!again.ok) return;
  assert.equal(again.analysis?.modelCalls, 0);
  const entry = (await service.getJobSearchWorkspace('p')).analyses[0];
  assert.deepEqual(entry.result, original);
  assert.equal(entry.result.modelCalls, 2);
  assert.equal(entry.result.measurement.costUsd, '1.25');
  assert.equal(entry.lastRetrieval?.modelCalls, 0);
  assert.equal(entry.lastRetrieval?.cacheHit, true);
});

test('a source proposal cannot be used as provenance for a model resume', async (t) => {
  const { open } = fixture(t, {
    model: { authorize: async () => {}, run: async () => ({ output: answer, measurement: unknownMeasurement }) },
  });
  const service = open();
  const proposal = await apply(service, { kind: 'proposeSource', url: 'https://example.test', operations: ['search'] });
  assert.ok(proposal.ok && proposal.analysis);
  if (!proposal.ok || !proposal.analysis) return;
  const attempted = await apply(service, {
    kind: 'saveDocument',
    input: {
      title: 'Forged resume',
      source: 'model',
      analysisKey: proposal.analysis.key,
      kind: 'resume-variant',
      base: null,
      profile: null,
      vacancy: null,
      platform: '',
      sections: [{ heading: 'Experience', text: 'Not generated by this task', facts: [], confirmedByOwner: false }],
    },
  });
  assert.equal(attempted.ok, false);
  assert.equal((await service.getJobSearchWorkspace('p')).documents.length, 0);
});

test('project revocation during generation prevents result attachment even if the model port does not check project access', async (t) => {
  let allowed = true;
  let finish: (() => void) | undefined;
  const f = fixture(t, {
    assertProject: () => {
      if (!allowed) throw new Error('Project revoked');
    },
    model: {
      authorize: async () => {},
      run: async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { output: answer, measurement: unknownMeasurement };
      },
    },
  });
  const service = f.open();
  const ref = await saved(service, { kind: 'saveProfile', input: profile });
  const pending = apply(service, { kind: 'interpretProfile', profile: ref });
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  allowed = false;
  finish();
  const result = await pending;
  assert.ok(!result.ok && result.code === 'forbidden');
  allowed = true;
  assert.equal((await service.getJobSearchWorkspace('p')).analyses.length, 0);
});

test('schema 3 owner-edited model variants migrate on a copy without changing versions, lineage, history or confirmation', async (t) => {
  const f = fixture(t, {
    model: {
      authorize: async () => {},
      run: async () => ({
        output: { ...answer, sections: [{ heading: 'Experience', text: 'Suggested wording', facts: [], confirmedByOwner: false }] },
        measurement: unknownMeasurement,
      }),
    },
  });
  let service = f.open();
  const profileRef = await saved(service, { kind: 'saveProfile', input: profile });
  const otherProfile = await saved(service, { kind: 'saveProfile', input: { ...profile, name: 'Other profile' } });
  const baseInput = {
    title: 'Base',
    kind: 'base-resume' as const,
    source: 'owner' as const,
    base: null,
    profile: null,
    vacancy: null,
    platform: '',
    sections: [{ heading: 'Summary', text: 'Known material', facts: [], confirmedByOwner: true }],
  };
  const base = await saved(service, { kind: 'saveDocument', input: baseInput });
  const otherBase = await saved(service, { kind: 'saveDocument', input: { ...baseInput, title: 'Other base' } });
  const analyzed = await apply(service, {
    kind: 'adaptResume',
    profile: profileRef,
    vacancy: vacancy.reference,
    resume: base,
    facts: [],
    includeNotes: false,
  });
  assert.ok(analyzed.ok && analyzed.analysis);
  if (!analyzed.ok || !analyzed.analysis) return;
  const doc = await saved(service, {
    kind: 'saveDocument',
    input: {
      title: 'Model',
      kind: 'resume-variant',
      source: 'model',
      analysisKey: analyzed.analysis.key,
      base,
      profile: profileRef,
      vacancy: vacancy.reference,
      platform: '',
      sections: analyzed.analysis.output.sections,
    },
  });
  service.close();
  const file = path.join(f.dir, 'job-search.sqlite');
  const legacy = new DatabaseSync(file);
  const row = legacy.prepare('SELECT revision,payload FROM workspaces WHERE project=?').get('p') as { revision: number; payload: string };
  const original = JSON.parse(row.payload);
  const model = original.documents.find((item: { id: string }) => item.id === doc.id);
  const changes = [
    { vacancy: { ...vacancy.reference, id: 'owner-changed' } },
    { base: otherBase },
    { profile: otherProfile },
    { kind: 'cover-letter' },
  ];
  changes.forEach((change, index) => {
    original.documents.push({ ...structuredClone(model), ...change, version: index + 2 });
    original.history.push({
      id: `owner-edit-${index}`,
      at: model.createdAt,
      kind: 'saveDocument',
      reference: { id: doc.id, version: index + 2 },
    });
  });
  legacy
    .prepare('UPDATE workspaces SET revision=?,payload=? WHERE project=?')
    .run(row.revision + changes.length, JSON.stringify(original), 'p');
  legacy.exec('PRAGMA user_version=3');
  legacy.close();
  service = f.open();
  const view = await service.getJobSearchWorkspace('p');
  const expected = structuredClone(original.documents);
  for (const document of expected) if (document.id === doc.id && document.version > 1) document.source = 'owner';
  assert.deepEqual(view.documents, expected);
  assert.deepEqual(view.history, original.history);
  assert.deepEqual(view.analyses[0].command, original.analyses[0].command);
  assert.ok(view.documents.filter((item) => item.id === doc.id).every((item) => !item.sections[0].confirmedByOwner));
  const backups = fs.readdirSync(f.dir).filter((file) => file.includes('.v3-') && file.endsWith('.backup'));
  assert.equal(backups.length, 1);
  const backup = new DatabaseSync(path.join(f.dir, backups[0]));
  assert.equal((backup.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 3);
  assert.deepEqual(
    JSON.parse((backup.prepare('SELECT payload FROM workspaces WHERE project=?').get('p') as { payload: string }).payload),
    original,
  );
  backup.close();
  const wrongNewWrite = await apply(service, {
    kind: 'saveDocument',
    input: { ...model, id: doc.id, vacancy: { ...vacancy.reference, id: 'another-owner-change' } },
  });
  assert.equal(wrongNewWrite.ok, false);
  service.close();
  service = f.open();
  assert.deepEqual((await service.getJobSearchWorkspace('p')).documents, expected);
});

test('schema 3 invalid analysis lineage still aborts migration and preserves original bytes', async (t) => {
  const f = fixture(t);
  const service = f.open();
  await saved(service, { kind: 'saveProfile', input: profile });
  service.close();
  const file = path.join(f.dir, 'job-search.sqlite');
  const db = new DatabaseSync(file);
  const data = JSON.parse((db.prepare('SELECT payload FROM workspaces').get() as { payload: string }).payload);
  data.documents.push({
    id: 'unsupported',
    version: 1,
    createdAt: new Date().toISOString(),
    title: 'No real CV analysis',
    kind: 'resume-variant',
    source: 'model',
    analysisKey: 'f'.repeat(64),
    base: null,
    profile: null,
    vacancy: null,
    platform: '',
    sections: [{ heading: 'Text', text: 'Unconfirmed', facts: [], confirmedByOwner: false }],
  });
  db.prepare('UPDATE workspaces SET payload=?').run(JSON.stringify(data));
  db.exec('PRAGMA user_version=3');
  db.close();
  const before = fs.readFileSync(file);
  assert.throws(f.open, /сохранённое предложение резюме/);
  assert.deepEqual(fs.readFileSync(file), before);
});
