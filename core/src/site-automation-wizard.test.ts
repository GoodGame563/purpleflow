import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import { parseSiteBrief, SiteAutomationError, SiteAutomationWizard } from './sites/automation-wizard.js';
import { SiteTaskClaims } from './sites/automation-task-claims.js';
import { SiteRepairIncidents } from './sites/automation-repair-incidents.js';

const dirs: string[] = [];
const services: SiteAutomationWizard[] = [];
const input = () => ({
  url: 'https://news.example.org/public',
  goal: 'Проверять новые статьи',
  operations: [{ id: 'collect', title: 'Собрать статьи', access: 'read' as const }],
});
function fixture(authorized = new Set(['project-a', 'project-b'])) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-wizard-'));
  dirs.push(dir);
  const ports = {
    assertProject(projectId: string) {
      if (!authorized.has(projectId)) throw new Error('ACCESS');
    },
  };
  const service = new SiteAutomationWizard(dir, ports);
  services.push(service);
  return { dir, service, ports, authorized };
}
afterEach(() => {
  for (const service of services.splice(0)) service.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('brief validation accepts a public HTTPS path without contacting its host', () => {
  assert.deepEqual(parseSiteBrief('https://news.example.org/public', '  Проверять новости  '), {
    url: 'https://news.example.org/public',
    goal: 'Проверять новости',
  });
  assert.equal(
    parseSiteBrief('https://news.example.org/public', 'Собрать статьи\nСохранить ссылки').goal,
    'Собрать статьи\nСохранить ссылки',
  );
});
test('credentials, even empty query and fragment, local addresses and unsafe goals are refused without echoing input', () => {
  for (const url of [
    'https://user:secret@example.org/',
    'https://@example.org/',
    'https://example.org/?',
    'https://example.org/#',
    'https://example.org/?token=secret',
    'https://example.org/#secret',
    'file:///private',
    'http://example.org/',
    'https://127.0.0.1/',
    'https://localhost/',
    'https://site.internal/',
    'https://example.org:8443/',
    'https://example.org\\private',
    'https://example.org/people/fixture%40example.invalid',
    'https://example.org/people/fixture%2540example.invalid',
  ]) {
    assert.throws(
      () => parseSiteBrief(url, 'Проверять новости'),
      (error: unknown) => error instanceof SiteAutomationError && error.code === 'INVALID' && !error.message.includes('secret'),
    );
  }
  for (const goal of ['', ' ', '\0secret', 'a'.repeat(2001)]) assert.throws(() => parseSiteBrief('https://example.org', goal));
});
test('international HTTPS domains and public non-English paths retain their canonical form', () => {
  const url = 'https://пример.рф/новости';
  const canonical = new URL(url).href;
  assert.equal(parseSiteBrief(url, 'Читать новости').url, canonical);
  assert.equal(parseSiteBrief(canonical, 'Читать новости').url, canonical);
  assert.equal(decodeURIComponent(new URL(canonical).pathname), '/новости');
});
test('saving and listing drafts neither dispatch a task nor install a package, and reject invented authority', async () => {
  const { service } = fixture();
  const saved = await service.saveSiteAutomation('project-a', input(), 0);
  assert.equal(saved.revision, 1);
  assert.deepEqual([saved.task, saved.package, saved.connectionId, saved.incidentId], [null, null, null, null]);
  assert.deepEqual(await service.listSiteAutomations('project-a'), [saved]);
  for (const extra of [{ task: { runId: 'invented' } }, { connectionId: 'invented' }, { password: 'secret' }, { rights: 'automatic' }]) {
    await assert.rejects(service.saveSiteAutomation('project-a', { ...input(), ...extra }, 0), SiteAutomationError);
  }
  assert.deepEqual(await service.listSiteAutomations('project-a'), [saved]);
});
test('project access is checked before reads and writes, and another project cannot overwrite an existing ID', async () => {
  const { service, authorized } = fixture();
  const saved = await service.saveSiteAutomation('project-a', input(), 0);
  assert.deepEqual(await service.listSiteAutomations('project-b'), []);
  await assert.rejects(
    service.saveSiteAutomation('project-b', { ...input(), id: saved.id }, 1),
    (error: unknown) => error instanceof SiteAutomationError && error.code === 'CONFLICT',
  );
  authorized.delete('project-a');
  await assert.rejects(service.listSiteAutomations('project-a'), /ACCESS/);
  await assert.rejects(service.saveSiteAutomation('project-a', { ...input(), id: saved.id }, 1), /ACCESS/);
});
test('concurrent stale save is rejected and all prior brief versions survive profile copy and reopen', async () => {
  const { dir, service, ports } = fixture();
  const first = await service.saveSiteAutomation('project-a', input(), 0);
  const attempts = await Promise.allSettled([
    service.saveSiteAutomation('project-a', { ...input(), id: first.id, goal: 'Новая задача A' }, 1),
    service.saveSiteAutomation('project-a', { ...input(), id: first.id, goal: 'Новая задача B' }, 1),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter((attempt) => attempt.status === 'rejected').length, 1);
  const head = await service.listSiteAutomations('project-a');
  assert.equal(head[0].revision, 2);
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'site-wizard-copy-'));
  dirs.push(copy);
  // The live SQLite connection is coherent and uses the default DELETE journal.
  fs.copyFileSync(path.join(dir, 'site-automations.sqlite'), path.join(copy, 'site-automations.sqlite'));
  const reopened = new SiteAutomationWizard(copy, ports);
  services.push(reopened);
  assert.deepEqual(await reopened.listSiteAutomations('project-a'), head);
  const db = new DatabaseSync(path.join(copy, 'site-automations.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT revision,payload FROM site_briefs ORDER BY revision').all() as { revision: number; payload: string }[];
    assert.deepEqual(
      rows.map((row) => row.revision),
      [1, 2],
    );
    assert.deepEqual(JSON.parse(rows[0].payload), first);
  } finally {
    db.close();
  }
});
test('operation declarations cannot duplicate IDs, smuggle permissions or silently become write capabilities', async () => {
  const { service } = fixture();
  for (const operations of [
    [],
    [...input().operations, ...input().operations],
    [{ id: 'collect', title: 'Read', access: 'automatic' }],
    [{ id: 'collect', title: 'Read', access: 'read', mode: 'automatic' }],
  ]) {
    await assert.rejects(service.saveSiteAutomation('project-a', { ...input(), operations } as never, 0), SiteAutomationError);
  }
  const saved = await service.saveSiteAutomation(
    'project-a',
    { ...input(), operations: [{ id: 'reply', title: 'Отправлять ответ', access: 'write' }] },
    0,
  );
  assert.equal(saved.operations[0].access, 'write');
  assert.equal(saved.connectionId, null, 'requesting a write operation grants no connection or permission');
});
test('corrupt persisted content fails closed instead of returning an empty workspace or overwriting it', async () => {
  const { dir, service } = fixture();
  const saved = await service.saveSiteAutomation('project-a', input(), 0);
  const db = new DatabaseSync(path.join(dir, 'site-automations.sqlite'));
  try {
    db.prepare('UPDATE site_briefs SET payload=? WHERE id=?').run('{"password":"secret"}', saved.id);
  } finally {
    db.close();
  }
  await assert.rejects(
    service.listSiteAutomations('project-a'),
    (error: unknown) => error instanceof SiteAutomationError && error.code === 'CORRUPT',
  );
  await assert.rejects(service.saveSiteAutomation('project-a', { ...input(), id: saved.id }, 1), SiteAutomationError);
});
test('host-owned task/package/connection links survive reopen and an unresolved task cannot be abandoned by editing', async () => {
  const { dir, service, ports } = fixture();
  const brief = await service.saveSiteAutomation('project-a', input(), 0);
  const linked = {
    ...brief,
    task: { requestKey: 'request-1', runId: 'run-1', state: 'unknown' },
    package: { gitSha: 'a'.repeat(40), digest: 'b'.repeat(64), directory: 'integrations/news' },
    connectionId: 'connection-1',
    incidentId: null,
  };
  // Simulate the future trusted task host; owner input cannot write any of these fields.
  const db = new DatabaseSync(path.join(dir, 'site-automations.sqlite'));
  try {
    db.prepare('UPDATE site_briefs SET payload=? WHERE id=?').run(JSON.stringify(linked), brief.id);
  } finally {
    db.close();
  }
  const reopened = new SiteAutomationWizard(dir, ports);
  services.push(reopened);
  assert.deepEqual(await reopened.listSiteAutomations('project-a'), [linked]);
  await assert.rejects(
    reopened.saveSiteAutomation('project-a', { ...input(), id: brief.id, goal: 'Новая задача' }, 1),
    (error: unknown) => error instanceof SiteAutomationError && error.code === 'CONFLICT',
  );
  assert.deepEqual(await reopened.listSiteAutomations('project-a'), [linked]);
});
test('only a synchronous undefined-returning project guard admits access; false and async guards never read or write', async () => {
  const { dir, service } = fixture();
  const saved = await service.saveSiteAutomation('project-a', input(), 0);
  for (const guard of [() => false, () => Promise.resolve(), () => 'allowed']) {
    const invalid = new SiteAutomationWizard(dir, { assertProject: guard as never });
    services.push(invalid);
    await assert.rejects(
      invalid.listSiteAutomations('project-a'),
      (error: unknown) => error instanceof SiteAutomationError && error.code === 'ACCESS',
    );
    await assert.rejects(
      invalid.saveSiteAutomation('project-a', { ...input(), id: saved.id }, 1),
      (error: unknown) => error instanceof SiteAutomationError && error.code === 'ACCESS',
    );
  }
  assert.deepEqual(await service.listSiteAutomations('project-a'), [saved]);
});
test('revocation at final read publication or transactional commit denies exposure and rolls back a staged version', async () => {
  const { dir, service } = fixture();
  const saved = await service.saveSiteAutomation('project-a', input(), 0);
  let calls = 0;
  const gated = new SiteAutomationWizard(dir, {
    assertProject() {
      calls += 1;
      if (calls === 2) throw new Error('private path must not escape');
    },
  });
  services.push(gated);
  await assert.rejects(
    gated.listSiteAutomations('project-a'),
    (error: unknown) => error instanceof SiteAutomationError && error.code === 'ACCESS' && !error.message.includes('private'),
  );
  calls = -1; // initial=0, pre-insert=1, pre-commit=2
  await assert.rejects(
    gated.saveSiteAutomation('project-a', { ...input(), id: saved.id, goal: 'Не должно сохраниться' }, 1),
    (error: unknown) => error instanceof SiteAutomationError && error.code === 'ACCESS',
  );
  assert.deepEqual(await service.listSiteAutomations('project-a'), [saved]);
});
test('a synchronous operation finishes before queued revocation; subsequent operations are denied', async () => {
  const { dir, service } = fixture();
  const saved = await service.saveSiteAutomation('project-a', input(), 0);
  let allowed = true;
  let queued = false;
  const order: string[] = [];
  const gated = new SiteAutomationWizard(dir, {
    assertProject() {
      order.push('guard');
      if (!allowed) throw new Error('revoked');
      if (!queued) {
        queued = true;
        queueMicrotask(() => {
          order.push('revoke');
          allowed = false;
        });
      }
    },
  });
  services.push(gated);
  const pending = gated.listSiteAutomations('project-a');
  assert.deepEqual(order, ['guard', 'guard'], 'there is no async gap between admission, SQLite read and final publication');
  assert.deepEqual(await pending, [saved], 'the already admitted synchronous read is not retroactively cancelled');
  assert.equal(allowed, false);
  await assert.rejects(
    gated.listSiteAutomations('project-a'),
    (error: unknown) => error instanceof SiteAutomationError && error.code === 'ACCESS',
  );
  await assert.rejects(
    gated.saveSiteAutomation('project-a', { ...input(), id: saved.id }, 1),
    (error: unknown) => error instanceof SiteAutomationError && error.code === 'ACCESS',
  );
  assert.deepEqual(await service.listSiteAutomations('project-a'), [saved]);
});
test('invalid rejecting guards are observed without leaking their error or terminating a strict Node host', async () => {
  const { dir, service } = fixture();
  const saved = await service.saveSiteAutomation('project-a', input(), 0);
  const marker = 'private-guard-failure-must-not-leak';
  const source = `
    import assert from 'node:assert/strict';
    const {SiteAutomationWizard}=await import(${JSON.stringify(new URL('./sites/automation-wizard.ts', import.meta.url).href)});
    const dir=${JSON.stringify(dir)}, marker=${JSON.stringify(marker)}, input=${JSON.stringify({ ...input(), id: saved.id })};
    const denied=error=>error.code==='ACCESS' && !error.message.includes(marker);
    for (const guard of [
      async()=>{throw Error(marker)},
      ()=>Promise.reject(Error(marker)),
      ()=>({then(_resolve,reject){reject(Error(marker))}}),
      ()=>Object.defineProperty({},'then',{get(){throw Error(marker)}})
    ]) {
      const store=new SiteAutomationWizard(dir,{assertProject:guard});
      try {
        await assert.rejects(store.listSiteAutomations('project-a'),denied);
        await assert.rejects(store.saveSiteAutomation('project-a',input,1),denied);
        await new Promise(resolve=>setImmediate(resolve));
      } finally {store.close()}
    }
    let allowed=true;
    const normal=new SiteAutomationWizard(dir,{assertProject(){if(!allowed)throw Error(marker)}});
    try {
      assert.equal((await normal.listSiteAutomations('project-a')).length,1);
      allowed=false;
      await assert.rejects(normal.listSiteAutomations('project-a'),denied);
      await assert.rejects(normal.saveSiteAutomation('project-a',input,1),denied);
      await new Promise(resolve=>setImmediate(resolve));
      console.log('strict guard controls passed');
    } finally {normal.close()}
  `;
  const child = spawnSync(
    process.execPath,
    [
      '--unhandled-rejections=strict',
      '--import',
      new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href,
      '--input-type=module',
      '-e',
      source,
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /strict guard controls passed/);
  assert.equal(child.stdout.includes(marker), false);
  assert.equal(child.stderr.includes(marker), false);
  assert.deepEqual(await service.listSiteAutomations('project-a'), [saved]);
});

test('production saves hold only the same active automation and fail closed without a usable claims table', async () => {
  const { dir, service, ports } = fixture();
  const brief = await service.saveSiteAutomation('project-a', input(), 0);
  const other = await service.saveSiteAutomation('project-a', input(), 0);
  const owner = new SiteAutomationWizard(dir, { ...ports, holdOpenAssignments: true });
  services.push(owner);
  await assert.rejects(owner.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1), /CORRUPT/);
  const db = new DatabaseSync(path.join(dir, 'site-automations.sqlite'));
  db.exec('CREATE TABLE site_task_claims(project TEXT NOT NULL,automation TEXT NOT NULL,terminal TEXT)');
  await assert.rejects(owner.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1), /CORRUPT/);
  db.exec('DROP TABLE site_task_claims');
  db.close();
  const claims = new SiteTaskClaims(dir, ports);
  try {
    const assigned = claims.reserve('project-a', brief.id, 1, 'a'.repeat(64)).claim;
    await assert.rejects(owner.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1), /CONFLICT/);
    assert.equal((await owner.saveSiteAutomation('project-a', { ...input(), id: other.id }, 1)).revision, 2);
    assert.equal((await owner.saveSiteAutomation('project-b', input(), 0)).revision, 1);
    const sharedId = new DatabaseSync(path.join(dir, 'site-automations.sqlite'));
    try {
      sharedId
        .prepare('INSERT INTO site_briefs(project,id,revision,payload) VALUES(?,?,?,?)')
        .run('project-b', brief.id, 1, JSON.stringify({ ...brief, projectId: 'project-b' }));
    } finally {
      sharedId.close();
    }
    assert.equal((await owner.saveSiteAutomation('project-b', { ...input(), id: brief.id }, 1)).revision, 2);
    assert.equal((await service.listSiteAutomations('project-a')).find((row) => row.id === brief.id)?.revision, 1);
    // The low-level default intentionally permits edits, leaving its assigned guard stale.
    await service.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1);
    assert.throws(() => claims.assertAssigned('project-a', assigned.assignedRunId, assigned.identity, 'a'.repeat(64)), /STALE/);
  } finally {
    claims.close();
  }
});

