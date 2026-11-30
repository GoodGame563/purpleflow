import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { HarnessService, defaultHarnessWorkflow, validateHarnessWorkflow } from './harness.js';
import type { HarnessEvidence, HarnessRun, HarnessWorkflow } from './model/harness.js';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-harness-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Harness Test');
  fs.writeFileSync(path.join(project, 'source.txt'), 'base');
  git('add', '.');
  git('commit', '-m', 'base');
  const data = path.join(dir, 'data');
  return { dir, project, data, git, service: new HarnessService(data) };
}

function program(script: string): HarnessWorkflow {
  return {
    version: 1,
    name: 'Actual process',
    stages: [
      {
        id: 'checks',
        title: 'Checks',
        role: 'checks',
        kind: 'program',
        command: process.execPath,
        args: ['-e', script],
        timeoutMs: 10000,
        isolation: 'trusted-host',
      },
    ],
  };
}

async function trustedStart(service: HarnessService, project: string, request: string, workflow: HarnessWorkflow) {
  await service.saveWorkflow(project, workflow);
  return service.start(project, request, workflow);
}

function receipt(run: HarnessRun, actor: string, sha: string, verdict: 'pass' | 'fail' = 'pass'): HarnessEvidence {
  const waiting = run.attempts.at(-1)!.stages.find((s) => s.status === 'waiting')!;
  const stage = run.workflow.stages.find((s) => s.id === waiting.stageId)!;
  assert.equal(stage.kind, 'external');
  if (stage.kind !== 'external') throw new Error('External expected');
  return {
    cycle: run.cycle,
    actor,
    model: stage.profile.model,
    effort: stage.profile.effort,
    sha,
    verdict,
    summary: 'Actual external report',
    artifacts: ['report.json'],
  };
}

test('Harness real program: trace, duration, persistent reload and project-local ignored workflow', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = program('console.log("actual stdout");console.error("actual stderr")');
  await service.saveWorkflow(project, workflow);
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(await service.getWorkflow(project), workflow);
  const run = await service.start(project, 'Run checks');
  assert.equal(run.status, 'passed');
  const result = run.attempts[0].stages[0];
  assert.match(result.stdout!, /actual stdout/);
  assert.match(result.stderr!, /actual stderr/);
  assert.equal(result.exitCode, 0);
  assert.ok(result.durationMs! >= 0);
  assert.ok(result.events!.some((event) => event.stream === 'stdout' && event.text.includes('actual stdout')));
  const reloaded = new HarnessService(data);
  assert.deepEqual(await reloaded.get(run.id), run);
  assert.equal((await reloaded.list(project))[0].id, run.id);
});

test('Harness validation rejects malformed inputs and stronger-review violations before executing', async (t) => {
  const { service, project } = fixture(t);
  for (const invalid of [null, {}, { version: 2, name: 'bad', stages: [] }, { ...program(''), stages: [] }])
    assert.throws(() => validateHarnessWorkflow(invalid));
  const duplicate = program('');
  duplicate.stages.push(duplicate.stages[0]);
  assert.throws(() => validateHarnessWorkflow(duplicate), /duplicate/);
  const weaker = defaultHarnessWorkflow();
  const reviewer = weaker.stages.find((s) => s.role === 'reviewer')!;
  if (reviewer.kind === 'external') reviewer.profile.model = 'gpt-6-luna';
  assert.throws(() => validateHarnessWorkflow(weaker), /stronger/);
  if (reviewer.kind === 'external') reviewer.profile.model = 'constructor';
  assert.throws(() => validateHarnessWorkflow(weaker), /stronger/);
  await assert.rejects(service.get('../escape'), /Invalid run ID/);
  await assert.rejects(service.start(project, ''), /Invalid request/);
  await assert.rejects(service.start('.', 'invalid', program('')), /absolute/);
});

test('Harness blocks unsupported isolation and codex strict capabilities without invoking any model', async (t) => {
  const { service, project } = fixture(t);
  const workflow = program('throw new Error("must not launch")');
  const stage = workflow.stages[0];
  if (stage.kind === 'program') stage.isolation = 'project-only';
  const run = await service.start(project, 'No fake isolation', workflow);
  assert.equal(run.status, 'blocked');
  assert.match(run.attempts[0].stages[0].message!, /project-only недоступна/);
  const config = defaultHarnessWorkflow();
  const profile = config.stages[0].kind === 'external' ? config.stages[0].profile : null;
  assert.ok(profile);
  const agent: HarnessWorkflow = {
    version: 1,
    name: 'Agent preflight',
    stages: [
      { id: 'planner', role: 'planner', title: 'Plan', timeoutMs: 1000, kind: 'agent', adapter: 'codex', profile, isolation: 'read-only' },
    ],
  };
  const blocked = await service.start(project, 'Attest capabilities', agent);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.attempts[0].stages[0].message!, /не подтверждает/);
});

