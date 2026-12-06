import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JobSearchService } from './services/job-search.js';
import { emptyJobWorkspace, JobSearchStore } from './services/job-search-store.js';
import type { JobCommand, JobDocumentInput, JobVersionRef } from './model/job-search.js';

const profile = {
  name: 'Разработка',
  directions: ['Инженер'],
  constraints: [],
  preferences: ['Удалённо'],
  notes: 'Возможно, неполная неделя — пока только мысль',
};
function fixture(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-job-search-'));
  const opened: JobSearchService[] = [];
  t.after(() => {
    opened.forEach((service) => {
      try {
        service.close();
      } catch {
        /* Closed for restart. */
      }
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = () => {
    const service = new JobSearchService(dir, {
      assertProject: (id) => {
        if (!['p', 'other'].includes(id)) throw new Error('Access denied');
      },
    });
    opened.push(service);
    return service;
  };
  return { dir, open };
}
async function apply(
  service: JobSearchService,
  command: Omit<JobCommand, 'expectedRevision'> | Record<string, unknown>,
): Promise<JobVersionRef> {
  const view = await service.getJobSearchWorkspace('p');
  const result = await service.applyJobSearchCommand('p', { ...command, expectedRevision: view.revision } as JobCommand);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok || !result.reference) throw new Error('No reference');
  return result.reference;
}
const document = (facts: JobVersionRef[], overrides: Partial<JobDocumentInput> = {}): JobDocumentInput => ({
  kind: 'base-resume',
  title: 'Инженер',
  source: 'owner',
  base: null,
  profile: null,
  vacancy: null,
  platform: '',
  sections: [{ heading: 'Опыт', text: 'Создал сервис', facts, confirmedByOwner: true }],
  ...overrides,
});

test('owner profile survives restart, notes never become filters, stale writes and project crossing are rejected', async (t) => {
  const f = fixture(t);
  let service = f.open();
  const saved = await apply(service, { kind: 'saveProfile', input: profile });
  const stale = await service.applyJobSearchCommand('p', { kind: 'saveProfile', input: profile, expectedRevision: 0 });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, 'conflict');
  await assert.rejects(service.getJobSearchWorkspace('denied'), /Access denied/);
  service.close();
  service = f.open();
  const view = await service.getJobSearchWorkspace('p');
  assert.equal(view.profiles[0].notes, profile.notes);
  assert.deepEqual(view.profiles[0].constraints, []);
  assert.equal(view.history.length, 1);
  assert.equal((await service.getJobSearchWorkspace('other')).profiles.length, 0);
  const cross = await service.applyJobSearchCommand('other', {
    kind: 'saveProfile',
    input: { ...profile, id: saved.id },
    expectedRevision: 0,
  });
  assert.equal(cross.ok, false);
});

test('documents preserve exact fact versions and variants, unsupported assertions cannot be exported', async (t) => {
  const { open } = fixture(t);
  const service = open();
  const fact = await apply(service, {
    kind: 'saveFact',
    input: { kind: 'project', title: 'Сервис', text: 'Создал сервис', source: 'Мой проект', confirmed: true },
  });
  const base = await apply(service, { kind: 'saveDocument', input: document([fact]) });
  const vacancyA = { sourceId: 'fixture', accountId: 'owner', id: 'A', version: '1' };
  const a = await apply(service, {
    kind: 'saveDocument',
    input: document([fact], { kind: 'resume-variant', base, title: 'Backend', vacancy: vacancyA }),
  });
  const b = await apply(service, {
    kind: 'saveDocument',
    input: document([fact], {
      kind: 'resume-variant',
      base,
      title: 'Platform',
      vacancy: { ...vacancyA, id: 'B' },
      sections: [{ heading: 'Опыт', text: 'Сервис платформы', facts: [fact], confirmedByOwner: false }],
    }),
  });
  let view = await service.getJobSearchWorkspace('p');
  const blocked = await service.applyJobSearchCommand('p', {
    kind: 'exportDocument',
    reference: b,
    format: 'markdown',
    template: null,
    expectedRevision: view.revision,
  });
  assert.equal(blocked.ok, false);
  assert.equal((await service.getJobSearchWorkspace('p')).revision, view.revision);
  await apply(service, {
    kind: 'saveFact',
    input: { id: fact.id, kind: 'project', title: 'Сервис', text: 'Новый опыт', source: '', confirmed: true },
  });
  view = await service.getJobSearchWorkspace('p');
  assert.deepEqual(view.previews.find((p) => p.document.id === a.id)?.outdatedFacts, [fact]);
  assert.equal(view.documents.find((d) => d.id === a.id)?.sections[0].text, 'Создал сервис');
  assert.equal(view.facts.find((f) => f.version === 1)?.text, 'Создал сервис');
  const exported = await service.applyJobSearchCommand('p', {
    kind: 'exportDocument',
    reference: a,
    format: 'markdown',
    template: null,
    expectedRevision: view.revision,
  });
  assert.ok(exported.ok && exported.exported?.text.includes('Создал сервис'));
});

test('import is an unconfirmed editable draft and later owner confirmation appends rather than replaces', async (t) => {
  const { open } = fixture(t);
  const service = open();
  const imported = await apply(service, {
    kind: 'saveDocument',
    input: document([], { source: 'import', sections: [{ heading: 'Опыт', text: 'Импорт', facts: [], confirmedByOwner: false }] }),
  });
  await apply(service, {
    kind: 'saveDocument',
    input: document([], {
      id: imported.id,
      source: 'import',
      sections: [{ heading: 'Опыт', text: 'Исправлено владельцем', facts: [], confirmedByOwner: true }],
    }),
  });
  const view = await service.getJobSearchWorkspace('p');
  assert.equal(view.documents.length, 2);
  assert.equal(view.previews[0].ready, false);
  assert.equal(view.previews[1].ready, true);
  assert.deepEqual(
    view.documents.map((d) => d.version),
    [1, 2],
  );
});

test('two platform field mappings preserve source and expose missing required fields before export', async (t) => {
  const { open } = fixture(t);
  const service = open();
  const doc = await apply(service, { kind: 'saveDocument', input: document([]) });
  const one = await apply(service, {
    kind: 'saveExportTemplate',
    input: { name: 'Площадка A', fields: [{ key: 'experience', label: 'Опыт', heading: 'Опыт', required: true }] },
  });
  const two = await apply(service, {
    kind: 'saveExportTemplate',
    input: { name: 'Площадка B', fields: [{ key: 'work', label: 'Работа', heading: 'Опыт', required: true }] },
  });
  const missing = await apply(service, {
    kind: 'saveExportTemplate',
    input: { name: 'Площадка C', fields: [{ key: 'name', label: 'Имя', heading: 'Контакты', required: true }] },
  });
  const outputs: string[] = [];
  for (const template of [one, two]) {
    const result = await service.applyJobSearchCommand('p', {
      kind: 'exportDocument',
      reference: doc,
      format: 'json',
      template,
      expectedRevision: (await service.getJobSearchWorkspace('p')).revision,
    });
    assert.ok(result.ok && result.exported);
    if (result.ok && result.exported) outputs.push(result.exported.text);
  }
  assert.equal(JSON.parse(outputs[0]).fields.experience, 'Создал сервис');
  assert.equal(JSON.parse(outputs[1]).fields.work, 'Создал сервис');
  const result = await service.applyJobSearchCommand('p', {
    kind: 'exportDocument',
    reference: doc,
    format: 'json',
    template: missing,
    expectedRevision: (await service.getJobSearchWorkspace('p')).revision,
  });
  assert.ok(!result.ok && result.message.includes('Контакты'));
  assert.equal((await service.getJobSearchWorkspace('p')).documents.length, 1);
});

test('schema migration runs on a copy and coherent backup restores prior document identities', async (t) => {
  const f = fixture(t);
  const service = f.open();
  await apply(service, { kind: 'saveProfile', input: profile });
  const doc = await apply(service, { kind: 'saveDocument', input: document([]) });
  service.close();
  const file = path.join(f.dir, 'job-search.sqlite');
  const legacy = new DatabaseSync(file);
  const row = legacy.prepare('SELECT payload FROM workspaces WHERE project=?').get('p') as { payload: string };
  const data = JSON.parse(row.payload);
  delete data.templates;
  legacy.prepare('UPDATE workspaces SET payload=? WHERE project=?').run(JSON.stringify(data), 'p');
  legacy.exec('PRAGMA user_version=1');
  legacy.close();
  const store = new JobSearchStore(f.dir);
  assert.ok(store.migrationBackup);
  assert.deepEqual(store.read('p').data.documents[0].id, doc.id);
  assert.deepEqual(store.read('p').data.templates, []);
  store.close();
  const restored = path.join(f.dir, 'restored.sqlite');
  fs.copyFileSync(store.migrationBackup!, restored);
  const db = new DatabaseSync(restored);
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 1);
  const original = JSON.parse((db.prepare('SELECT payload FROM workspaces').get() as { payload: string }).payload);
  assert.equal(original.documents[0].id, doc.id);
  assert.equal(original.templates, undefined);
  db.close();
  const restarted = f.open();
  assert.equal((await restarted.getJobSearchWorkspace('p')).documents[0].id, doc.id);
});

test('failed migration preserves live bytes and unsupported schema fails closed', (t) => {
  const f = fixture(t);
  const file = path.join(f.dir, 'job-search.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE workspaces(project TEXT PRIMARY KEY,revision INTEGER NOT NULL,payload TEXT NOT NULL); PRAGMA user_version=1');
  db.prepare('INSERT INTO workspaces VALUES(?,?,?)').run('p', 1, JSON.stringify({ ...emptyJobWorkspace(), documents: [{ id: 'broken' }] }));
  db.close();
  const before = fs.readFileSync(file);
  assert.throws(() => new JobSearchStore(f.dir));
  assert.deepEqual(fs.readFileSync(file), before);
  const future = new DatabaseSync(file);
  future.exec('PRAGMA user_version=99');
  future.close();
  assert.throws(() => new JobSearchStore(f.dir), /не поддерживается/);
});

test('mapped JSON export contains only selected platform fields, without excluded document sections', async (t) => {
  const { open } = fixture(t);
  const service = open();
  const doc = await apply(service, {
    kind: 'saveDocument',
    input: document([], {
      sections: [
        { heading: 'Опыт', text: 'Публичный опыт', facts: [], confirmedByOwner: true },
        { heading: 'Личные заметки', text: 'PRIVATE_SENTINEL', facts: [], confirmedByOwner: true },
      ],
    }),
  });
  const template = await apply(service, {
    kind: 'saveExportTemplate',
    input: { name: 'Публичная площадка', fields: [{ key: 'work', label: 'Опыт', heading: 'Опыт', required: true }] },
  });
  const result = await service.applyJobSearchCommand('p', {
    kind: 'exportDocument',
    reference: doc,
    format: 'json',
    template,
    expectedRevision: (await service.getJobSearchWorkspace('p')).revision,
  });
  assert.ok(result.ok && result.exported);
  if (!result.ok || !result.exported) return;
  assert.deepEqual(JSON.parse(result.exported.text), { fields: { work: 'Публичный опыт' } });
  assert.equal(result.exported.text.includes('PRIVATE_SENTINEL'), false);
});

test('migration rejects a dangling document reference before replacing any live bytes', (t) => {
  const f = fixture(t);
  const file = path.join(f.dir, 'job-search.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE workspaces(project TEXT PRIMARY KEY,revision INTEGER NOT NULL,payload TEXT NOT NULL); PRAGMA user_version=1');
  const data = emptyJobWorkspace();
  data.documents.push({
    ...document([], { base: { id: 'missing', version: 1 } }),
    id: 'doc',
    version: 1,
    createdAt: new Date().toISOString(),
  });
  db.prepare('INSERT INTO workspaces VALUES(?,?,?)').run('p', 1, JSON.stringify(data));
  db.close();
  const original = fs.readFileSync(file);
  assert.throws(() => new JobSearchStore(f.dir), /отсутствующую основу/);
  assert.deepEqual(fs.readFileSync(file), original);
});

test('durable history can grow past the command input bound without blocking later saves', async (t) => {
  const f = fixture(t);
  const service = f.open();
  const profileRef = await apply(service, { kind: 'saveProfile', input: profile });
  service.close();
  const db = new DatabaseSync(path.join(f.dir, 'job-search.sqlite'));
  const data = JSON.parse((db.prepare('SELECT payload FROM workspaces WHERE project=?').get('p') as { payload: string }).payload);
  data.history = Array.from({ length: 10_000 }, (_, i) => ({
    id: `event-${i}`,
    kind: 'saveProfile',
    at: '2026-12-06T00:00:00.000Z',
    reference: profileRef,
  }));
  db.prepare('UPDATE workspaces SET payload=? WHERE project=?').run(JSON.stringify(data), 'p');
  db.close();
  const restarted = f.open();
  await apply(restarted, { kind: 'saveProfile', input: { ...profile, id: profileRef.id } });
  assert.equal((await restarted.getJobSearchWorkspace('p')).history.length, 10_001);
});

test('resume preview reports a removed base section while retaining unchanged surviving sections', async (t) => {
  const { open } = fixture(t);
  const service = open();
  const first = { heading: 'A', text: 'Остаётся', facts: [], confirmedByOwner: true };
  const second = { heading: 'B', text: 'Удаляется', facts: [], confirmedByOwner: true };
  const base = await apply(service, { kind: 'saveDocument', input: document([], { sections: [first, second] }) });
  const variant = await apply(service, { kind: 'saveDocument', input: document([], { kind: 'resume-variant', base, sections: [first] }) });
  const checked = (await service.getJobSearchWorkspace('p')).previews.find((p) => p.document.id === variant.id)!;
  assert.deepEqual(checked.changedSections, []);
  assert.deepEqual(checked.removedSections, [{ index: 1, section: second }]);
});

test('diff matches unchanged duplicate headings before ordinal edits, removal and movement', async (t) => {
  const { open } = fixture(t);
  const service = open();
  const sections = ['A', 'B'].map((text) => ({ heading: 'Проект', text, facts: [], confirmedByOwner: true }));
  const base = await apply(service, { kind: 'saveDocument', input: document([], { sections }) });
  const cases = [
    { sections: [sections[1]], removed: ['A'], changed: [0] },
    { sections: [sections[1], sections[0]], removed: [], changed: [0, 1] },
    { sections: [{ ...sections[0], text: 'A updated' }, sections[1]], removed: [], changed: [0] },
  ];
  for (const row of cases) {
    const variant = await apply(service, {
      kind: 'saveDocument',
      input: document([], { kind: 'resume-variant', base, sections: row.sections }),
    });
    const checked = (await service.getJobSearchWorkspace('p')).previews.find((p) => p.document.id === variant.id)!;
    assert.deepEqual(
      checked.removedSections.map((r) => r.section.text),
      row.removed,
    );
    assert.deepEqual(checked.changedSections, row.changed);
  }
});