test('only valid exact retained terminal evidence releases the production edit hold', async () => {
  const { dir, service, ports } = fixture();
  const brief = await service.saveSiteAutomation('project-a', input(), 0);
  const claims = new SiteTaskClaims(dir, {
    ...ports,
    terminal: {
      inspectTerminal: async (claim) => ({
        state: 'terminal',
        assignedRunId: claim.assignedRunId,
        identity: claim.identity,
        inputHash: claim.inputHash,
        runRecordHash: 'b'.repeat(64),
        outcome: { kind: 'ended-without-package', reason: 'cancelled' },
      }),
      assertTerminalCurrent() {},
    },
  });
  try {
    const assigned = claims.reserve('project-a', brief.id, 1, 'a'.repeat(64)).claim;
    const owner = new SiteAutomationWizard(dir, { ...ports, holdOpenAssignments: true });
    services.push(owner);
    const db = new DatabaseSync(path.join(dir, 'site-automations.sqlite'));
    try {
      db.prepare('UPDATE site_task_claims SET terminal=? WHERE run_id=?').run('{}', assigned.assignedRunId);
    } finally {
      db.close();
    }
    await assert.rejects(owner.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1), /CORRUPT/);
    const reset = new DatabaseSync(path.join(dir, 'site-automations.sqlite'));
    try {
      reset.prepare('UPDATE site_task_claims SET terminal=NULL WHERE run_id=?').run(assigned.assignedRunId);
    } finally {
      reset.close();
    }
    const ref = { automationId: brief.id, briefRevision: 1, requestKey: assigned.identity.requestKey };
    await claims.refreshTerminal('project-a', ref);
    assert.equal((await owner.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1)).revision, 2);
  } finally {
    claims.close();
  }
});