test('Harness six-stage flow binds current SHA, requested profiles and independent actors', async (t) => {
  const { service, project, git } = fixture(t);
  const workflow = defaultHarnessWorkflow();
  workflow.stages[2] = program('console.log("real checks")').stages[0];
  let run = await trustedStart(service, project, 'Build requested thing', workflow);
  const base = git('rev-parse', 'HEAD');
  await assert.rejects(service.evidence(run.id, 'planner', { ...receipt(run, 'planner-session', base), model: 'wrong' }), /model\/effort/);
  await assert.rejects(service.evidence(run.id, 'planner', { ...receipt(run, 'planner-session', base), cycle: 2 }), /Stale/);
  run = await service.evidence(run.id, 'planner', receipt(run, 'planner-session', base));
  fs.writeFileSync(path.join(project, 'source.txt'), 'candidate');
  git('add', '.');
  git('commit', '-m', 'candidate');
  const candidate = git('rev-parse', 'HEAD');
  await assert.rejects(service.evidence(run.id, 'executor', receipt(run, 'executor-session', base)), /SHA/);
  run = await service.evidence(run.id, 'executor', receipt(run, 'executor-session', candidate));
  assert.equal(run.attempts[0].stages[2].status, 'passed');
  assert.match(run.attempts[0].stages[2].stdout!, /real checks/);
  await assert.rejects(service.evidence(run.id, 'reviewer', receipt(run, 'executor-session', candidate)), /independent/);
  run = await service.evidence(run.id, 'reviewer', receipt(run, 'reviewer-session', candidate));
  run = await service.evidence(run.id, 'visual', receipt(run, 'visual-session', candidate));
  await assert.rejects(service.evidence(run.id, 'auditor', receipt(run, 'reviewer-session', candidate)), /independent/);
  run = await service.evidence(run.id, 'auditor', receipt(run, 'auditor-session', candidate));
  assert.equal(run.status, 'passed');
  assert.ok(run.attempts[0].stages.every((s) => s.status === 'passed'));
  fs.writeFileSync(path.join(project, 'source.txt'), 'post-accept change');
  git('add', '.');
  git('commit', '-m', 'ordinary later development');
  const historical = await service.get(run.id);
  assert.equal(historical!.status, 'passed');
  assert.equal(historical!.candidateSha, candidate);
});

test('Harness failed receipts retain all six cycles and reject late responses and a seventh retry', async (t) => {
  const { service, project, git, data } = fixture(t);
  const workflow = defaultHarnessWorkflow();
  workflow.stages = [workflow.stages[0]];
  let run = await service.start(project, 'Finite retry', workflow);
  const sha = git('rev-parse', 'HEAD');
  const late = receipt(run, 'old-session', sha);
  for (let cycle = 1; cycle <= 6; cycle++) {
    if (cycle > 1) await assert.rejects(service.evidence(run.id, 'planner', late), /Stale/);
    run = await service.evidence(run.id, 'planner', receipt(run, `session-${cycle}`, sha, 'fail'));
    assert.equal(run.status, 'failed');
    if (cycle < 6) run = await service.retry(run.id);
  }
  assert.equal(run.cycle, 6);
  assert.equal(run.attempts.length, 6);
  await assert.rejects(new HarnessService(data).retry(run.id), /Six cycles exhausted/);
});

test('Harness program nonzero exit fails, timeout fails and changing source blocks acceptance', async (t) => {
  const { service, project } = fixture(t);
  const failed = await trustedStart(service, project, 'Bad command', program('process.exit(7)'));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempts[0].stages[0].exitCode, 7);
  const timeout = program('setTimeout(()=>{}, 10000)');
  timeout.stages[0].timeoutMs = 50;
  const timed = await trustedStart(service, project, 'Timeout', timeout);
  assert.equal(timed.status, 'failed');
  assert.match(timed.attempts[0].stages[0].message!, /timed out/);
  const changed = await trustedStart(service, project, 'Source mutation', program('require("fs").writeFileSync("source.txt","changed")'));
  assert.equal(changed.status, 'blocked');
});

