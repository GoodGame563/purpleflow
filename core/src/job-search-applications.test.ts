import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { AdapterOperationRow } from './model/adapters.js';
import type { JobApplicationOption, JobApplicationPort, JobPreparedApplication } from './model/job-search-applications.js';
import type { JobCommandInput, JobVersionRef } from './model/job-search.js';
import { JobSearchService } from './services/job-search.js';

const vacancy = {
  reference: { sourceId: 'fixture', accountId: 'owner', id: 'v', version: '1' },
  title: 'Engineer',
  text: 'Build services',
  company: 'Fixture',
  location: '',
  employment: '',
};
function fixture(t: { after(fn: () => void): void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-applications-'));
  let allowed = true,
    journalAvailable = true,
    catalogAvailable = true,
    vacancyAvailable = true,
    failAfterSubmit = false,
    calls = 0;
  let option: JobApplicationOption = {
    id: 'apply',
    source: { id: 'source', version: 1 },
    title: 'Local fixture',
    connectionId: 'c',
    connectionRevision: 'r',
    connectionEpoch: 1,
    configHash: 'a'.repeat(64),
    packageDigest: 'b'.repeat(64),
    operation: 'apply',
    accountId: 'owner',
    destination: 'fixture',
    policyEpoch: 1,
    trustEpoch: 1,
    mode: 'ask',
  };
  const rows = new Map<string, AdapterOperationRow>();
  const port: JobApplicationPort = {
    listOptions: async () => {
      if (!catalogAvailable) throw new Error('private catalog diagnostic');
      return [option];
    },
    bind: async (_project, selected) => ({
      option,
      targetKey: 'fixture/owner/v',
      binding: {
        connectionId: option.connectionId,
        revision: option.connectionRevision,
        operation: option.operation,
        input: {
          vacancy: selected.vacancy.reference.id,
          resume: selected.resume.representation,
          letter: selected.letter?.representation ?? null,
        },
      },
    }),
    listOperations: async (_project, intents) => {
      if (!journalAvailable) throw new Error('private diagnostic');
      return intents.flatMap((id) => (rows.has(id) ? [rows.get(id)!] : []));
    },
    submit: async (project, prepared) => {
      calls++;
      const row: AdapterOperationRow = {
        key: prepared.intent,
        seq: 1,
        state: option.mode === 'ask' ? 'ask' : option.mode === 'forbidden' ? 'blocked' : 'unknown',
        call: { ...prepared.binding, intent: prepared.intent },
        context: { project, source: 'owner', principalId: 'fixture-owner' },
        artifactIds: [],
      };
      rows.set(prepared.intent, row);
      if (failAfterSubmit) throw new Error('private transport diagnostic');
      return row;
    },
    act: async (_project, key, seq, action) => {
      const row = rows.get(key)!;
      assert.equal(seq, row.seq);
      const changed = {
        ...row,
        seq: seq + 1,
        state: action === 'approve' ? ('unknown' as const) : action === 'deny' ? ('denied' as const) : row.state,
      };
      rows.set(key, changed);
      return changed;
    },
  };
  const services: JobSearchService[] = [];
  const open = () => {
    const s = new JobSearchService(dir, {
      assertProject: () => {
        if (!allowed) throw new Error('revoked');
      },
      getVacancy: async () => {
        if (!vacancyAvailable) throw new Error('private source diagnostic');
        return vacancy;
      },
      applications: port,
    });
    services.push(s);
    return s;
  };
  t.after(() => {
    for (const s of services) {
      try {
        s.close();
      } catch {
        /* Already closed for restart. */
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let service = open();
  const command = async (input: JobCommandInput) =>
    service.applyJobSearchCommand('p', { ...input, expectedRevision: (await service.getJobSearchWorkspace('p')).revision });
  const save = async (input: JobCommandInput): Promise<JobVersionRef> => {
    const result = await command(input);
    assert.ok(result.ok, JSON.stringify(result));
    return result.reference!;
  };
  const resume = async (title = 'CV', id?: string) =>
    save({
      kind: 'saveDocument',
      input: {
        ...(id ? { id } : {}),
        kind: 'base-resume',
        title,
        source: 'owner',
        base: null,
        profile: null,
        vacancy: null,
        platform: '',
        sections: [
          { heading: 'Experience', text: 'Known experience', facts: [], confirmedByOwner: true },
          { heading: 'Private', text: 'Excluded note', facts: [], confirmedByOwner: true },
        ],
      },
    });
  const prepare = async (ref: JobVersionRef, template: JobVersionRef | null = null) => {
    const result = await command({
      kind: 'prepareApplication',
      source: option.source,
      optionId: option.id,
      vacancy: vacancy.reference,
      resume: ref,
      letter: null,
      resumeTemplate: template,
    });
    assert.ok(result.ok && result.application, JSON.stringify(result));
    return result.application.prepared;
  };
  return {
    dir,
    command,
    save,
    resume,
    prepare,
    rows,
    calls: () => calls,
    option: () => option,
    change: (patch: Partial<JobApplicationOption>) => {
      option = { ...option, ...patch };
    },
    unavailable: () => {
      journalAvailable = false;
    },
    catalogUnavailable: () => {
      catalogAvailable = false;
    },
    sourceUnavailable: () => {
      vacancyAvailable = false;
    },
    loseReceipt: () => {
      failAfterSubmit = true;
    },
    revoke: () => {
      allowed = false;
    },
    view: () => service.getJobSearchWorkspace('p'),
    restart: () => {
      service.close();
      service = open();
    },
  };
}

test('preparation pins exact versions and mapped fields; repeated preparation and restart preserve the same intent', async (t) => {
  const f = fixture(t);
  const resume = await f.resume();
  const template = await f.save({
    kind: 'saveExportTemplate',
    input: {
      name: 'Platform',
      fields: [{ key: 'experience', label: 'Experience', heading: 'Experience', required: true }],
    },
  });
  const prepared = await f.prepare(resume, template);
  assert.deepEqual(prepared.resume.representation, { format: 'fields', fields: { experience: 'Known experience' } });
  assert.ok(!JSON.stringify(prepared.binding.input).includes('Excluded note'));
  await f.resume('CV updated', resume.id);
  assert.equal((await f.prepare(resume, template)).id, prepared.id);
  f.restart();
  assert.deepEqual((await f.view()).preparedApplications[0], prepared);
  assert.equal(f.calls(), 0);
});

test('cosmetic title changes preserve prepared identity and the known journal receipt', async (t) => {
  const f = fixture(t);
  const resume = await f.resume();
  const first = await f.prepare(resume);
  await f.command({ kind: 'submitApplication', applicationId: first.id });
  f.change({ title: 'Renamed connection' });
  const second = await f.prepare(resume);
  assert.equal(first.id, second.id);
  assert.equal(first.intent, second.intent);
  assert.equal((await f.view()).applications.items[0].staleOption, false);
  await f.command({ kind: 'submitApplication', applicationId: second.id });
  assert.equal(f.calls(), 1);
});

test('source diagnostics are hidden and catalog outages preserve readable history as unavailable', async (t) => {
  const f = fixture(t);
  const resume = await f.resume();
  const prepared = await f.prepare(resume);
  await f.command({ kind: 'submitApplication', applicationId: prepared.id });
  f.sourceUnavailable();
  const failed = await f.command({
    kind: 'prepareApplication',
    source: f.option().source,
    optionId: f.option().id,
    vacancy: vacancy.reference,
    resume,
    letter: null,
    resumeTemplate: null,
  });
  assert.ok(!failed.ok && failed.code === 'unavailable');
  assert.equal(JSON.stringify(failed).includes('private source diagnostic'), false);
  f.catalogUnavailable();
  const view = await f.view();
  assert.equal(view.applications.state, 'unavailable');
  assert.match(view.applications.reason, /Каталог.*недоступен/);
  assert.equal(view.applications.items[0].operation?.state, 'ask');
  assert.ok((await f.command({ kind: 'reconcileApplication', applicationId: prepared.id })).ok);
});

test('exact document provenance is part of the stored prepared version integrity', async (t) => {
  const f = fixture(t);
  await f.prepare(await f.resume());
  const db = new DatabaseSync(path.join(f.dir, 'job-search.sqlite'));
  const data = JSON.parse((db.prepare('SELECT payload FROM workspaces WHERE project=?').get('p') as { payload: string }).payload);
  data.documents[0].source = 'import';
  db.prepare('UPDATE workspaces SET payload=? WHERE project=?').run(JSON.stringify(data), 'p');
  db.close();
  await assert.rejects(f.view(), /Изменено резюме/);
  assert.throws(f.restart, /Изменено резюме/);
});

test('Ask uses exact journal sequence, unknown result is read-only and never creates another submission', async (t) => {
  const f = fixture(t);
  const prepared = await f.prepare(await f.resume());
  assert.ok((await f.command({ kind: 'submitApplication', applicationId: prepared.id })).ok);
  const stale = await f.command({ kind: 'decideApplication', applicationId: prepared.id, operationSeq: 0, approve: true });
  assert.ok(!stale.ok && stale.code === 'conflict');
  const approved = await f.command({ kind: 'decideApplication', applicationId: prepared.id, operationSeq: 1, approve: true });
  assert.ok(approved.ok && approved.application?.operation?.state === 'unknown');
  f.restart();
  await f.command({ kind: 'submitApplication', applicationId: prepared.id });
  await f.command({ kind: 'reconcileApplication', applicationId: prepared.id });
  assert.equal(f.calls(), 1);
  assert.equal((await f.prepare(prepared.resume.reference)).id, prepared.id);
  assert.equal((await f.view()).applications.items[0].receiptState, 'known');
});

test('revoked lease and incomplete journal block first submission; a lost receipt forces refresh without leaking diagnostics', async (t) => {
  const f = fixture(t);
  const prepared = await f.prepare(await f.resume());
  f.change({ policyEpoch: 2, mode: 'forbidden' });
  const stale = await f.command({ kind: 'submitApplication', applicationId: prepared.id });
  assert.ok(!stale.ok);
  assert.equal(f.calls(), 0);
  f.change({ policyEpoch: 1, mode: 'ask' });
  f.loseReceipt();
  const lost = await f.command({ kind: 'submitApplication', applicationId: prepared.id });
  assert.ok(!lost.ok && lost.refreshRequired);
  assert.ok(!JSON.stringify(lost).includes('private transport'));
  assert.equal((await f.view()).applications.items[0].operation?.state, 'ask');
  f.unavailable();
  const unknown = await f.command({ kind: 'submitApplication', applicationId: prepared.id });
  assert.ok(!unknown.ok);
  assert.equal(f.calls(), 1);
  assert.equal((await f.view()).applications.items[0].receiptState, 'unavailable');
  f.revoke();
  await assert.rejects(f.view(), /revoked/);
});

test('schema4 copy migration preserves owner data and backup; tampered prepared content fails closed on restart', async (t) => {
  const f = fixture(t);
  const doc = await f.resume();
  const file = path.join(f.dir, 'job-search.sqlite');
  // Close the owner before constructing a historical schema4 fixture.
  f.restart();
  const db = new DatabaseSync(file);
  const row = db.prepare('SELECT payload FROM workspaces WHERE project=?').get('p') as { payload: string };
  const old = JSON.parse(row.payload);
  delete old.preparedApplications;
  db.prepare('UPDATE workspaces SET payload=? WHERE project=?').run(JSON.stringify(old), 'p');
  db.exec('PRAGMA user_version=4');
  db.close();
  f.restart();
  assert.deepEqual(
    (await f.view()).documents.map(({ id, version }) => ({ id, version })),
    [doc],
  );
  const backup = fs.readdirSync(f.dir).find((name) => name.includes('.v4-') && name.endsWith('.backup'))!;
  assert.ok(backup);
  const original = new DatabaseSync(path.join(f.dir, backup));
  assert.equal((original.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 4);
  original.close();
  const prepared = await f.prepare(doc);
  const corrupted = new DatabaseSync(file);
  const data = JSON.parse((corrupted.prepare('SELECT payload FROM workspaces WHERE project=?').get('p') as { payload: string }).payload);
  (data.preparedApplications[0] as JobPreparedApplication).resume.representation = { format: 'markdown', text: 'Tampered' };
  corrupted.prepare('UPDATE workspaces SET payload=? WHERE project=?').run(JSON.stringify(data), 'p');
  corrupted.close();
  await assert.rejects(f.view(), /Изменено резюме/);
  assert.equal(prepared.resume.reference.id, doc.id);
});
