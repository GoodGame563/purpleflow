import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { afterEach, test } from 'node:test';
import { parseSiteBrief, SiteAutomationError, SiteAutomationWizard } from './sites/automation-wizard.js';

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