test('Harness reload marks abandoned programs interrupted and never replays them', async (t) => {
  const { service, project, data } = fixture(t);
  const run = await trustedStart(service, project, 'Successful original', program('console.log("one execution")'));
  run.status = 'running';
  run.ownerPid = 2147483647;
  run.attempts[0].stages[0].status = 'running';
  fs.writeFileSync(path.join(data, 'harness', 'runs', `${run.id}.json`), JSON.stringify(run));
  const recovered = await new HarnessService(data).get(run.id);
  assert.equal(recovered!.status, 'interrupted');
  assert.match(recovered!.attempts[0].stages[0].message!, /No automatic replay/);
  assert.equal(recovered!.attempts.length, 1);
});

test('Harness cannot execute a workflow sourced only from project files', async (t) => {
  const { service, project } = fixture(t);
  fs.mkdirSync(path.join(project, '.harness'));
  fs.writeFileSync(path.join(project, '.harness', '.gitignore'), '*\n');
  fs.writeFileSync(path.join(project, '.harness', 'workflow.json'), JSON.stringify(program('throw new Error("untrusted")')));
  await assert.rejects(service.start(project, 'Read-only config is not authority'), /not trusted/);
  const visible = await service.getWorkflow(project);
  await assert.rejects(service.start(project, 'Explicit visible config is not authority either', visible), /not trusted/);
  await service.saveWorkflow(project, visible);
  const changed = structuredClone(visible);
  if (changed.stages[0].kind === 'program') changed.stages[0].args = ['-e', 'console.log("different command")'];
  await assert.rejects(service.start(project, 'Arguments changed', changed), /not trusted/);
});

test('Harness external waiting survives reload; duplicate/concurrent receipts execute next program once', async (t) => {
  const { service, project, data, git } = fixture(t);
  const marker = path.join(data, 'program-executions');
  const workflow = defaultHarnessWorkflow();
  workflow.stages = [workflow.stages[0], program(`require('fs').appendFileSync(${JSON.stringify(marker)}, 'once\\n')`).stages[0]];
  const run = await trustedStart(service, project, 'Do exactly once', workflow);
  const reloaded = new HarnessService(data);
  assert.equal((await reloaded.get(run.id))!.status, 'waiting');
  const evidence = receipt(run, 'real-session', git('rev-parse', 'HEAD'));
  const results = await Promise.allSettled([reloaded.evidence(run.id, 'planner', evidence), service.evidence(run.id, 'planner', evidence)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'once\n');
  await assert.rejects(service.evidence(run.id, 'planner', evidence), /not awaiting/);
});

test('Harness external check-only workflow preserves historical acceptance of its own SHA', async (t) => {
  const { service, project, git } = fixture(t);
  const workflow = defaultHarnessWorkflow();
  workflow.stages = [workflow.stages[2]];
  let run = await service.start(project, 'External checks', workflow);
  run = await service.evidence(run.id, 'checks', receipt(run, 'check-session', git('rev-parse', 'HEAD')));
  assert.equal(run.status, 'passed');
  fs.writeFileSync(path.join(project, 'source.txt'), 'changed after checks');
  assert.equal((await service.get(run.id))!.status, 'passed');
});

test('Harness same-model higher effort exception applies only to Astra', () => {
  for (const model of ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.2-astra']) {
    const workflow = defaultHarnessWorkflow();
    for (const stage of workflow.stages) {
      if (stage.kind === 'external' && (stage.role === 'executor' || stage.role === 'reviewer')) {
        stage.profile.model = model;
        stage.profile.effort = stage.role === 'reviewer' ? 'xhigh' : 'high';
      }
    }
    if (model === 'gpt-6.2-astra') assert.doesNotThrow(() => validateHarnessWorkflow(workflow));
    else assert.throws(() => validateHarnessWorkflow(workflow), /only for Astra/);
  }
});

test('Harness trust binds the host command while allowing one-off agent instructions', async (t) => {
  const { service, project } = fixture(t);
  const workflow = defaultHarnessWorkflow();
  workflow.stages = [workflow.stages[0], program('console.log("trusted")').stages[0]];
  await assert.rejects(service.start(project, 'Explicit is not trusted', workflow), /not trusted/);
  await service.saveWorkflow(project, workflow);
  if (workflow.stages[0].kind === 'external') workflow.stages[0].profile.instructions = 'One-off instructions';
  workflow.stages[1].title = 'One-off program title';
  assert.equal((await service.start(project, 'Trusted unchanged program', workflow)).status, 'waiting');
  workflow.stages.push({ ...workflow.stages[1], id: 'duplicate-command' });
  await assert.rejects(service.start(project, 'Repeated command needs an additional grant', workflow), /not trusted/);
});

test('Harness interrupted receipt transition stays retryable and never replays a pending program', async (t) => {
  const { service, project, data, git } = fixture(t);
  const marker = path.join(data, 'execution-after-crash');
  const workflow = defaultHarnessWorkflow();
  workflow.stages = [workflow.stages[0], program(`require('fs').appendFileSync(${JSON.stringify(marker)}, 'once')`).stages[0]];
  let run = await trustedStart(service, project, 'Transition crash', workflow);
  const evidence = receipt(run, 'planner-before-crash', git('rev-parse', 'HEAD'));
  // Inject exactly the durable boundary after receipt acceptance, before advance starts the next program.
  run.attempts[0].stages[0].evidence = evidence;
  run.attempts[0].stages[0].status = 'passed';
  run.status = 'running';
  run.ownerPid = 2147483647;
  fs.writeFileSync(path.join(data, 'harness', 'runs', `${run.id}.json`), JSON.stringify(run));
  const reloaded = new HarnessService(data);
  run = (await reloaded.get(run.id))!;
  assert.equal(run.status, 'interrupted');
  assert.equal(fs.existsSync(marker), false);
  run = await reloaded.retry(run.id);
  assert.equal(run.cycle, 2);
  assert.equal(run.attempts[1].stages[0].status, 'waiting');
  run = await reloaded.evidence(run.id, 'planner', receipt(run, 'planner-after-crash', git('rev-parse', 'HEAD')));
  assert.equal(run.status, 'passed');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'once');
});