test('a pinned private save lease is synchronous, rechecked before commit and publication, and never forwarded as owner input', async () => {
  const { service } = fixture();
  const brief = await service.saveSiteAutomation('project-a', input(), 0);
  for (const guard of [() => false, () => Promise.reject(new Error('private error'))]) {
    await assert.rejects(service.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1, guard as never), /ACCESS/);
  }
  for (const deniedAt of [2, 3, 4]) {
    let calls = 0;
    await assert.rejects(
      service.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1, () => {
        if (++calls === deniedAt) throw new Error('revoked lease');
      }),
      /ACCESS/,
    );
    assert.deepEqual(await service.listSiteAutomations('project-a'), [brief]);
  }
  let calls = 0;
  await assert.rejects(
    service.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1, () => {
      if (++calls === 5) throw new Error('revoked after commit');
    }),
    /ACCESS/,
  );
  assert.equal(
    (await service.listSiteAutomations('project-a'))[0].revision,
    2,
    'committed data survives denied response without a second rollback',
  );
});

test('two actual processes serialize owner save against assignment on the same SQLite write lock', async () => {
  const { dir, service, ports } = fixture();
  const brief = await service.saveSiteAutomation('project-a', input(), 0);
  const claims = new SiteTaskClaims(dir, ports);
  claims.close();
  const wizardModule = new URL('./sites/automation-wizard.ts', import.meta.url).href;
  const claimsModule = new URL('./sites/automation-task-claims.ts', import.meta.url).href;
  const source = `
    import fs from 'node:fs'; import path from 'node:path';
    import {SiteAutomationWizard} from ${JSON.stringify(wizardModule)};
    import {SiteTaskClaims} from ${JSON.stringify(claimsModule)};
    const [mode,dir,id]=process.argv.slice(1);
    const service=mode==='save'?new SiteAutomationWizard(dir,{assertProject(){},holdOpenAssignments:true}):new SiteTaskClaims(dir,{assertProject(){}});
    fs.writeFileSync(path.join(dir,mode+'.ready'),'');
    while(!fs.existsSync(path.join(dir,'go')))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    try {const result=mode==='save'?await service.saveSiteAutomation('project-a',${JSON.stringify({ ...input(), id: brief.id })},1):service.reserve('project-a',id,1,'a'.repeat(64));process.stdout.write(JSON.stringify({ok:true,result}));}
    catch(error){process.stdout.write(JSON.stringify({ok:false,code:error.code}));}finally{service.close()}
  `;
  const run = (mode: string) =>
    new Promise<{ ok: boolean; code?: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--import',
        import.meta.resolve('tsx'),
        '--input-type=module',
        '-e',
        source,
        mode,
        dir,
        brief.id,
      ]);
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (data) => {
        stdout += data;
      });
      child.stderr.on('data', (data) => {
        stderr += data;
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code !== 0) reject(new Error(stderr));
        else resolve(JSON.parse(stdout));
      });
    });
  const pending = [run('save'), run('claim')];
  const started = Date.now();
  while (!['save', 'claim'].every((mode) => fs.existsSync(path.join(dir, mode + '.ready')))) {
    if (Date.now() - started > 15_000) throw new Error('child ready timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  fs.writeFileSync(path.join(dir, 'go'), '');
  const [save, claim] = await Promise.all(pending);
  assert.equal(Number(save.ok) + Number(claim.ok), 1);
  assert.equal(save.ok ? claim.code : save.code, save.ok ? 'STALE' : 'CONFLICT');
  assert.equal((await service.listSiteAutomations('project-a'))[0].revision, save.ok ? 2 : 1);
});

