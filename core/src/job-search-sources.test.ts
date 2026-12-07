import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { SqliteBackgroundJournal } from './background/store.js';
import { canonicalStreamKey } from './background/import.js';
import { createSqliteJobSourcePositionReader, createSqliteJobSourceReadGuard } from './job-search-sources/journal.js';
import { jobSourcePageDigest, jobSourcePageToWire } from './job-search-sources/page.js';
import { createSqliteJobVacancyReader, createSqliteJobRetainedReader } from './job-search-sources/retained.js';
import { JobSearchSourcesService } from './services/job-search-sources.js';
import { AdapterConnectionStore } from './adapters/connections.js';
import { AdapterPolicyStore } from './adapters/policy.js';
import { AdapterService, type AdapterServiceConnection } from './adapters/service.js';
import type { AdapterConnectionRecord, AdapterManifest, AdapterPreview } from './model/adapters.js';
import type { BackgroundClaim, BackgroundSchedule, BackgroundSnapshot } from './model/background.js';
import type { JobSourceContext, JobSourcePage, JobSourcePorts } from './model/job-search-sources.js';
import type { Item, JobPass, SiteScope } from './model/sites.js';
import { cleanOwnedOutcome } from './harness-background.js';
import type { RunResult } from './proc.js';
import type { JobSourcePageHandle } from './model/job-search-sources.js';
import { JobAgentHost } from './services/job-agent-host.js';
import { JobAgentTurns, JOB_AGENT_TOKEN_ENV } from './services/job-agent-turns.js';
import type { JobSourceHost } from './services/job-source-host.js';