test('Harness rejects padded actor IDs and empty passing artifacts; external waiting does not expire', async (t) => {
  const { service, project, git, data } = fixture(t);
  const workflow = defaultHarnessWorkflow();
  workflow.stages = [workflow.stages[0]];
  workflow.stages[0].timeoutMs = 1;
  const run = await service.start(project, 'Long external wait', workflow);
  const evidence = receipt(run, 'session', git('rev-parse', 'HEAD'));
  await assert.rejects(service.evidence(run.id, 'planner', { ...evidence, actor: 'session ' }), /whitespace/);
  await assert.rejects(service.evidence(run.id, 'planner', { ...evidence, artifacts: [] }), /artifact/);
  assert.equal((await new HarnessService(data).get(run.id))!.status, 'waiting');
  assert.equal((await service.evidence(run.id, 'planner', evidence)).status, 'passed');
});

test('Harness listing a project does not inspect a different moved project', async (t) => {
  const first = fixture(t);
  const second = fixture(t);
  const firstRun = await trustedStart(first.service, first.project, 'First project', program('console.log("first")'));
  fs.renameSync(first.project, path.join(first.dir, 'moved-project'));
  assert.equal((await first.service.get(firstRun.id))!.status, 'passed');
  const workflow = defaultHarnessWorkflow();
  const secondRun = await first.service.start(second.project, 'Second project', workflow);
  const runs = await first.service.list(second.project);
  assert.deepEqual(
    runs.map((run) => run.id),
    [secondRun.id],
  );
});

test('Harness candidate drift blocks an active workflow before later evidence', async (t) => {
  const { service, project, git } = fixture(t);
  const workflow = defaultHarnessWorkflow();
  workflow.stages = workflow.stages.filter((stage) => ['executor', 'reviewer'].includes(stage.role));
  let run = await service.start(project, 'Active candidate binding', workflow);
  const candidate = git('rev-parse', 'HEAD');
  run = await service.evidence(run.id, 'executor', receipt(run, 'executor-session', candidate));
  fs.writeFileSync(path.join(project, 'source.txt'), 'changed candidate');
  git('add', '.');
  git('commit', '-m', 'changed before review');
  await assert.rejects(service.evidence(run.id, 'reviewer', receipt(run, 'review-session', candidate)), /SHA/);
  const invalidated = await service.get(run.id);
  assert.equal(invalidated!.status, 'blocked');
  assert.match(invalidated!.attempts[0].stages.at(-1)!.message!, /Candidate changed/);
});