test('the locked owner save reads all repair purposes through the known schema4 guard without bootstrapping or weakening terminal validation', async () => {
  const { dir, service, ports } = fixture(),
    brief = await service.saveSiteAutomation('project-a', input(), 0);
  const claims = new SiteTaskClaims(dir, ports),
    incidents = new SiteRepairIncidents(dir, {
      ...ports,
      drift: {
        async inspectDrift(project, requested) {
          return {
            state: 'drift',
            projectId: project,
            automationId: requested.automationId,
            link: requested.link,
            briefRevision: 1,
            connectionId: 'fixture-connection',
            operationId: 'collect',
            base: {
              revision: '1.0.0',
              digest: '1'.repeat(64),
              manifestHash: '2'.repeat(64),
              runtimeHash: '3'.repeat(64),
              gitSha: '4'.repeat(40),
            },
            evidenceRef: 'retained-error',
            authorityHash: 'a'.repeat(64),
          };
        },
        assertDriftCurrent() {},
      },
    });
  const db = new DatabaseSync(path.join(dir, 'site-automations.sqlite'));
  try {
    const observed = await incidents.observeDrift('project-a', {
      automationId: brief.id,
      link: { runId: 'retained-run', stageId: 'collect', executionId: 'retained-error', cycle: 1, attempt: 1 },
    });
    assert.equal(observed.state, 'drift');
    if (observed.state !== 'drift') assert.fail();
    const assigned = await incidents.reserveRepair('project-a', observed.incident.id, 1);
    assert.equal(assigned.state, 'assigned');
    if (assigned.state !== 'assigned') assert.fail();
    const owner = new SiteAutomationWizard(dir, { ...ports, holdOpenAssignments: true });
    services.push(owner);
    await assert.rejects(owner.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1), /CONFLICT/);
    db.prepare('UPDATE site_task_claims SET terminal=? WHERE request_key=?').run('{}', assigned.claim.identity.requestKey);
    await assert.rejects(owner.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1), /CORRUPT/);
    db.prepare('UPDATE site_task_claims SET terminal=NULL WHERE request_key=?').run(assigned.claim.identity.requestKey);
    const ref = { automationId: brief.id, briefRevision: 1, requestKey: assigned.claim.identity.requestKey };
    await claims.refreshTerminal('project-a', ref, {
      async inspectTerminal(claim) {
        return {
          state: 'terminal',
          assignedRunId: claim.assignedRunId,
          identity: claim.identity,
          inputHash: claim.inputHash,
          runRecordHash: '9'.repeat(64),
          outcome: { kind: 'ended-without-package', reason: 'failed' },
        };
      },
      assertTerminalCurrent() {},
    });
    assert.equal((await owner.saveSiteAutomation('project-a', { ...input(), id: brief.id }, 1)).revision, 2);
    assert.equal(db.prepare('SELECT version FROM site_task_schema').get()?.version, 4);
    assert.throws(() => claims.reserve('project-a', brief.id, 2, 'a'.repeat(64)), /HELD/);
    assert.deepEqual(claims.read('project-a', ref), assigned.claim);
  } finally {
    db.close();
    incidents.close();
    claims.close();
  }
});