const projectId = 'D:/synthetic/job-search-project';
const scope: SiteScope = { sourceId: 'qualified-fixture', accountId: 'fixture-account', streamId: 'jobs' };
const stream = canonicalStreamKey(projectId, scope.sourceId, scope.accountId, scope.streamId);
const job: JobPass = { projectId, scope, ruleVersion: 'v1', rules: [{ id: 'open', kind: 'vacancy', category: 'open', status: 'new' }] };
const dirs: string[] = [];
const journals: SqliteBackgroundJournal[] = [];

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`;
}
function snapshot(scopes: SiteScope[]): BackgroundSnapshot {
  const body = {
    project: projectId,
    request: 'Read only the registered synthetic source',
    workflow: {
      version: 2,
      name: 'Synthetic source collection',
      stages: scopes.map((pageScope, index) => ({
        id: `import-${index}`,
        title: 'Import',
        role: 'executor',
        kind: 'program',
        command: 'node',
        args: ['fixture.js'],
        isolation: 'project-only',
        timeoutMs: 10000,
        pageImport: { version: 1, ...pageScope },
      })),
      edges: [],
    },
    baseSha: 'a'.repeat(40),
  };
  return { ...body, digest: createHash('sha256').update(canonical(body)).digest('hex') } as BackgroundSnapshot;
}
function dbOf(journal: SqliteBackgroundJournal): DatabaseSync {
  // Test fixture only. Production is injected a private narrow reader by the existing journal owner.
  return (journal as unknown as { db: DatabaseSync }).db;
}
function observeRetainedReads(db: DatabaseSync, afterRead?: (bodyQuery: boolean) => void) {
  const batches: { rows: number; bodies: number; kinds: unknown[] }[] = [];
  const observe = (rows: Record<string, unknown>[]) => {
    const bodies = rows.filter((row) => typeof row.value_json === 'string');
    batches.push({ rows: rows.length, bodies: bodies.length, kinds: bodies.map((row) => JSON.parse(String(row.value_json)).kind) });
    afterRead?.(rows.some((row) => Object.hasOwn(row, 'value_json')));
  };
  const observed: Pick<DatabaseSync, 'prepare'> = {
    prepare(sql) {
      const statement = db.prepare(sql);
      return new Proxy(statement, {
        get(target, key) {
          if (key === 'all')
            return (...args: Parameters<typeof target.all>) => {
              const rows = target.all(...args);
              observe(rows);
              return rows;
            };
          if (key === 'get')
            return (...args: Parameters<typeof target.get>) => {
              const row = target.get(...args);
              observe(row ? [row] : []);
              return row;
            };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
  return { db: observed, batches };
}
function fixture(scopes: SiteScope[] = [scope]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-job-sources-'));
  dirs.push(dir);
  const journal = new SqliteBackgroundJournal(dir);
  journals.push(journal);
  const schedule: BackgroundSchedule = {
    id: 'job-sources',
    revision: 1,
    enabled: true,
    firstDue: 60_000,
    periodMs: 60_000,
    timeZone: 'UTC',
  };
  journal.bindings.bind(schedule, null, snapshot(scopes));
  const claim = journal.bindings.claimCurrent(schedule.id, 1, 660_001, 'manual');
  assert.ok(claim);
  journal.bindings.markClaimIssued(claim);
  return { journal, claim, dir };
}
function context(claim: BackgroundClaim, override: Partial<JobSourceContext> = {}): JobSourceContext {
  return {
    claim,
    stageId: 'import-0',
    executionId: 'execution',
    job,
    filters: { location: ['Remote'], employment: 'full-time' },
    ...override,
  };
}
function vacancy(revision = 'r1', id = 'vacancy'): Item {
  return {
    kind: 'vacancy',
    id,
    revision,
    fields: {
      title: `Engineer ${revision}`,
      text: `Real retained text ${revision}`,
      company: 'Example',
      location: 'Remote',
      employment: 'full-time',
    },
  };
}
function message(): Item {
  return {
    kind: 'recruiter-message',
    id: 'message',
    revision: 'r1',
    fields: {
      direction: 'incoming',
      confirmed: [
        { target: { scope: { projectId, ...scope }, id: 'vacancy' }, kind: 'source-reference', evidenceId: 'fixture-source-proof' },
      ],
    },
  };
}
function page(items: readonly Item[], next: string | null = 'watermark-1'): JobSourcePage {
  return { items, next, coverage: 'partial' };
}
function setup(journal: SqliteBackgroundJournal, responses: unknown[] = []) {
  const calls: { context: JobSourceContext; cursor: string | null; filters: unknown }[] = [];
  let allowed = true;
  const ports: JobSourcePorts = {
    assertReadable() {
      if (!allowed) throw new Error('Registered read operation revoked');
    },
    position: createSqliteJobSourcePositionReader(dbOf(journal)),
    readState: createSqliteJobSourceReadGuard(dbOf(journal)),
    assertIssuedPage() {}, // Earlier scenarios use an already-admitted synthetic owner; specific owner refusals are tested below.
    assertCompletedPage() {}, // Local saved clean-result fixture; strict completion/content controls are tested in R3 below.
    async readPage(bound, request) {
      calls.push({ context: bound, cursor: request.cursor, filters: request.filters });
      if (!responses.length) throw new Error('Synthetic source unavailable');
      return responses.shift();
    },
    verifyReference(bound, source, proof) {
      return (
        source.kind === 'recruiter-message' &&
        source.id === 'message' &&
        source.revision === 'r1' &&
        canonical(source.scope) === canonical({ projectId: bound.job.projectId, ...bound.job.scope }) &&
        proof.evidenceId === 'fixture-source-proof' &&
        proof.target.id === 'vacancy' &&
        proof.target.scope.streamId === bound.job.scope.streamId &&
        proof.target.scope.projectId === bound.job.projectId &&
        proof.target.scope.sourceId === bound.job.scope.sourceId &&
        proof.target.scope.accountId === bound.job.scope.accountId
      );
    },
  };
  return {
    service: new JobSearchSourcesService(journal.pages, createSqliteJobVacancyReader(dbOf(journal)), ports),
    calls,
    revoke() {
      allowed = false;
    },
  };
}
function counts(journal: SqliteBackgroundJournal) {
  const db = dbOf(journal);
  return {
    records: db.prepare('SELECT count(*) AS n FROM records').get()?.n,
    receipts: db.prepare('SELECT count(*) AS n FROM job_batch_receipts').get()?.n,
    admissions: db.prepare('SELECT count(*) AS n FROM job_event_admissions').get()?.n,
    cursor: db.prepare('SELECT cursor FROM streams WHERE stream=?').get(stream)?.cursor,
  };
}
afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  for (const dir of dirs.splice(0)) {
    const root = path.resolve(os.tmpdir());
    assert.ok(path.resolve(dir).startsWith(`${root}${path.sep}harness-job-sources-`));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const ruleVersion of ['v1', '01', '1'])
  test(`turn host composes real retained SQL and exact rule version ${ruleVersion} without importing`, async () => {
    const { journal, claim } = fixture();
    const collector = setup(journal, [page([vacancy('r1', 'one'), vacancy('r1', 'two')])]);
    await collector.service.collectPage(collector.service.preparePage(context(claim, { job: { ...job, ruleVersion } })));
    const before = counts(journal);
    let allowed = true,
      invokes = 0,
      activeDispatch = false,
      gitCurrent = true;
    const project = { projectId: 'logical-project', version: 1, members: [{ root: projectId }] };
    const source = {
      id: 'source-version',
      version: 1,
      address: 'https://control.jobs.harness.invalid/',
      desiredOperations: ['search'],
      existingConnectionId: 'connection',
    };
    const identity = {
      projectId: project.projectId,
      source: { id: source.id, version: 1 },
      connectionId: 'connection',
      revision: 'r1',
      epoch: 1,
      packageDigest: 'a'.repeat(64),
      configHash: 'b'.repeat(64),
      policyEpoch: 1,
      trustEpoch: 1,
      destination: source.address,
      host: 'control.jobs.harness.invalid',
      account: {
        providerId: 'harness-job-control',
        accountId: scope.accountId,
        verification: { kind: 'anonymous', basis: 'synthetic control', evidenceRefs: [] },
      },
      operation: 'search',
      operationId: 'search',
      capability: 'site.read',
      access: 'read',
      logicalSourceId: scope.sourceId,
      streamId: scope.streamId,
      normalizerVersion: 'harness-job-page-v1',
    };
    const authority = {
      source,
      selection: { kind: 'selection', source: identity.source, operation: 'search', optionId: 'option', identity },
      qualification: {
        id: 'receipt',
        identity,
        contour: 'control',
        evidenceRefs: ['synthetic-owner-evidence'],
        checkedAt: '2026-12-07T00:00:00.000Z',
      },
    };
    const assertCurrent = () => {
      if (!allowed) throw new Error('PRIVATE_REVOKED');
    };
    const input = { filters: { query: 'control' } };
    const snapshot = {
      root: projectId,
      identity,
      kind: 'vacancy',
      schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      binding: { connectionId: 'connection', revision: 'r1', operation: 'search', input: { ...input, firstPageOfPass: true } },
      authorityHash: createHash('sha256').update(canonical(authority)).digest('hex'),
      connectionHash: 'current-generation',
    } as unknown as ReturnType<JobSourceHost['agentRead']>;
    // Source/account qualification and the process boundary are trusted control fixtures here.
    // The host, turn registry, JSON leaf, receipt-bound SQLite reader and queue owner are real.
    const host = new JobAgentHost({
      assertOpen: assertCurrent,
      members: () =>
        ({
          listProjectMembers: () => [project],
          getMembers: () => project,
          getProjectAccess: () => ({ memberVersion: 1, accessVersion: 1 }),
          verifyMember: () => {
            assertCurrent();
            if (!gitCurrent) throw Error('Registered Git association changed');
          },
          verifyMemberPhysical: assertCurrent,
        }) as never,
      workspace: () =>
        ({
          listCurrentJobSources: async () => [source],
          readJobSourceAuthority: () => {
            assertCurrent();
            return authority;
          },
        }) as never,
      sources: () =>
        ({
          listSourceOptions: async () => ({ state: 'ready', options: [{ optionId: 'option', operation: 'search', state: 'available' }] }),
          agentRead: (_p: string, _s: unknown, operation: string) => {
            assertCurrent();
            if (operation !== 'search') throw Error('not selected');
            return snapshot;
          },
        }) as never,
      journal: () => journal,
      adapters: () =>
        ({
          jobAgentConnectionGeneration: () => {
            assertCurrent();
            return snapshot.connectionHash;
          },
          submit: () => {
            throw Error('Owner submit is forbidden');
          },
          submitJobAgentRead: async (root: string, principal: string, call: { intent: string; input: unknown }, admit: () => void) => {
            if (activeDispatch) throw Error('The facade admits one active association per principal');
            activeDispatch = true;
            admit();
            assert.equal(root, projectId);
            assert.match(principal, /^jobs:chat:answer$/);
            assert.deepEqual(call.input, snapshot.binding.input);
            const invocation = ++invokes;
            await new Promise<void>((done) => setImmediate(done));
            activeDispatch = false;
            return {
              key: `agent-operation-${invocation}`,
              seq: 1,
              state: 'succeeded',
              context: { project: project.projectId, source: 'agent', principalId: principal },
              output: page([vacancy('r1', 'direct')]),
              artifactIds: [],
              call,
            };
          },
        }) as never,
    });
    const catalog = await host.catalog(projectId);
    assert.equal(catalog.state, 'ready');
    assert.equal(invokes, 0);
    const preparedCatalog = await host.prepareCatalog(projectId);
    assert.equal(preparedCatalog.catalog.state, 'ready');
    allowed = false;
    assert.throws(preparedCatalog.assertCurrent);
    allowed = true;
    const originalCheckedAt = authority.qualification.checkedAt;
    authority.qualification.checkedAt = '2026-12-07T01:00:00.000Z';
    assert.throws(preparedCatalog.assertCurrent, 'A changed persisted proof cannot publish an earlier catalog');
    authority.qualification.checkedAt = originalCheckedAt;
    preparedCatalog.assertCurrent();
    gitCurrent = false;
    assert.throws(() => preparedCatalog.assertCurrent(true), 'Final publication must check Git association, not only physical directories');
    gitCurrent = true;
    const turns = new JobAgentTurns({ endpoint: () => 'http://127.0.0.1:1234/mcp/jobs', capture: (request) => host.capture(request) });
    const turn = await turns.begin({
      chatId: 'chat',
      answerId: 'answer',
      projectPath: projectId,
      assertCurrent,
      selection: {
        sources: [{ source: identity.source, optionId: 'option', receiptId: 'receipt', input }],
        collections: ['vacancy', 'rules'],
        includeText: false,
      },
    });
    const token = turn.env[JOB_AGENT_TOKEN_ENV];
    const read = (args: unknown) => turns.read(token, JSON.stringify(args));
    const first = await read({ action: 'list', collection: 'vacancy', limit: 1 });
    assert.ok(first.ok && 'rows' in first && first.next);
    assert.equal(Object.hasOwn(first.rows[0], 'text'), false);
    const exact = await read({ action: 'get', ref: first.rows[0].ref });
    assert.ok(exact.ok && 'rows' in exact && exact.rows[0].ref === first.rows[0].ref);
    const second = await read({ action: 'list', collection: 'vacancy', cursor: first.next, limit: 1 });
    assert.ok(second.ok && 'rows' in second && second.rows[0].ref !== first.rows[0].ref && second.next === null);
    assert.equal((await read({ action: 'list', collection: 'mail' })).ok, false);
    assert.deepEqual(await read({ action: 'get', ref: 'foreign-reference' }), { ok: false, code: 'forbidden' });
    const rules = await read({ action: 'list', collection: 'rules' });
    assert.ok(rules.ok && 'rows' in rules && rules.rows.length === 1 && rules.rows[0].kind === 'rules');
    assert.equal(rules.rows[0].ruleVersion, ruleVersion);
    const exactRule = await read({ action: 'get', ref: rules.rows[0].ref });
    assert.ok(exactRule.ok && 'rows' in exactRule && exactRule.rows[0].kind === 'rules');
    assert.equal(exactRule.rows[0].ruleVersion, ruleVersion);
    const note = JSON.parse(turn.instructions.slice(turn.instructions.indexOf('{'))) as { operations: { operationRef: string }[] };
    const args = { action: 'adapter-read', operationRef: note.operations[0].operationRef, intent: 'same-intent' };
    const [a, b, distinct] = await Promise.all([read(args), read(args), read({ ...args, intent: 'another-intent' })]);
    assert.ok(a.ok && 'operation' in a && a.operation.state === 'succeeded');
    assert.deepEqual(a, b);
    assert.ok(distinct.ok && 'operation' in distinct && distinct.operation.state === 'succeeded');
    assert.notEqual(a.operation.key, distinct.operation.key);
    assert.equal(invokes, 2, 'Same intent coalesces, distinct permitted intents each dispatch once');
    assert.deepEqual(counts(journal), before, 'Direct agent read never publishes/imports a page or checkpoint');
    const late = read({ action: 'get', ref: first.rows[0].ref });
    allowed = false;
    assert.deepEqual(await late, { ok: false, code: 'forbidden' });
    turns.close();
  });

test('agent retained capability selects exact streams/kinds, preserves historical versions and never collects or writes', () => {
  const other = { ...scope, accountId: 'other-account' };
  const { journal, claim } = fixture([scope, other]),
    f = setup(journal);
  f.service.commitPage(
    f.service.preparePage(context(claim)),
    page([
      vacancy(),
      { kind: 'mail', id: 'mail', revision: 'm1', fields: { title: 'Selected mail', text: 'Allowed text', direction: 'incoming' } },
      { kind: 'recruiter-message', id: 'recruiter', revision: 'h1', fields: { title: 'Selected recruiter' } },
      { kind: 'application', id: 'hidden-kind', revision: 'a1', fields: { title: 'Not granted' } },
    ]),
  );
  f.service.commitPage(f.service.preparePage(context(claim)), page([vacancy('r2')], 'watermark-2'));
  f.service.commitPage(
    f.service.preparePage(context(claim, { stageId: 'import-1', executionId: 'other-execution', job: { ...job, scope: other } })),
    page([{ ...vacancy('secret'), fields: { title: 'Other account', text: 'Must not leak' } }]),
  );
  const selection = {
    projectId,
    scopes: [
      { ...scope, kind: 'vacancy' as const },
      { ...scope, kind: 'mail' as const },
      { ...scope, kind: 'recruiter-message' as const },
    ],
  };
  const reader = createSqliteJobRetainedReader(dbOf(journal), selection, () => {}),
    before = counts(journal);
  selection.scopes[0].accountId = other.accountId;
  const current = reader.listCurrent();
  assert.equal(current.length, 3);
  assert.deepEqual(current.map((row) => [row.reference.kind, row.reference.version]).sort(), [
    ['mail', 'm1'],
    ['recruiter-message', 'h1'],
    ['vacancy', 'r2'],
  ]);
  const currentVacancy = current.find((row) => row.reference.kind === 'vacancy')!;
  assert.equal(reader.get({ ...currentVacancy.reference, version: 'r1' })?.fields.text, 'Real retained text r1');
  assert.equal(reader.get({ ...currentVacancy.reference, accountId: other.accountId }), null);
  assert.equal(reader.get({ ...currentVacancy.reference, id: 'mail' }), null);
  assert.equal(reader.get({ ...currentVacancy.reference, version: 'missing' }), null);
  assert.ok(Object.isFrozen(current) && Object.isFrozen(current[0].reference) && Object.isFrozen(current[0].fields));
  assert.equal(f.calls.length, 0);
  assert.deepEqual(counts(journal), before);
});

test('agent retained reads require paired receipts and strict current authority at publication', () => {
  const { journal, claim } = fixture(),
    f = setup(journal);
  f.service.commitPage(f.service.preparePage(context(claim)), page([vacancy()]));
  const selection = { projectId, scopes: [{ ...scope, kind: 'vacancy' as const }] };
  let allowed = true;
  const reader = createSqliteJobRetainedReader(dbOf(journal), selection, () => {
    if (!allowed) throw new Error('revoked');
  });
  const reference = reader.listCurrent()[0].reference;
  allowed = false;
  assert.throws(() => reader.get(reference), /AUTHORITY/);
  allowed = true;
  for (const guard of [() => false, () => Promise.reject(new Error('untrusted async authority'))])
    assert.throws(() => createSqliteJobRetainedReader(dbOf(journal), selection, guard as unknown as () => void), /AUTHORITY/);
  dbOf(journal).prepare('DELETE FROM graph_page_receipts WHERE run_id=?').run(claim.runId);
  const before = counts(journal);
  assert.throws(() => reader.listCurrent(), /RECEIPT/);
  assert.deepEqual(counts(journal), before);
});

test('agent retained SQL transfers only unique granted bodies for current and exact historical reads', () => {
  const { journal, claim } = fixture(),
    f = setup(journal),
    bound = context(claim);
  f.service.commitPage(f.service.preparePage(bound), page([vacancy('old')], 'history-watermark'));
  const items: Item[] = [vacancy(), { kind: 'mail', id: 'excluded-mail', revision: 'm1', fields: { text: 'OUT_OF_GRANT_BODY' } }];
  for (const cursor of ['first', 'second']) f.service.commitPage(f.service.preparePage(bound), page(items, cursor));
  const db = dbOf(journal),
    observed = observeRetainedReads(db);
  db.exec('PRAGMA query_only=ON');
  const before = db.prepare('SELECT total_changes() AS n').get()!.n;
  const reader = createSqliteJobRetainedReader(observed.db, { projectId, scopes: [{ ...scope, kind: 'vacancy' }] }, () => {});
  const selected = reader.listCurrent();
  assert.equal(selected.length, 1);
  assert.equal(
    observed.batches.reduce((count, batch) => count + batch.bodies, 0),
    1,
  );
  assert.deepEqual(
    observed.batches.flatMap((batch) => batch.kinds),
    ['vacancy'],
  );
  const reference = selected[0].reference;
  for (const version of ['r1', 'old']) {
    observed.batches.length = 0;
    assert.equal(reader.get({ ...reference, version })?.reference.version, version);
    assert.equal(
      observed.batches.reduce((count, batch) => count + batch.bodies, 0),
      1,
    );
    assert.deepEqual(
      observed.batches.flatMap((batch) => batch.kinds),
      ['vacancy'],
    );
  }
  assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, before);
  assert.equal(f.calls.length, 0);
});

test('agent retained body phase rechecks receipt/head and authority after metadata without returning stale or invalid bodies', () => {
  for (const change of ['receipt', 'head', 'new-id', 'authority']) {
    const { journal, claim } = fixture(),
      f = setup(journal),
      bound = context(claim);
    for (const cursor of ['first', 'second']) f.service.commitPage(f.service.preparePage(bound), page([vacancy()], cursor));
    const db = dbOf(journal);
    let active = true,
      injected = false;
    const observed = observeRetainedReads(db, (bodyQuery) => {
      if (bodyQuery || injected) return;
      injected = true;
      if (change === 'receipt')
        db.prepare('DELETE FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=2').run(claim.runId, 'execution');
      else if (change === 'head') f.service.commitPage(f.service.preparePage(bound), page([vacancy('new')], 'new-head'));
      else if (change === 'new-id') f.service.commitPage(f.service.preparePage(bound), page([vacancy('r1', 'new-id')], 'new-id'));
      else active = false;
    });
    const reader = createSqliteJobRetainedReader(observed.db, { projectId, scopes: [{ ...scope, kind: 'vacancy' }] }, () => {
      if (!active) throw new Error('revoked');
    });
    assert.throws(() => reader.listCurrent(), /RECEIPT|STALE|AUTHORITY/);
    assert.equal(
      observed.batches.reduce((count, batch) => count + batch.bodies, 0),
      change === 'new-id' ? 1 : 0,
    );
    assert.equal(injected, true);
  }
});

test('agent retained metadata refuses every corrupt paired admission or pinned scope before loading any body', () => {
  for (const corrupt of ['job-receipt', 'graph-digest', 'scope-extra', 'scope-type', 'scope-json', 'project', 'stream', 'pass']) {
    const { journal, claim } = fixture(),
      f = setup(journal),
      bound = context(claim);
    for (const cursor of ['first', 'second']) f.service.commitPage(f.service.preparePage(bound), page([vacancy()], cursor));
    const db = dbOf(journal);
    // Fixture-only historical corruption, including rows that normal FK-protected writers cannot create.
    db.exec('PRAGMA foreign_keys=OFF');
    if (corrupt === 'job-receipt') {
      db.prepare('DELETE FROM job_batch_receipts WHERE run_id=? AND execution_id=? AND page_no=2').run(claim.runId, 'execution');
    } else if (corrupt === 'graph-digest') {
      db.prepare('UPDATE graph_page_receipts SET receipt_digest=? WHERE run_id=? AND execution_id=? AND page_no=2').run(
        'bad',
        claim.runId,
        'execution',
      );
    } else if (corrupt.startsWith('scope-')) {
      const value =
        corrupt === 'scope-extra'
          ? JSON.stringify({ ...scope, extra: true })
          : corrupt === 'scope-type'
            ? JSON.stringify({ ...scope, accountId: 7 })
            : '{invalid';
      db.prepare('UPDATE job_passes SET scope_json=? WHERE run_id=? AND execution_id=?').run(value, claim.runId, 'execution');
    } else {
      const column = corrupt === 'pass' ? 'pass_id' : corrupt;
      db.prepare(`UPDATE job_passes SET ${column}=? WHERE run_id=? AND execution_id=?`).run('other', claim.runId, 'execution');
    }
    db.exec('PRAGMA foreign_keys=ON');
    const observed = observeRetainedReads(db);
    const reader = createSqliteJobRetainedReader(observed.db, { projectId, scopes: [{ ...scope, kind: 'vacancy' }] }, () => {});
    db.exec('PRAGMA query_only=ON');
    const before = db.prepare('SELECT total_changes() AS n').get()!.n;
    assert.throws(() => reader.listCurrent(), /RECEIPT/);
    assert.throws(() => reader.get({ ...scope, kind: 'vacancy', id: 'vacancy', version: 'r1' }), /RECEIPT/);
    assert.equal(
      observed.batches.reduce((count, batch) => count + batch.bodies, 0),
      0,
    );
    assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, before);
  }
});

test('agent retained receipt digests require both 64 characters and 64 bytes, rejecting NUL before any body', () => {
  const { journal, claim } = fixture(),
    f = setup(journal),
    bound = context(claim);
  for (const cursor of ['first', 'second']) f.service.commitPage(f.service.preparePage(bound), page([vacancy()], cursor));
  const db = dbOf(journal),
    observed = observeRetainedReads(db);
  const reader = createSqliteJobRetainedReader(observed.db, { projectId, scopes: [{ ...scope, kind: 'vacancy' }] }, () => {});
  const reference = { ...scope, kind: 'vacancy' as const, id: 'vacancy', version: 'r1' };
  db.exec('PRAGMA query_only=ON');
  assert.equal(reader.listCurrent().length, 1);
  assert.equal(reader.get(reference)?.reference.version, 'r1');
  for (const [table, column] of [
    ['job_batch_receipts', 'batch_digest'],
    ['graph_page_receipts', 'receipt_digest'],
  ]) {
    const where = 'WHERE run_id=? AND execution_id=? AND page_no=2';
    const good = db.prepare(`SELECT ${column} AS digest FROM ${table} ${where}`).get(claim.runId, 'execution')!.digest;
    assert.equal(typeof good, 'string');
    assert.match(String(good), /^[a-f0-9]{64}$/);
    for (const corrupt of [`${good}\u0000`, `${String(good).slice(0, 63)}\u0000`]) {
      db.exec('PRAGMA query_only=OFF');
      db.prepare(`UPDATE ${table} SET ${column}=? ${where}`).run(corrupt, claim.runId, 'execution');
      db.exec('PRAGMA query_only=ON');
      observed.batches.length = 0;
      const before = db.prepare('SELECT total_changes() AS n').get()!.n;
      assert.throws(() => reader.listCurrent(), /RECEIPT/);
      assert.throws(() => reader.get(reference), /RECEIPT/);
      assert.equal(
        observed.batches.reduce((count, batch) => count + batch.bodies, 0),
        0,
      );
      assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, before);
    }
    db.exec('PRAGMA query_only=OFF');
    db.prepare(`UPDATE ${table} SET ${column}=? ${where}`).run(good, claim.runId, 'execution');
    db.exec('PRAGMA query_only=ON');
    assert.equal(reader.listCurrent().length, 1);
    assert.equal(reader.get(reference)?.reference.version, 'r1');
  }
  assert.equal(f.calls.length, 0);
});

test('agent retained unique vacancy limit ignores repeated admissions and neighboring mail bodies, while retaining historical scope', () => {
  const other = { ...scope, accountId: 'other-account' };
  const otherStream = { ...scope, streamId: 'other-stream' };
  const { journal, claim } = fixture([scope, other, otherStream]);
  const f = setup(journal);
  const bound = context(claim);
  f.service.commitPage(f.service.preparePage(bound), page([vacancy('historical')], 'history-watermark'));
  const repeated: Item[] = [
    vacancy(),
    ...Array.from({ length: 100 }, (_, index): Item => ({
      kind: 'mail',
      id: `neighbor-mail-${index}`,
      revision: 'same',
      fields: { title: `OUT_OF_GRANT_MAIL_${index}` },
    })),
  ];
  for (let index = 0; index < 100; index++) f.service.commitPage(f.service.preparePage(bound), page(repeated, `repeat-watermark-${index}`));
  for (const [index, neighboring] of [other, otherStream].entries()) {
    const neighbor = context(claim, {
      stageId: `import-${index + 1}`,
      executionId: `neighbor-${index}`,
      job: { ...job, scope: neighboring },
    });
    f.service.commitPage(f.service.preparePage(neighbor), page([{ ...vacancy(), fields: { title: 'OUT_OF_GRANT_VACANCY' } }]));
  }
  const db = dbOf(journal);
  const reader = createSqliteJobRetainedReader(db, { projectId, scopes: [{ ...scope, kind: 'vacancy' }] }, () => {});
  const reference = { ...scope, kind: 'vacancy' as const, id: 'vacancy', version: 'r1' };
  db.exec('PRAGMA query_only=ON');
  const before = db.prepare('SELECT total_changes() AS n').get()!.n;
  const selected = reader.listCurrent();
  assert.equal(selected.length, 1);
  assert.equal(selected[0].fields.text, 'Real retained text r1');
  assert.equal(reader.get(reference)?.fields.text, 'Real retained text r1');
  assert.equal(reader.get({ ...reference, version: 'historical' })?.fields.text, 'Real retained text historical');
  assert.equal(JSON.stringify(selected).includes('OUT_OF_GRANT'), false);
  for (const changed of [{ accountId: other.accountId }, { streamId: otherStream.streamId }, { kind: 'mail' as const }])
    assert.equal(reader.get({ ...reference, ...changed }), null);
  assert.deepEqual(
    createSqliteJobRetainedReader(db, { projectId: 'D:/another-project', scopes: [{ ...scope, kind: 'vacancy' }] }, () => {}).listCurrent(),
    [],
  );
  assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, before);
  assert.equal(f.calls.length, 0);
  db.exec('PRAGMA query_only=OFF');
  // Every duplicate admission still needs its own paired receipt; dedup is not an excuse to skip the last observation.
  db.prepare('DELETE FROM graph_page_receipts WHERE run_id=? AND execution_id=? AND page_no=?').run(claim.runId, 'execution', 101);
  db.exec('PRAGMA query_only=ON');
  assert.throws(() => reader.listCurrent(), /RECEIPT/);
  assert.throws(() => reader.get(reference), /RECEIPT/);
});

test('agent retained proof arrays close every nested level, preserve cross-scope references and reject invalid historical content read-only', () => {
  const { journal, claim } = fixture();
  const f = setup(journal);
  const targetScope = { projectId, sourceId: 'neighbor-source', accountId: 'neighbor-account', streamId: 'neighbor-stream' };
  const canonicalProof = { kind: 'source-reference', evidenceId: 'proof', target: { id: 'target', scope: targetScope } };
  const extended = {
    ...canonicalProof,
    hiddenProof: 'HOST_ONLY_SENTINEL',
    target: {
      ...canonicalProof.target,
      hiddenTarget: 'HOST_ONLY_SENTINEL',
      scope: { ...targetScope, hiddenScope: 'HOST_ONLY_SENTINEL' },
    },
  };
  const candidate = { ...canonicalProof, kind: 'thread-hint', evidenceId: 'hint', target: { ...canonicalProof.target, id: 'a-target' } };
  const prepared = f.service.preparePage(context(claim));
  // The generic writer keeps historical raw nested properties; the stricter source normalizer is not used here.
  journal.pages.commitJobPage(claim, 'execution', prepared.pageNo, prepared.passId, prepared.previous, {
    stream,
    seq: prepared.pageNo - 1,
    items: [
      {
        kind: 'mail',
        id: 'historical-mail',
        revision: 'v1',
        fields: {
          title: 'Selected mail',
          direction: 'incoming',
          confirmed: [extended, canonicalProof],
          candidates: [extended, candidate, canonicalProof],
        },
      },
    ],
    next: 'mail-watermark',
    coverage: 'partial',
  });
  const db = dbOf(journal);
  const reference = { ...scope, kind: 'mail' as const, id: 'historical-mail', version: 'v1' };
  const reader = createSqliteJobRetainedReader(db, { projectId, scopes: [{ ...scope, kind: 'mail' }] }, () => {});
  db.exec('PRAGMA query_only=ON');
  const before = db.prepare('SELECT total_changes() AS n').get()!.n;
  const current = reader.listCurrent();
  assert.equal(current.length, 1);
  assert.deepEqual(current[0].fields.confirmed, [canonicalProof]);
  assert.deepEqual(current[0].fields.candidates, [candidate, canonicalProof]);
  assert.deepEqual(reader.get(reference), current[0]);
  assert.equal(JSON.stringify(current).includes('HOST_ONLY_SENTINEL'), false);
  assert.ok(Object.isFrozen(current[0].fields.confirmed));
  const projected = current[0].fields.confirmed as unknown as (typeof canonicalProof)[];
  assert.ok(Object.isFrozen(projected[0]) && Object.isFrozen(projected[0].target) && Object.isFrozen(projected[0].target.scope));
  assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, before);
  assert.equal(f.calls.length, 0);
  db.exec('PRAGMA query_only=OFF');
  const row = db.prepare('SELECT value_json FROM records WHERE record_id=?').get(reference.id)!;
  const original = JSON.parse(String(row.value_json));
  for (const field of ['confirmed', 'candidates']) {
    const invalid = [
      null,
      1,
      [],
      { ...canonicalProof, kind: 'invented' },
      { ...canonicalProof, evidenceId: '' },
      { ...canonicalProof, target: { ...canonicalProof.target, id: '' } },
      { ...canonicalProof, target: { ...canonicalProof.target, scope: { ...targetScope, projectId: 'D:/foreign-project' } } },
      { ...canonicalProof, target: { ...canonicalProof.target, scope: { ...targetScope, accountId: 7 } } },
      ...(field === 'confirmed' ? [candidate] : []),
    ];
    for (const proof of invalid) {
      db.exec('PRAGMA query_only=OFF');
      db.prepare('UPDATE records SET value_json=? WHERE record_id=?').run(JSON.stringify({ ...original, [field]: [proof] }), reference.id);
      db.exec('PRAGMA query_only=ON');
      const changes = db.prepare('SELECT total_changes() AS n').get()!.n;
      assert.throws(() => reader.listCurrent(), /CONTENT_INVALID/);
      assert.throws(() => reader.get(reference), /CONTENT_INVALID/);
      assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, changes);
    }
  }
});

test('agent retained response still bounds unique granted records at ten thousand', () => {
  const { journal, claim } = fixture();
  const f = setup(journal),
    bound = context(claim);
  for (let batch = 0; batch < 2; batch++) {
    const items: Item[] = Array.from({ length: 5000 }, (_, index) => ({
      kind: 'mail',
      id: `bounded-${batch * 5000 + index}`,
      revision: 'v1',
      fields: {},
    }));
    f.service.commitPage(f.service.preparePage(bound), page(items, `bounded-watermark-${batch}`));
  }
  const db = dbOf(journal);
  const observed = observeRetainedReads(db);
  const reader = createSqliteJobRetainedReader(observed.db, { projectId, scopes: [{ ...scope, kind: 'mail' }] }, () => {});
  db.exec('PRAGMA query_only=ON');
  assert.equal(reader.listCurrent().length, 10000);
  db.exec('PRAGMA query_only=OFF');
  f.service.commitPage(
    f.service.preparePage(bound),
    page([{ kind: 'mail', id: 'one-more', revision: 'v1', fields: {} }], 'one-more-watermark'),
  );
  db.exec('PRAGMA query_only=ON');
  const before = db.prepare('SELECT total_changes() AS n').get()!.n;
  observed.batches.length = 0;
  assert.throws(() => reader.listCurrent(), /SELECTION_TOO_LARGE/);
  assert.equal(
    observed.batches.reduce((count, batch) => count + batch.bodies, 0),
    0,
    'unique cap must fail before loading bodies',
  );
  assert.ok(observed.batches.every((batch) => batch.rows <= 10001));
  assert.equal(reader.get({ ...scope, kind: 'mail', id: 'bounded-0', version: 'v1' })?.reference.id, 'bounded-0');
  assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, before);
  assert.equal(f.calls.length, 0);
});

test('agent retained publication rechecks authority after actual SQLite reads; an empty selection reads nothing', () => {
  const { journal, claim } = fixture(),
    f = setup(journal);
  f.service.commitPage(f.service.preparePage(context(claim)), page([vacancy()]));
  let allowed = true,
    reads = 0;
  const wrapped: Pick<DatabaseSync, 'prepare'> = {
    prepare(sql) {
      const statement = dbOf(journal).prepare(sql);
      return new Proxy(statement, {
        get(target, key) {
          if (key === 'all')
            return (...args: Parameters<typeof target.all>) => {
              const rows = target.all(...args);
              reads++;
              allowed = false;
              return rows;
            };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
  const selection = { projectId, scopes: [{ ...scope, kind: 'vacancy' as const }] };
  const reader = createSqliteJobRetainedReader(wrapped, selection, () => {
    if (!allowed) throw new Error('revoked during store read');
  });
  assert.throws(() => reader.listCurrent(), /AUTHORITY/);
  assert.equal(reads, 1);
  const empty = createSqliteJobRetainedReader(
    {
      prepare() {
        throw new Error('empty scope must not query');
      },
    },
    { projectId, scopes: [] },
    () => {},
  );
  assert.deepEqual(empty.listCurrent(), []);
  assert.equal(empty.get({ ...scope, kind: 'vacancy', id: 'vacancy', version: 'r1' }), null);
});

test('two pages update one identity, attach one message, retain old version; exact replay has the same receipt', async () => {
  const { journal, claim } = fixture();
  const first = page([vacancy()]);
  const second = page([vacancy('r2'), message()], 'watermark-2');
  const f = setup(journal, [first, second, page([], null)]);
  const prepared = f.service.preparePage(context(claim));
  assert.deepEqual(prepared, { passId: prepared.passId, pageNo: 1, previous: null });
  const receipt = await f.service.collectPage(prepared);
  const before = counts(journal);
  const replay = f.service.commitPage(prepared, first);
  assert.deepEqual(replay, { ...receipt, state: 'replay' });
  assert.deepEqual(counts(journal), before);
  const next = f.service.preparePage(context(claim));
  assert.equal(next.pageNo, 2);
  assert.equal(next.previous, 'watermark-1');
  await f.service.collectPage(next);
  const queue = journal.pages.readJobQueue(projectId);
  assert.equal(queue.cards.length, 1);
  assert.equal(queue.cards[0].version, 'r2');
  assert.equal(queue.cards[0].status, 'new');
  assert.equal(queue.cards[0].messages.length, 1);
  const callCount = f.calls.length;
  const current = await f.service.listVacancies(projectId);
  assert.equal(current.length, 1);
  assert.equal(current[0].text, 'Real retained text r2');
  assert.deepEqual(Object.keys(current[0]).sort(), ['company', 'employment', 'location', 'reference', 'text', 'title']);
  const old = await f.service.getVacancy(projectId, { ...current[0].reference, version: 'r1' });
  assert.equal(old.text, 'Real retained text r1');
  assert.equal(f.calls.length, callCount, 'list/get must not collect or invoke adapters');
  await assert.rejects(f.service.getVacancy('D:/other-project', old.reference), /unavailable/);
  await assert.rejects(f.service.getVacancy(projectId, { ...old.reference, version: 'absent' }), /unavailable/);
  await assert.rejects(f.service.getVacancy(projectId, { ...old.reference, id: 'message' }), /unavailable/);
  const terminal = await f.service.collectPage(f.service.preparePage(context(claim)));
  assert.equal(terminal.passTerminated, true);
  assert.equal(terminal.confirmedFullSync, 'unknown');
  assert.equal(counts(journal).cursor, 'watermark-2', 'terminal null retains the previously saved watermark');
  assert.throws(() => f.service.preparePage(context(claim)), /terminated/);
  assert.deepEqual(
    f.calls.map(({ cursor }) => cursor),
    [null, 'watermark-1', 'watermark-2'],
  );
  assert.deepEqual(f.calls[0].filters, { location: ['Remote'], employment: 'full-time' });
});

test('restart and reviewed claim adoption resume the existing saved page position', async () => {
  const { journal, claim, dir } = fixture();
  const f = setup(journal, [page([vacancy()])]);
  await f.service.collectPage(f.service.preparePage(context(claim)));
  journal.close();
  const reopened = new SqliteBackgroundJournal(dir);
  journals.push(reopened);
  const adopted = reopened.bindings.adoptAfterReview(claim);
  const resumed = setup(reopened, [page([vacancy('r2')], 'watermark-2')]);
  const prepared = resumed.service.preparePage(context(adopted));
  assert.equal(prepared.pageNo, 2);
  assert.equal(prepared.previous, 'watermark-1');
  await resumed.service.collectPage(prepared);
  assert.equal((await resumed.service.listVacancies(projectId))[0].reference.version, 'r2');
  assert.equal(
    (await resumed.service.getVacancy(projectId, { sourceId: scope.sourceId, accountId: scope.accountId, id: 'vacancy', version: 'r1' }))
      .text,
    'Real retained text r1',
  );
  assert.deepEqual(
    resumed.calls.map(({ cursor }) => cursor),
    ['watermark-1'],
  );
});

test('recovery rehydrates the exact committed page from paired receipts after restart, without recollection', async () => {
  const { journal, claim, dir } = fixture();
  const first = page([vacancy()]);
  const f = setup(journal);
  const receipt = f.service.commitPage(f.service.preparePage(context(claim)), first);
  f.service.commitPage(f.service.preparePage(context(claim)), page([], null));
  journal.close();
  const reopened = new SqliteBackgroundJournal(dir);
  journals.push(reopened);
  const adopted = reopened.bindings.adoptAfterReview(claim);
  const restored = setup(reopened);
  const before = counts(reopened);
  const exact = restored.service.preparePage(context(adopted), 1);
  assert.equal(exact.previous, null);
  assert.deepEqual(restored.service.commitPage(exact, first), { ...receipt, state: 'replay' });
  assert.throws(() => restored.service.commitPage(exact, page([vacancy('r2')])), /replay conflicts/);
  assert.throws(() => restored.service.preparePage(context(adopted), 99), /exact receipt|checkpoint/);
  assert.equal(restored.calls.length, 0);
  assert.deepEqual(counts(reopened), before);
});

test('schema/authority injection, cursor stalling, and an unsaved final watermark do not advance the journal', async () => {
  const { journal, claim } = fixture();
  const f = setup(journal);
  const prepared = f.service.preparePage(context(claim));
  const before = counts(journal);
  const invalid = [
    { ...page([vacancy()]), stream: 'provider-owned' },
    { ...page([vacancy()]), seq: 100 },
    { ...page([vacancy()]), provider: 'untrusted' },
    page([vacancy()], null),
    page([{ ...vacancy(), fields: { title: 99 } }]),
    page([{ ...vacancy(), fields: { ...vacancy().fields, secret: 'must not retain' } }]),
    page([{ ...vacancy(), fields: { ...vacancy().fields, kind: 'mail' } }]),
    page([vacancy(), vacancy('r2')]),
    page([vacancy()], ''),
    { items: [], next: 'x', coverage: 'definitely-everything' },
  ];
  for (const response of invalid) {
    assert.throws(() => f.service.commitPage(prepared, response));
    assert.deepEqual(counts(journal), before);
  }
  f.service.commitPage(prepared, page([vacancy()]));
  const second = f.service.preparePage(context(claim));
  const after = counts(journal);
  assert.throws(() => f.service.commitPage(second, page([], 'watermark-1')), /advance/);
  assert.deepEqual(counts(journal), after);
});

test('source references need permitted-source proof; cross-project and fabricated evidence remain unadmitted', () => {
  const { journal, claim } = fixture();
  const f = setup(journal);
  const prepared = f.service.preparePage(context(claim));
  const before = counts(journal);
  for (const [proofProject, evidenceId] of [
    [projectId, 'invented'],
    ['D:/other-project', 'fixture-source-proof'],
  ]) {
    const item = message();
    const response = page([
      {
        ...item,
        fields: {
          ...item.fields,
          confirmed: [{ kind: 'source-reference', evidenceId, target: { scope: { projectId: proofProject, ...scope }, id: 'vacancy' } }],
        },
      },
    ]);
    assert.throws(() => f.service.commitPage(prepared, response), /permitted-source|different project/);
    assert.deepEqual(counts(journal), before);
  }
});

test('unavailable/revoked source, stale claim, forged handles, and foreign scope cannot advance a page', async () => {
  const { journal, claim } = fixture();
  const f = setup(journal);
  const prepared = f.service.preparePage(context(claim));
  const before = counts(journal);
  await assert.rejects(f.service.collectPage(prepared), /unavailable/);
  assert.deepEqual(counts(journal), before);
  assert.throws(() => f.service.commitPage({ ...prepared }, page([vacancy()])), /Core owner/);
  f.revoke();
  assert.throws(() => f.service.commitPage(prepared, page([vacancy()])), /revoked/);
  assert.deepEqual(counts(journal), before);
  const current = setup(journal);
  assert.throws(() => current.service.preparePage(context({ ...claim, generation: 'stale' })), /claim|generation/i);
  assert.throws(() => current.service.preparePage(context(claim, { job: { ...job, projectId: 'D:/other-project' } })), /project/i);
  assert.throws(
    () => current.service.preparePage(context(claim, { job: { ...job, scope: { ...scope, accountId: 'other' } } })),
    /registered/i,
  );
  assert.deepEqual(counts(journal), before);
  assert.equal(current.calls.length, 0);
});

test('a provider returning after claim adoption cannot commit its stale issued page', async () => {
  const { journal, claim, dir } = fixture();
  let active = journal;
  let reads = 0;
  const service = new JobSearchSourcesService(
    {
      openJobPass: (...args) => active.pages.openJobPass(...args),
      commitJobPage: (...args) => active.pages.commitJobPage(...args),
    },
    createSqliteJobVacancyReader(dbOf(journal)),
    {
      assertReadable() {},
      position: createSqliteJobSourcePositionReader(dbOf(journal)),
      readState: (bound, prepared) => createSqliteJobSourceReadGuard(dbOf(active))(bound, prepared),
      assertIssuedPage() {},
      assertCompletedPage() {},
      async readPage() {
        reads++;
        return page([vacancy()]);
      },
      verifyReference() {
        return false;
      },
    },
  );
  const prepared = service.preparePage(context(claim));
  journal.close();
  const reopened = new SqliteBackgroundJournal(dir);
  journals.push(reopened);
  reopened.bindings.adoptAfterReview(claim);
  active = reopened;
  const before = counts(reopened);
  await assert.rejects(service.collectPage(prepared), /claim|generation/i);
  assert.equal(reads, 0, 'adopted stale ownership must fail before invoking the source');
  assert.deepEqual(counts(reopened), before);
  assert.equal(prepared.previous, null);
});

test('generic records that look like vacancies stay invisible without positive job admission', async () => {
  const { journal, claim } = fixture();
  const opened = journal.pages.openPass(claim, 'generic', stream);
  journal.pages.commitPage(claim, 'generic', 1, stream, opened.passId, null, {
    records: [
      { id: 'vacancy', version: 'r1', value: { kind: 'vacancy', title: 'Generic', text: 'Not admitted', confirmed: [], candidates: [] } },
    ],
    nextCursor: 'generic-watermark',
    done: false,
  });
  const f = setup(journal);
  assert.deepEqual(await f.service.listVacancies(projectId), []);
  await assert.rejects(
    f.service.getVacancy(projectId, { sourceId: scope.sourceId, accountId: scope.accountId, id: 'vacancy', version: 'r1' }),
    /unavailable/,
  );
  assert.equal(f.calls.length, 0);
  assert.throws(() => f.service.preparePage(context(claim)), /generic import pass/);
});

test('an abbreviated vacancy ref ambiguous between admitted streams fails instead of selecting a row', async () => {
  const secondScope = { ...scope, streamId: 'other-jobs' };
  const { journal, claim } = fixture([scope, secondScope]);
  const f = setup(journal);
  f.service.commitPage(f.service.preparePage(context(claim)), page([vacancy()]));
  f.service.commitPage(
    f.service.preparePage(context(claim, { stageId: 'import-1', executionId: 'second', job: { ...job, scope: secondScope } })),
    page([vacancy()]),
  );
  const before = counts(journal);
  await assert.rejects(f.service.listVacancies(projectId), /ambiguous/);
  await assert.rejects(
    f.service.getVacancy(projectId, { sourceId: scope.sourceId, accountId: scope.accountId, id: 'vacancy', version: 'r1' }),
    /ambiguous/,
  );
  assert.deepEqual(counts(journal), before);
  assert.equal(f.calls.length, 0);
});

test('legacy unknown strings remain unknown and receipt/full-scope mismatches are rejected', async () => {
  const { journal, claim } = fixture();
  const f = setup(journal);
  f.service.commitPage(
    f.service.preparePage(context(claim)),
    page([{ kind: 'vacancy', id: 'legacy', revision: 'r1', fields: { title: 'Legacy' } }]),
  );
  const retained = (await f.service.listVacancies(projectId))[0];
  assert.equal(retained.text, '');
  assert.equal(retained.employment, '');
  dbOf(journal)
    .prepare('UPDATE job_passes SET scope_json=?')
    .run(JSON.stringify({ ...scope, streamId: 'forged' }));
  await assert.rejects(f.service.listVacancies(projectId), /pinned stream/);
  await assert.rejects(f.service.getVacancy(projectId, retained.reference), /pinned stream/);
});

test('a record loses visibility when its positive receipt no longer matches the admitted pass', async () => {
  const { journal, claim } = fixture();
  const f = setup(journal);
  f.service.commitPage(f.service.preparePage(context(claim)), page([vacancy()]));
  const reference = (await f.service.listVacancies(projectId))[0].reference;
  dbOf(journal).prepare('UPDATE job_batch_receipts SET pass_id=?').run('unrelated-pass');
  const before = counts(journal);
  assert.deepEqual(await f.service.listVacancies(projectId), []);
  await assert.rejects(f.service.getVacancy(projectId, reference), /unavailable/);
  assert.deepEqual(counts(journal), before);
});

test('private prepared snapshots retain confirmed filters and scope across caller mutation', async () => {
  const { journal, claim } = fixture();
  const f = setup(journal, [page([vacancy()])]);
  const input = structuredClone(context(claim));
  const prepared = f.service.preparePage(input);
  (input.job.scope as { accountId: string }).accountId = 'mutated';
  // Mutate the caller's object deliberately; prepared input was copied before issuance.
  (input.filters as Record<string, unknown>).location = ['Elsewhere'];
  await f.service.collectPage(prepared);
  assert.equal(f.calls[0].context.job.scope.accountId, scope.accountId);
  assert.deepEqual(f.calls[0].filters, context(claim).filters);
});

test('a registered read-only 05 adapter feeds 02 receipts, filters programmatically, and repeats without duplicate work', async () => {
  const { journal, claim, dir } = fixture();
  const connectionId = 'c233b406-c8ee-4f2e-8e5e-2b18c207166a';
  const store = new AdapterConnectionStore(dir);
  const registered: AdapterConnectionRecord = {
    version: 1,
    connectionId,
    project: projectId,
    packageId: scope.sourceId,
    revision: 'r1',
    digest: 'fixture-digest',
    manifestHash: 'fixture-manifest',
    runtimeHash: 'fixture-runtime',
    gitSha: 'a'.repeat(40),
    destination: 'synthetic-only',
    accountId: scope.accountId,
    config: {},
    configHash: 'fixture-config',
    operationsHash: 'fixture-operations',
    epoch: 1,
    policyEpoch: 1,
    trustEpoch: 1,
    trusted: true,
    revoked: false,
    secretRefs: {},
    rights: [
      { connectionId, revision: 'r1', destination: 'synthetic-only', operation: 'search', capability: 'site.read', mode: 'automatic' },
    ],
  };
  store.create(registered);
  new AdapterPolicyStore(dir).write(projectId, { version: 1, epoch: 1, git: {}, trade: [] });
  const objectSchema: AdapterManifest['config'] = { type: 'object', properties: {}, required: [], additionalProperties: false };
  const manifest: AdapterManifest = {
    protocol: 1,
    id: scope.sourceId,
    version: '1.0.0',
    title: 'Registered synthetic read source',
    runtime: 'node',
    entry: 'fixture.cjs',
    files: ['fixture.cjs'],
    args: [],
    dependencies: [],
    secretNames: [],
    config: objectSchema,
    operations: [
      {
        id: 'search',
        title: 'Read one page',
        access: 'read',
        capability: 'site.read',
        input: {
          type: 'object',
          properties: { cursor: { type: 'string' }, location: { type: 'string' } },
          required: ['cursor', 'location'],
          additionalProperties: false,
        },
        output: { type: 'string' },
        secrets: { preflight: [], execute: [], status: [] },
        timeoutMs: 1000,
        retry: { intervalMs: 0, limit: 0 },
        status: false,
        events: [],
        idempotency: 'none',
        cancelOperation: null,
        artifacts: [],
      },
    ],
  };
  const preview: AdapterPreview = {
    manifest,
    directory: dir,
    dataDir: dir,
    runtimePath: process.execPath,
    fileHashes: [],
    runtimeHash: 'fixture-runtime',
    digest: registered.digest,
  };
  const assertRegistered = (bound: JobSourceContext) => {
    const current = store.read(connectionId);
    if (
      current.project !== bound.job.projectId ||
      current.accountId !== bound.job.scope.accountId ||
      current.revoked ||
      !current.trusted ||
      current.rights[0].mode !== 'automatic'
    )
      throw new Error('Registered read operation revoked or outside scope');
    return current;
  };
  const connection = (): AdapterServiceConnection => {
    const current = store.read(connectionId);
    return {
      preview,
      revision: current.revision,
      destination: current.destination,
      config: current.config,
      digest: current.digest,
      epoch: String(current.epoch),
      rights: current.rights,
      trusted: current.trusted,
      revoked: current.revoked,
      secrets: async () => ({}),
    };
  };
  let programReads = 0;
  const adapters = new AdapterService(dir, {
    authorizedHost: true,
    async resolve(ctx, binding) {
      assert.equal(ctx.project, projectId);
      assert.equal(binding.connectionId, connectionId);
      assert.equal(binding.operation, 'search');
      return connection();
    },
    authorizeSpawn(ctx, binding) {
      assert.equal(ctx.project, projectId);
      assert.equal(binding.operation, 'search');
      assert.equal(store.read(connectionId).revoked, false);
    },
    // Transport is injected: this is a registered coordinator integration test,
    // not qualification of an executable, OS owner, GUI, scheduler, or live source.
    async invoke(_preview, request, _group, _notice, beforeSpawn) {
      beforeSpawn();
      assert.equal(request.operation, 'search', 'the fixture has no sending operation');
      if (request.method === 'preflight')
        return {
          protocol: 1,
          method: 'preflight',
          key: request.key,
          operation: request.operation,
          state: 'ready',
          checked: ['config'],
          facts: { destination: 'synthetic-only', capability: 'site.read' },
        };
      assert.equal(request.method, 'execute');
      programReads++;
      const input = request.input as { cursor: string; location: string };
      const remote = vacancy();
      const onsite = { ...vacancy('r1', 'onsite'), fields: { ...vacancy().fields, location: 'Onsite' } };
      const result =
        input.cursor === '' ? page([remote, onsite].filter((item) => item.fields.location === input.location)) : page([], null);
      return {
        protocol: 1,
        method: 'execute',
        key: request.key,
        operation: request.operation,
        state: 'succeeded',
        output: JSON.stringify(result),
        artifacts: {},
      };
    },
  });
  const service = new JobSearchSourcesService(journal.pages, createSqliteJobVacancyReader(dbOf(journal)), {
    assertReadable: assertRegistered,
    position: createSqliteJobSourcePositionReader(dbOf(journal)),
    readState: createSqliteJobSourceReadGuard(dbOf(journal)),
    assertIssuedPage() {},
    assertCompletedPage() {},
    verifyReference() {
      return false;
    },
    async readPage(bound, request) {
      const current = assertRegistered(bound);
      const row = await adapters.submit(
        {
          project: bound.job.projectId,
          principalId: 'fixture-owner',
          source: 'schedule',
          runId: bound.claim.runId,
          stageId: bound.stageId,
          executionId: bound.executionId,
        },
        {
          connectionId,
          revision: current.revision,
          operation: 'search',
          intent: `${bound.executionId}:${request.cursor ?? 'start'}`,
          input: { cursor: request.cursor ?? '', location: (request.filters.location as string[])[0] },
        },
      );
      if (row.state !== 'succeeded' || typeof row.output !== 'string')
        throw new Error(`Synthetic adapter read failed: ${row.state}/${row.code}`);
      return JSON.parse(row.output) as unknown;
    },
  });
  try {
    await service.collectPage(service.preparePage(context(claim)));
    await service.collectPage(service.preparePage(context(claim)));
    const before = counts(journal);
    await service.collectPage(service.preparePage(context(claim, { executionId: 'repeat' })));
    assert.equal(programReads, 3);
    assert.equal((await service.listVacancies(projectId)).length, 1);
    assert.equal(journal.pages.readJobQueue(projectId).cards.length, 1);
    assert.equal(counts(journal).records, before.records);
    assert.equal(counts(journal).admissions, before.admissions);
    assert.equal(counts(journal).cursor, 'watermark-1');
    store.update(connectionId, 1, (record) => {
      record.revoked = true;
    });
    const after = counts(journal);
    assert.throws(() => service.preparePage(context(claim, { executionId: 'revoked' })), /revoked/);
    assert.deepEqual(counts(journal), after);
    assert.equal(programReads, 3);
  } finally {
    await adapters.close();
  }
});

test('R2 reviewer probe: failed read leaves one reservation and retry uses the same durable checkpoint', async () => {
  const { journal, claim } = fixture();
  const failed = setup(journal);
  const reserved = failed.service.preparePage(context(claim));
  await assert.rejects(failed.service.collectPage(reserved), /unavailable/);
  assert.deepEqual(counts(journal), { records: 0, receipts: 0, admissions: 0, cursor: null });
  for (const table of ['job_passes', 'import_passes', 'current_imports', 'streams'])
    assert.equal(dbOf(journal).prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 1);
  const resumed = setup(journal, [page([vacancy()])]);
  const next = resumed.service.preparePage(context(claim));
  assert.deepEqual(next, reserved);
  await resumed.service.collectPage(next);
  assert.equal(counts(journal).receipts, 1);
});

test('R2 reviewer probe: concurrent handles share one read; accepted and recovered pages are commit-only', async () => {
  const { journal, claim, dir } = fixture();
  const first = page([vacancy()]);
  const f = setup(journal, [first, first]);
  const one = f.service.preparePage(context(claim));
  const same = f.service.preparePage(context(claim));
  const [receipt, joined] = await Promise.all([f.service.collectPage(one), f.service.collectPage(same)]);
  assert.deepEqual(joined, receipt);
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.service.collectPage(one), /commit-only/);
  assert.equal(f.calls.length, 1);
  journal.close();
  const reopened = new SqliteBackgroundJournal(dir);
  journals.push(reopened);
  const adopted = reopened.bindings.adoptAfterReview(claim);
  const recovered = setup(reopened, [first]);
  const historical = recovered.service.preparePage(context(adopted), 1);
  const before = counts(reopened);
  assert.deepEqual(recovered.service.commitPage(historical, first), { ...receipt, state: 'replay' });
  await assert.rejects(recovered.service.collectPage(historical), /commit-only/);
  assert.equal(recovered.calls.length, 0);
  assert.deepEqual(counts(reopened), before);
});

test('R2 reviewer probe: SQLite claim phase/slot/pass ownership and graph issuance fail before source read', async () => {
  const { journal, claim } = fixture();
  let issued = false;
  let reads = 0;
  const service = new JobSearchSourcesService(journal.pages, createSqliteJobVacancyReader(dbOf(journal)), {
    assertReadable() {},
    position: createSqliteJobSourcePositionReader(dbOf(journal)),
    readState: createSqliteJobSourceReadGuard(dbOf(journal)),
    assertIssuedPage(bound, prepared) {
      assert.equal(bound.executionId, 'execution');
      assert.equal(prepared.pageNo, 1);
      assert.equal(prepared.previous, null);
      if (!issued) throw new Error('Exact graph command is reserved, stopped, or unknown');
    },
    assertCompletedPage() {},
    async readPage() {
      reads++;
      return page([vacancy()]);
    },
    verifyReference() {
      return false;
    },
  });
  const prepared = service.preparePage(context(claim));
  const before = counts(journal);
  await assert.rejects(service.collectPage(prepared), /reserved, stopped, or unknown/);
  issued = true;
  dbOf(journal).prepare("UPDATE claim_bindings SET state='claimed'").run();
  await assert.rejects(service.collectPage(prepared), /issued claim/);
  dbOf(journal).prepare("UPDATE claim_bindings SET state='issued'").run();
  dbOf(journal).prepare('UPDATE claims SET slot=slot+1').run();
  await assert.rejects(service.collectPage(prepared), /Stale background claim/);
  dbOf(journal).prepare('UPDATE claims SET slot=slot-1').run();
  dbOf(journal).prepare('UPDATE import_passes SET owner_generation=?').run('forged-owner');
  await assert.rejects(service.collectPage(prepared), /pass ownership/);
  dbOf(journal).prepare('UPDATE import_passes SET owner_generation=?').run(claim.generation);
  const saved = dbOf(journal).prepare('SELECT workflow_json FROM schedule_snapshots').get()?.workflow_json;
  assert.equal(typeof saved, 'string');
  dbOf(journal).prepare('UPDATE schedule_snapshots SET workflow_json=?').run('{}');
  await assert.rejects(service.collectPage(prepared), /verified bound claim/);
  dbOf(journal)
    .prepare('UPDATE schedule_snapshots SET workflow_json=?')
    .run(saved as string);
  assert.equal(reads, 0);
  assert.deepEqual(counts(journal), before);
  await service.collectPage(prepared);
  assert.equal(reads, 1);
});

test('R2 reviewer probe: source identity/version/scope bind every confirmed message proof', () => {
  const { journal, claim } = fixture();
  const f = setup(journal);
  const prepared = f.service.preparePage(context(claim));
  const before = counts(journal);
  const known = message();
  for (const changed of [
    { ...known, id: 'another-message' },
    { ...known, revision: 'r2' },
    { ...known, kind: 'mail' },
    {
      ...known,
      fields: {
        ...known.fields,
        confirmed: [
          {
            kind: 'source-reference',
            evidenceId: 'fixture-source-proof',
            target: { scope: { projectId, ...scope }, id: 'another-vacancy' },
          },
        ],
      },
    },
  ]) {
    assert.throws(() => f.service.commitPage(prepared, page([changed])), /this exact record/);
    assert.deepEqual(counts(journal), before);
  }
  assert.throws(() => f.service.commitPage(prepared, page([known, { ...known, id: 'reused-proof' }])), /this exact record/);
  assert.deepEqual(counts(journal), before);
  const seen: unknown[] = [];
  const inspected = new JobSearchSourcesService(journal.pages, createSqliteJobVacancyReader(dbOf(journal)), {
    assertReadable() {},
    position: createSqliteJobSourcePositionReader(dbOf(journal)),
    readState: createSqliteJobSourceReadGuard(dbOf(journal)),
    assertIssuedPage() {},
    assertCompletedPage() {},
    async readPage() {
      throw new Error('unused');
    },
    verifyReference(_context, source, proof) {
      seen.push({ source, proof });
      return false;
    },
  });
  assert.throws(() => inspected.commitPage(inspected.preparePage(context(claim)), page([known])), /this exact record/);
  assert.deepEqual(seen, [
    {
      source: { scope: { projectId, ...scope }, kind: 'recruiter-message', id: 'message', revision: 'r1' },
      proof: (known.fields.confirmed as unknown[])[0],
    },
  ]);
  assert.deepEqual(counts(journal), before);
  f.service.commitPage(prepared, page([vacancy(), known]));
  assert.equal(journal.pages.readJobQueue(projectId).cards[0].messages.length, 1);
});

test('R2 reviewer probe: proof, target and scope extensions cannot enter records/admissions/receipts', () => {
  const { journal, claim } = fixture();
  const f = setup(journal);
  const prepared = f.service.preparePage(context(claim));
  const before = counts(journal);
  const proof = { target: { scope: { projectId, ...scope }, id: 'vacancy' }, kind: 'source-reference', evidenceId: 'fixture-source-proof' };
  const extensions = [
    { ...proof, providerLabel: 'synthetic schema tracking' },
    { ...proof, target: { ...proof.target, providerLabel: 'synthetic schema tracking' } },
    { ...proof, target: { ...proof.target, scope: { ...proof.target.scope, providerLabel: 'synthetic schema tracking' } } },
  ];
  for (const field of ['confirmed', 'candidates']) {
    for (const extended of extensions) {
      assert.throws(
        () => f.service.commitPage(prepared, page([{ ...message(), fields: { direction: 'incoming', [field]: [extended] } }])),
        /unknown fields/,
      );
      assert.deepEqual(counts(journal), before);
    }
  }
  const accepted = f.service.commitPage(prepared, page([{ ...message(), fields: { direction: 'incoming', candidates: [proof] } }]));
  assert.equal(accepted.state, 'stored');
  assert.equal(dbOf(journal).prepare('SELECT count(*) AS n FROM records WHERE value_json LIKE ?').get('%synthetic schema tracking%')?.n, 0);
});

const cleanResult = (): RunResult => ({
  code: 0,
  signal: null,
  stdout: '',
  stderr: '',
  timedOut: false,
  killed: false,
  durationMs: 1,
  localStop: 'verified',
});
type SavedCompletion = {
  state: 'proved' | 'unknown' | 'issued';
  executionId: string;
  stageId: string;
  runId: string;
  scope: unknown;
  page: JobSourcePageHandle;
  digest: string;
  outcome: RunResult;
};
function completedOwner(journal: SqliteBackgroundJournal, read: () => Promise<unknown>, load: () => SavedCompletion | null) {
  let allowed = true;
  let completionChecks = 0;
  let reads = 0;
  const service = new JobSearchSourcesService(journal.pages, createSqliteJobVacancyReader(dbOf(journal)), {
    position: createSqliteJobSourcePositionReader(dbOf(journal)),
    readState: createSqliteJobSourceReadGuard(dbOf(journal)),
    assertReadable() {
      if (!allowed) throw new Error('Registered read operation revoked');
    },
    assertIssuedPage() {
      if (load()?.state !== 'issued') throw new Error('Exact graph command is not issued');
    },
    assertCompletedPage(bound, handle, digest) {
      completionChecks++;
      const saved = load();
      if (!saved || saved.state !== 'proved' || !cleanOwnedOutcome(saved.outcome))
        throw new Error('Exact command has no saved clean completed outcome');
      if (
        saved.executionId !== bound.executionId ||
        saved.stageId !== bound.stageId ||
        saved.runId !== bound.claim.runId ||
        canonical(saved.scope) !== canonical({ projectId: bound.job.projectId, ...bound.job.scope }) ||
        canonical(saved.page) !== canonical(handle) ||
        saved.digest !== digest
      )
        throw new Error('Completed command content or exact page binding changed');
    },
    async readPage() {
      reads++;
      return read();
    },
    verifyReference() {
      return false;
    },
  });
  return {
    service,
    revoke() {
      allowed = false;
    },
    reads: () => reads,
    checks: () => completionChecks,
  };
}
function savedCompletion(claim: BackgroundClaim, handle: JobSourcePageHandle, response: JobSourcePage): SavedCompletion {
  return {
    state: 'proved',
    executionId: 'execution',
    stageId: 'import-0',
    runId: claim.runId,
    scope: { projectId, ...scope },
    page: handle,
    digest: jobSourcePageDigest(response),
    outcome: cleanResult(),
  };
}

test('R3 first direct commit requires the exact saved clean result; accepted replay needs no new owner proof', () => {
  const { journal, claim } = fixture();
  const response = page([vacancy()]);
  let saved: SavedCompletion | null = null;
  const f = completedOwner(
    journal,
    async () => {
      throw new Error('unused');
    },
    () => saved,
  );
  const handle = f.service.preparePage(context(claim));
  const before = counts(journal);
  assert.throws(() => f.service.commitPage(handle, response), /saved clean completed/);
  for (const outcome of [
    { ...cleanResult(), localStop: 'unverified' as const },
    { ...cleanResult(), code: 1 },
    { ...cleanResult(), callbackError: true },
  ]) {
    saved = { ...savedCompletion(claim, handle, response), outcome };
    assert.throws(() => f.service.commitPage(handle, response), /saved clean completed/);
    assert.deepEqual(counts(journal), before);
  }
  saved = { ...savedCompletion(claim, handle, response), state: 'issued' };
  assert.throws(() => f.service.commitPage(handle, response), /saved clean completed/);
  saved = savedCompletion(claim, handle, response);
  assert.throws(() => f.service.commitPage(handle, page([vacancy('r2')])), /content or exact page binding/);
  const exact = saved;
  for (const changed of [
    { ...exact, executionId: 'other' },
    { ...exact, page: { ...handle, pageNo: 2 } },
    { ...exact, scope: { projectId: 'D:/other', ...scope } },
  ]) {
    saved = changed;
    assert.throws(() => f.service.commitPage(handle, response), /content or exact page binding/);
    assert.deepEqual(counts(journal), before);
  }
  saved = exact;
  const accepted = f.service.commitPage(handle, response);
  assert.equal(accepted.state, 'stored');
  const checks = f.checks();
  saved = null;
  assert.deepEqual(f.service.commitPage(handle, response), { ...accepted, state: 'replay' });
  assert.equal(f.checks(), checks, 'the durable exact receipt already proves publication');
  assert.throws(() => f.service.commitPage(handle, page([vacancy('r2')])), /replay conflicts/);
  assert.equal(f.reads(), 0);
  assert.equal(counts(journal).records, 1);
});

test('R3 pending read publishes only its saved clean result and refuses unknown or revoked outcomes', async () => {
  for (const failure of ['unknown', 'revoked', 'proved']) {
    const { journal, claim } = fixture();
    let release!: (response: unknown) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    let saved: SavedCompletion | null = null;
    const response = page([vacancy()]);
    const f = completedOwner(
      journal,
      () => {
        started();
        return pending;
      },
      () => saved,
    );
    const handle = f.service.preparePage(context(claim));
    saved = { ...savedCompletion(claim, handle, response), state: 'issued' };
    const before = counts(journal);
    const collecting = f.service.collectPage(handle);
    await entered;
    saved = { ...saved, state: failure === 'unknown' ? 'unknown' : 'proved' };
    if (failure === 'revoked') f.revoke();
    release(response);
    if (failure === 'proved') {
      assert.equal((await collecting).state, 'stored');
      assert.equal(counts(journal).records, 1);
      assert.equal(f.checks(), 1);
      await assert.rejects(f.service.collectPage(handle), /commit-only/);
    } else {
      await assert.rejects(collecting, /saved clean completed|revoked/);
      assert.deepEqual(counts(journal), before);
      await assert.rejects(f.service.collectPage(handle), /not issued|revoked/);
    }
    assert.equal(f.reads(), 1);
  }
});

test('R3 saved positive result before a crash can publish after reviewed adoption without reissuing or reading', async () => {
  const { journal, claim, dir } = fixture();
  const response = page([vacancy()]);
  const original = setup(journal);
  const handle = original.service.preparePage(context(claim));
  // Synthetic projection of the existing 02 command, not a new product ledger.
  const file = path.join(dir, 'saved-owner-result.fixture.json');
  fs.writeFileSync(file, JSON.stringify(savedCompletion(claim, handle, response)));
  journal.close();
  const reopened = new SqliteBackgroundJournal(dir);
  journals.push(reopened);
  const adopted = reopened.bindings.adoptAfterReview(claim);
  const f = completedOwner(
    reopened,
    async () => {
      throw new Error('recovery cannot read');
    },
    () => JSON.parse(fs.readFileSync(file, 'utf8')) as SavedCompletion,
  );
  const restored = f.service.preparePage(context(adopted), 1);
  const accepted = f.service.commitPage(restored, response);
  assert.equal(accepted.state, 'stored');
  assert.equal(f.checks(), 1);
  fs.unlinkSync(file);
  assert.deepEqual(f.service.commitPage(restored, response), { ...accepted, state: 'replay' });
  assert.equal(f.checks(), 1);
  await assert.rejects(f.service.collectPage(restored), /commit-only/);
  assert.equal(f.reads(), 0);
  assert.equal(counts(reopened).records, 1);
});

test('R3 shared page helper matches writer records and binds all normalized content to its digest', () => {
  const source = page([vacancy()]);
  const wire = jobSourcePageToWire(source);
  assert.deepEqual(wire, {
    records: [{ id: 'vacancy', version: 'r1', value: { ...vacancy().fields, kind: 'vacancy', confirmed: [], candidates: [] } }],
    nextCursor: 'watermark-1',
    done: false,
  });
  const reordered = {
    coverage: source.coverage,
    next: source.next,
    items: source.items.map((item) => ({ fields: item.fields, revision: item.revision, id: item.id, kind: item.kind })),
  };
  assert.equal(jobSourcePageDigest(source), jobSourcePageDigest(reordered));
  for (const changed of [page([vacancy('r2')]), page([vacancy()], 'watermark-2'), { ...source, coverage: 'complete' as const }])
    assert.notEqual(jobSourcePageDigest(source), jobSourcePageDigest(changed));
  assert.throws(() => jobSourcePageToWire(page([vacancy()], null)), /final page/);
  assert.deepEqual(jobSourcePageToWire(page([], null)), { records: [], nextCursor: null, done: true });
});
