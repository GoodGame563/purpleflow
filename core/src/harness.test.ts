import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Orchestrator } from './orchestrator.js';
import { killGroup } from './proc.js';
import type { CoreSettings } from './types.js';
import { HarnessService, defaultHarnessWorkflow, graphGrant, validateHarnessWorkflow } from './harness.js';
import type { HarnessEdge, HarnessEvidence, HarnessGraph, HarnessRun, HarnessStageResult, HarnessWorkflow } from './model/harness.js';
import { compileGraph, frontier, returnPath } from './harness-graph.js';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');

type HarnessCliResponse = { ok: true; result: unknown } | { ok: false; error: string };
type GraphProgramTaskForTest = {
  stageId: string;
  executionId: string;
  cycle: number;
  grant: string;
  stage: Extract<HarnessWorkflow['stages'][number], { kind: 'program' }>;
};

function runHarnessCli(input: Record<string, unknown>): Promise<{ code: number | null; response: HarnessCliResponse }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(repositoryRoot, 'scripts', 'harness-run.ts')], {
      cwd: repositoryRoot,
      env: process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      try {
        resolve({ code, response: JSON.parse(stdout) as HarnessCliResponse });
      } catch (error) {
        reject(new Error(`Harness CLI emitted invalid JSON: ${stderr || stdout}`, { cause: error }));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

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

function graph(ids: string[], edges: HarnessEdge[] = []): HarnessGraph {
  const stages = ids.map((id) => {
    const stage = program('process.exit(0)').stages[0];
    if (stage.kind !== 'program') throw new Error('Program expected');
    return { ...stage, id, role: 'checks' as const };
  });
  return { version: 2, name: 'Проверки', stages, edges };
}

function programStage(id: string, script: string) {
  const stage = program(script).stages[0];
  if (stage.kind !== 'program') throw new Error('Program expected');
  return { ...stage, id, title: id, role: 'checks' as const };
}

function externalStage(id: string) {
  const stage = defaultHarnessWorkflow().stages.find((item) => item.role === 'checks');
  if (!stage || stage.kind !== 'external') throw new Error('External checks stage expected');
  return { ...stage, id, title: id };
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

test('Harness validates a finite graph return and rejects invalid topology or stages', async (t) => {
  const { service, project } = fixture(t);
  const g = graph(
    ['a', 'b'],
    [
      { from: 'a', to: 'b', on: 'pass' },
      { from: 'b', to: 'a', on: 'fail', maxReturns: 1 },
    ],
  );
  assert.deepEqual(validateHarnessWorkflow(g), g);
  assert.deepEqual(compileGraph(g), { order: ['a', 'b'], loops: new Map([['b', ['a', 'b']]]) });
  for (const maxReturns of [0, -1, 1.2, Infinity, '1', null]) {
    const invalid = { ...g, edges: [g.edges[0], { ...g.edges[1], maxReturns }] };
    assert.throws(() => validateHarnessWorkflow(invalid));
  }
  assert.throws(() => validateHarnessWorkflow({ ...g, edges: [g.edges[0], { from: 'b', to: 'a', on: 'fail' }] }));
  assert.throws(() => validateHarnessWorkflow({ ...g, edges: [...g.edges, { from: 'a', to: 'b', on: 'pass' }] }), /Duplicate/);
  assert.throws(() => validateHarnessWorkflow({ ...g, edges: [{ from: 'missing', to: 'b', on: 'pass' }] }), /edge/i);
  assert.throws(() => validateHarnessWorkflow({ ...g, edges: [{ ...g.edges[0], extra: true }] }), /edge/i);
  assert.doesNotThrow(() =>
    validateHarnessWorkflow(
      graph(
        ['constructor', 'b'],
        [
          { from: 'constructor', to: 'b', on: 'pass' },
          { from: 'b', to: 'constructor', on: 'fail', maxReturns: 1 },
        ],
      ),
    ),
  );
  assert.throws(
    () =>
      validateHarnessWorkflow(
        graph(
          ['a', 'b', 'c', 'd'],
          [
            { from: 'a', to: 'b', on: 'pass' },
            { from: 'b', to: 'c', on: 'pass' },
            { from: 'c', to: 'd', on: 'pass' },
            { from: 'c', to: 'a', on: 'fail', maxReturns: 1 },
            { from: 'd', to: 'b', on: 'fail', maxReturns: 1 },
          ],
        ),
      ),
    /overlap/,
  );
  assert.throws(
    () =>
      validateHarnessWorkflow(
        graph(
          ['a', 'b', 'c', 'd'],
          [
            { from: 'a', to: 'b', on: 'pass' },
            { from: 'b', to: 'c', on: 'pass' },
            { from: 'b', to: 'd', on: 'pass' },
            { from: 'c', to: 'a', on: 'fail', maxReturns: 1 },
          ],
        ),
      ),
    /branches at b/,
  );
  assert.throws(
    () =>
      validateHarnessWorkflow(
        graph(
          ['a', 'b', 'c', 'd'],
          [
            { from: 'a', to: 'b', on: 'pass' },
            { from: 'b', to: 'c', on: 'pass' },
            { from: 'd', to: 'c', on: 'fail' },
            { from: 'c', to: 'a', on: 'fail', maxReturns: 1 },
          ],
        ),
      ),
    /multiple direct inputs/,
  );
  assert.throws(
    () =>
      validateHarnessWorkflow(
        graph(
          ['a', 'b', 'c', 'd'],
          [
            { from: 'a', to: 'b', on: 'pass' },
            { from: 'b', to: 'c', on: 'pass' },
            { from: 'b', to: 'd', on: 'fail' },
            { from: 'c', to: 'a', on: 'fail', maxReturns: 1 },
          ],
        ),
      ),
    /alternate fail exit/,
  );
  const forbidden = graph(['agent']);
  const profileStage = defaultHarnessWorkflow().stages[0];
  if (profileStage.kind !== 'external') throw new Error('External profile expected');
  forbidden.stages[0] = {
    ...forbidden.stages[0],
    kind: 'agent',
    adapter: 'codex',
    isolation: 'project-only',
    profile: profileStage.profile,
  };
  assert.throws(() => validateHarnessWorkflow(forbidden), /Graph stages/);
  await assert.rejects(service.start(project, 'Unsaved graph is not trusted', g), /not trusted/);
});

test('Harness graph grants bind commands, arguments, permissions, timeouts and routes', () => {
  const g = graph(['a', 'b'], [{ from: 'a', to: 'b', on: 'pass' }]);
  assert.equal(graphGrant(g), graphGrant({ ...g, name: 'Another display name' }));
  assert.notEqual(graphGrant(g), graphGrant({ ...g, edges: [] }));
  assert.notEqual(graphGrant(g), graphGrant({ ...g, edges: [...g.edges, { from: 'b', to: 'a', on: 'fail', maxReturns: 1 }] }));
  const modified = structuredClone(g);
  const stage = modified.stages[0];
  if (stage.kind !== 'program') throw new Error('Program expected');
  stage.command += '-other';
  assert.notEqual(graphGrant(g), graphGrant(modified));
  const changedArgs = structuredClone(g);
  if (changedArgs.stages[0].kind !== 'program') throw new Error('Program expected');
  changedArgs.stages[0].args.push('--changed');
  assert.notEqual(graphGrant(g), graphGrant(changedArgs));
  const changedIsolation = structuredClone(g);
  if (changedIsolation.stages[0].kind !== 'program') throw new Error('Program expected');
  changedIsolation.stages[0].isolation = 'project-only';
  assert.notEqual(graphGrant(g), graphGrant(changedIsolation));
  const changedTimeout = structuredClone(g);
  changedTimeout.stages[0].timeoutMs += 1;
  assert.notEqual(graphGrant(g), graphGrant(changedTimeout));
  const changedRole = structuredClone(g);
  changedRole.stages[0].role = 'auditor';
  assert.notEqual(graphGrant(g), graphGrant(changedRole));

  const scoped = structuredClone(g);
  if (scoped.stages[0].kind !== 'program') throw new Error('Program expected');
  scoped.stages[0].pageImport = { version: 1, sourceId: 'source', accountId: 'account', streamId: 'stream' };
  assert.notEqual(graphGrant(g), graphGrant(scoped), 'page import scope participates in the executable grant');
  const changedScope = structuredClone(scoped);
  if (changedScope.stages[0].kind !== 'program') throw new Error('Program expected');
  changedScope.stages[0].pageImport!.sourceId = 'other-source';
  assert.notEqual(graphGrant(scoped), graphGrant(changedScope));
});

test('pageImport is closed v2 program metadata and execution refuses without an installed owner', async (t) => {
  const { service, project } = fixture(t);
  const workflow = graph(['a']);
  const stage = workflow.stages[0];
  if (stage.kind !== 'program') throw new Error('Program expected');
  stage.pageImport = { version: 1, sourceId: 'source', accountId: 'account', streamId: 'stream' };
  assert.deepEqual(validateHarnessWorkflow(workflow), workflow);

  for (const invalid of [
    { ...workflow, stages: [{ ...stage, pageImport: { ...stage.pageImport, extra: true } }] },
    { ...workflow, stages: [{ ...stage, pageImport: { ...stage.pageImport, version: 2 } }] },
    { ...workflow, stages: [{ ...stage, pageImport: { ...stage.pageImport, streamId: '' } }] },
    { ...workflow, stages: [{ ...externalStage('external'), pageImport: stage.pageImport }] },
    { ...workflow, version: 1, stages: [{ ...stage, pageImport: stage.pageImport }] },
  ]) {
    assert.throws(() => validateHarnessWorkflow(invalid));
  }

  await service.saveWorkflow(project, workflow);
  assert.equal((await service.list(project)).length, 0);
  await assert.rejects(
    service.start(project, 'Synthetic page import', workflow),
    (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === 'OWNER_UNAVAILABLE',
  );
  assert.equal((await service.list(project)).length, 0, 'refusal occurs before run creation or command launch');
});

test('Harness graph frontier joins branches, propagates skips, and counts bounded returns across cycles', () => {
  const g = graph(
    ['a', 'b', 'c', 'd'],
    [
      { from: 'a', to: 'b', on: 'pass' },
      { from: 'a', to: 'c', on: 'fail' },
      { from: 'b', to: 'd', on: 'pass' },
      { from: 'c', to: 'd', on: 'pass' },
    ],
  );
  const rows: HarnessStageResult[] = g.stages.map((s) => ({ stageId: s.id, status: 'pending', tools: [], artifacts: [] }));
  rows[0].status = 'passed';
  assert.deepEqual(frontier(g, rows), { ready: ['b'], skipped: ['c'] });
  assert.equal(rows[2].status, 'pending', 'frontier does not mutate supplied state');
  rows[1].status = 'failed';
  rows[2].status = 'skipped';
  assert.deepEqual(frontier(g, rows), { ready: [], skipped: ['d'] }, 'skips cascade through an unselected join');
  rows[1].status = 'passed';
  assert.deepEqual(frontier(g, rows), { ready: ['d'], skipped: [] }, 'a later terminal pass makes the join ready');

  const failureBranch = graph(
    ['gate', 'success', 'failure'],
    [
      { from: 'gate', to: 'success', on: 'pass' },
      { from: 'gate', to: 'failure', on: 'fail' },
    ],
  );
  const failedRows: HarnessStageResult[] = failureBranch.stages.map((s) => ({
    stageId: s.id,
    status: 'pending',
    tools: [],
    artifacts: [],
  }));
  failedRows[0].status = 'failed';
  assert.deepEqual(frontier(failureBranch, failedRows), { ready: ['failure'], skipped: ['success'] });

  const parallel = graph(
    ['root', 'left', 'right', 'join'],
    [
      { from: 'root', to: 'left', on: 'pass' },
      { from: 'root', to: 'right', on: 'pass' },
      { from: 'left', to: 'join', on: 'pass' },
      { from: 'right', to: 'join', on: 'pass' },
    ],
  );
  const peers: HarnessStageResult[] = parallel.stages.map((s) => ({ stageId: s.id, status: 'pending', tools: [], artifacts: [] }));
  peers[0].status = 'passed';
  assert.deepEqual(frontier(parallel, peers), { ready: ['left', 'right'], skipped: [] });
  peers[1].status = 'passed';
  peers[2].status = 'passed';
  assert.deepEqual(frontier(parallel, peers), { ready: ['join'], skipped: [] });

  const loop = graph(
    ['a', 'b'],
    [
      { from: 'a', to: 'b', on: 'pass' },
      { from: 'b', to: 'a', on: 'fail', maxReturns: 2 },
    ],
  );
  assert.deepEqual(returnPath(loop, [], 'b'), ['a', 'b']);
  const firstReturn: HarnessStageResult = { stageId: 'b', status: 'failed', returned: true, tools: [], artifacts: [] };
  assert.deepEqual(returnPath(loop, [{ cycle: 1, stages: [firstReturn] }], 'b'), ['a', 'b']);
  assert.deepEqual(
    returnPath(
      loop,
      [
        { cycle: 1, stages: [firstReturn] },
        { cycle: 2, stages: [{ ...firstReturn, returned: false }] },
        { cycle: 3, stages: [firstReturn] },
      ],
      'b',
    ),
    [],
  );
  const self = graph(['only'], [{ from: 'only', to: 'only', on: 'fail', maxReturns: 1 }]);
  assert.deepEqual(returnPath(self, [], 'only'), ['only']);
});

test('Harness retries known persisted graph failures in a fresh cycle', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = graph(['check']);
  await service.saveWorkflow(project, workflow);
  const runsDir = path.join(data, 'harness', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  for (const status of ['failed', 'blocked'] as const) {
    const id = `graph-${status}`;
    const run: HarnessRun = {
      id,
      projectPath: project,
      request: 'Do not replay this check',
      workflow,
      cycle: 1,
      status,
      stop: status,
      attempts: [
        {
          cycle: 1,
          stages: [
            {
              stageId: 'check',
              executionId: 'execution-1',
              status,
              tools: [],
              artifacts: [],
              finishedAt: '2026-12-02T00:00:00.000Z',
            },
          ],
        },
      ],
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      baseSha: git('rev-parse', 'HEAD'),
    };
    const file = path.join(runsDir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
    let result = await service.retry(id);
    while (result.status === 'running') {
      await delay(25);
      result = (await service.get(id))!;
    }
    assert.equal(result.status, 'passed');
    assert.equal(result.cycle, 2);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].stages[0].status, status);
    assert.notEqual(result.attempts[0].stages[0].executionId, result.attempts[1].stages[0].executionId);
  }
});

test('Harness marks every lost graph owner unknown and never retries interrupted work', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = graph(
    ['left', 'right', 'join'],
    [
      { from: 'left', to: 'join', on: 'pass' },
      { from: 'right', to: 'join', on: 'pass' },
    ],
  );
  const runsDir = path.join(data, 'harness', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const id = 'graph-lost-owners';
  const deadPid = 2147483647;
  const run: HarnessRun = {
    id,
    projectPath: project,
    request: 'Recover without replay',
    workflow,
    cycle: 1,
    status: 'running',
    ownerPid: deadPid,
    attempts: [
      {
        cycle: 1,
        stages: [
          {
            stageId: 'left',
            executionId: 'lost-left',
            status: 'running',
            ownerPid: deadPid,
            launchState: 'issued',
            tools: [],
            artifacts: [],
          },
          { stageId: 'right', executionId: 'lost-right', status: 'running', ownerPid: deadPid, tools: [], artifacts: [] },
          { stageId: 'join', executionId: 'pending-join', status: 'pending', tools: [], artifacts: [] },
        ],
      },
    ],
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    baseSha: git('rev-parse', 'HEAD'),
  };
  const file = path.join(runsDir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  const inspected = await service.get(id);
  assert.equal(inspected?.status, 'interrupted');
  assert.equal(inspected?.attempts[0].stages[0].unknown, true);
  assert.equal(inspected?.attempts[0].stages[1].unknown, true);
  assert.equal(inspected?.attempts[0].stages[0].status, 'blocked');
  assert.equal(inspected?.attempts[0].stages[1].status, 'blocked');
  assert.equal(inspected?.attempts[0].stages[2].status, 'skipped');
  const persisted = fs.readFileSync(file, 'utf8');
  await assert.rejects(service.retry(id), /manually verify|cannot retry/i);
  assert.equal(fs.readFileSync(file, 'utf8'), persisted);
  assert.equal(fs.existsSync(path.join(project, '.harness', 'join')), false);

  const partiallyLost = structuredClone(run);
  partiallyLost.id = 'graph-one-lost-owner';
  partiallyLost.ownerPid = process.pid;
  partiallyLost.attempts[0].stages[0].ownerPid = process.pid;
  partiallyLost.attempts[0].stages[1].ownerPid = deadPid;
  const partialFile = path.join(runsDir, `${partiallyLost.id}.json`);
  fs.writeFileSync(partialFile, JSON.stringify(partiallyLost, null, 2) + '\n');
  const partial = await service.get(partiallyLost.id);
  assert.equal(partial?.status, 'running');
  assert.equal(partial?.stop, 'interrupted');
  assert.equal(partial?.attempts[0].stages[0].status, 'running');
  assert.equal(partial?.attempts[0].stages[1].status, 'blocked');
  assert.equal(partial?.attempts[0].stages[1].unknown, true);
  assert.equal(partial?.attempts[0].stages[2].status, 'skipped');
});

test('Harness rejects a graph receipt after detecting a lost peer owner', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = graph(['receipt', 'lost', 'effect'], [{ from: 'receipt', to: 'effect', on: 'pass' }]);
  workflow.stages[0] = externalStage('receipt');
  workflow.stages[1] = programStage('lost', 'process.exit(0)');
  workflow.stages[2] = programStage('effect', "require('fs').writeFileSync('.harness/effect','x')");
  await service.saveWorkflow(project, workflow);
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(exited.status, 0);
  const deadPid = exited.pid;
  assert.ok(deadPid);
  const id = 'receipt-after-lost-peer';
  const run: HarnessRun = {
    id,
    projectPath: project,
    request: 'Do not continue after a lost owner',
    workflow,
    cycle: 1,
    status: 'running',
    ownerPid: deadPid,
    attempts: [
      {
        cycle: 1,
        stages: [
          { stageId: 'receipt', executionId: 'receipt-1', status: 'waiting', tools: [], artifacts: [] },
          { stageId: 'lost', executionId: 'lost-1', status: 'running', ownerPid: deadPid, tools: [], artifacts: [] },
          { stageId: 'effect', executionId: 'effect-1', status: 'pending', tools: [], artifacts: [] },
        ],
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    baseSha: git('rev-parse', 'HEAD'),
  };
  const file = path.join(data, 'harness', 'runs', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  const evidence = receipt(run, 'session', run.baseSha!);
  evidence.executionId = 'receipt-1';
  await assert.rejects(service.evidence(id, 'receipt', evidence), /stale|unexpected/i);
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8')) as HarnessRun;
  assert.equal(persisted.status, 'interrupted');
  assert.equal(persisted.attempts[0].stages[1].unknown, true);
  assert.equal(persisted.attempts[0].stages[2].status, 'skipped');
  assert.equal(fs.existsSync(path.join(project, '.harness', 'effect')), false);
});

test('Harness storage faults stay running through child close and recover each sibling without replay', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = graph(
    ['receipt', 'fast', 'slow', 'join'],
    [
      { from: 'receipt', to: 'join', on: 'pass' },
      { from: 'fast', to: 'join', on: 'pass' },
      { from: 'slow', to: 'join', on: 'pass' },
    ],
  );
  workflow.stages[0] = externalStage('receipt');
  const gated = (id: string, report: boolean) =>
    `const f=require('fs');f.writeFileSync('.harness/${id}-pid',String(process.pid));${report ? "console.log('ready');" : ''}const timer=setInterval(()=>{console.log('tick');f.appendFileSync('.harness/${id}-heartbeat','x');if(f.existsSync('.harness/release-${id}')){clearInterval(timer);f.writeFileSync('.harness/${id}-closed','x')}},20)`;
  workflow.stages[1] = programStage('fast', gated('fast', true));
  workflow.stages[2] = programStage('slow', gated('slow', false));
  workflow.stages[1].timeoutMs = 60000;
  workflow.stages[2].timeoutMs = 60000;
  workflow.stages[3] = programStage('join', "require('fs').writeFileSync('.harness/join','x')");
  await service.saveWorkflow(project, workflow);

  const prototype = Object.getPrototypeOf(service);
  const writeDescriptor = Object.getOwnPropertyDescriptor(prototype, 'writeRun');
  const executeDescriptor = Object.getOwnPropertyDescriptor(prototype, 'executeGraphProgram');
  assert.equal(typeof writeDescriptor?.value, 'function');
  assert.equal(typeof executeDescriptor?.value, 'function');
  const realWrite = writeDescriptor!.value.bind(service) as (run: HarnessRun) => void;
  const realExecute = executeDescriptor!.value.bind(service) as (
    id: string,
    task: {
      stageId: string;
      executionId: string;
      stage: Extract<HarnessWorkflow['stages'][number], { kind: 'program' }>;
    },
  ) => Promise<void>;
  let failWrites = false;
  let failures = 0;
  const executions: Promise<void>[] = [];
  Object.defineProperty(service, 'writeRun', {
    value: (run: HarnessRun) => {
      if (failWrites) {
        failures++;
        throw new Error('injected temporary storage fault');
      }
      realWrite(run);
    },
  });
  Object.defineProperty(service, 'executeGraphProgram', {
    value: (
      id: string,
      task: {
        stageId: string;
        executionId: string;
        stage: Extract<HarnessWorkflow['stages'][number], { kind: 'program' }>;
      },
    ) => {
      const execution = realExecute(id, task);
      executions.push(execution);
      return execution;
    },
  });
  Object.defineProperty(service, 'requestGraphStop', { value: () => {} });

  const run = await service.begin(project, 'Keep active programs running until close after storage faults', workflow);
  t.after(async () => {
    if (fs.existsSync(path.join(project, '.harness')))
      for (const id of ['fast', 'slow']) fs.writeFileSync(path.join(project, '.harness', `release-${id}`), 'x');
    await killGroup(`harness-${run.id}`);
  });
  const release = (id: string) => fs.writeFileSync(path.join(project, '.harness', `release-${id}`), 'x');
  const waitFor = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 1000 && !condition(); attempt++) await delay(10);
    assert.ok(condition(), 'condition did not become true before the timeout');
  };

  await waitFor(
    () => fs.existsSync(path.join(project, '.harness', 'fast-pid')) && fs.existsSync(path.join(project, '.harness', 'slow-pid')),
  );
  await delay(200);
  assert.ok(
    fs.existsSync(path.join(project, '.harness', 'fast-heartbeat')) && fs.existsSync(path.join(project, '.harness', 'slow-heartbeat')),
    JSON.stringify(await service.get(run.id), null, 2),
  );
  failWrites = true;
  await waitFor(() => failures > 0);
  failWrites = false;
  const recovered = await service.get(run.id);
  assert.equal(recovered?.status, 'running', JSON.stringify(recovered, null, 2));
  assert.equal(recovered?.stop, 'interrupted');
  assert.match(recovered?.storageFault ?? '', /temporary storage fault/);
  const fastRow = recovered!.attempts[0].stages.find((result) => result.stageId === 'fast')!;
  const slowRow = recovered!.attempts[0].stages.find((result) => result.stageId === 'slow')!;
  assert.equal(fastRow.status, 'running');
  assert.equal(fastRow.finishedAt, undefined);
  assert.equal(slowRow.status, 'running');
  assert.equal(recovered?.attempts[0].stages.find((result) => result.stageId === 'receipt')?.status, 'skipped');
  assert.equal(recovered?.attempts[0].stages.find((result) => result.stageId === 'join')?.status, 'skipped');
  const fastHeartbeat = path.join(project, '.harness', 'fast-heartbeat');
  const before = fs.readFileSync(fastHeartbeat, 'utf8').length;
  await delay(60);
  assert.ok(fs.readFileSync(fastHeartbeat, 'utf8').length > before, 'a stop request must not be treated as child settlement');

  const reopened = new HarnessService(data);
  const gateReceipt = receipt(run, 'session', git('rev-parse', 'HEAD'));
  gateReceipt.executionId = run.attempts[0].stages[0].executionId;
  const [snapshot, rejectedReceipt] = await Promise.allSettled([reopened.get(run.id), reopened.evidence(run.id, 'receipt', gateReceipt)]);
  assert.equal(snapshot.status, 'fulfilled');
  if (snapshot.status === 'fulfilled') assert.equal(snapshot.value?.status, 'running');
  assert.equal(rejectedReceipt.status, 'rejected');
  assert.equal(fs.existsSync(path.join(project, '.harness', 'join')), false);

  const failuresBeforeFastSettlement = failures;
  failWrites = true;
  release('fast');
  await waitFor(() => fs.existsSync(path.join(project, '.harness', 'fast-closed')));
  await executions[0];
  await waitFor(() => failures >= failuresBeforeFastSettlement + 2);
  failWrites = false;
  const oneSettled = await service.get(run.id);
  assert.equal(oneSettled?.status, 'running');
  const fastSettled = oneSettled!.attempts[0].stages.find((result) => result.stageId === 'fast')!;
  const slowStillRunning = oneSettled!.attempts[0].stages.find((result) => result.stageId === 'slow')!;
  assert.equal(
    fastSettled.status,
    'blocked',
    JSON.stringify({
      run: oneSettled,
      retainedLock: fs.existsSync(`${path.join(data, 'harness', 'runs', `${run.id}.json`)}.lock`),
    }),
  );
  assert.equal(fastSettled.unknown, true);
  assert.equal(fastSettled.exitCode, 0);
  assert.match(fastSettled.stdout ?? '', /ready/);
  assert.equal(slowStillRunning.status, 'running');
  assert.equal(slowStillRunning.finishedAt, undefined);
  assert.equal(oneSettled?.attempts[0].stages.find((result) => result.stageId === 'join')?.status, 'skipped');
  const secondServiceView = await reopened.get(run.id);
  assert.equal(secondServiceView?.status, 'running');
  assert.equal(secondServiceView?.storageFault, oneSettled?.storageFault);

  release('slow');
  await Promise.all(executions);
  const final = await reopened.get(run.id);
  assert.equal(final?.status, 'interrupted');
  assert.equal(final?.stop, 'interrupted');
  assert.equal(final?.storageFault, oneSettled?.storageFault);
  assert.equal(final?.attempts[0].stages.find((result) => result.stageId === 'slow')?.status, 'blocked');
  assert.equal(final?.attempts[0].stages.find((result) => result.stageId === 'slow')?.unknown, true);
  await assert.rejects(reopened.retry(run.id), /interrupted|unknown|cannot retry|storage fault/i);
  assert.equal(fs.existsSync(path.join(project, '.harness', 'join')), false);
});

test('Harness rejects running graph rows without an owner PID without rewriting the file', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = graph(['check']);
  const id = 'missing-graph-owner-pid';
  const run: HarnessRun = {
    id,
    projectPath: project,
    request: 'Reject malformed owner state',
    workflow,
    cycle: 1,
    status: 'running',
    attempts: [{ cycle: 1, stages: [{ stageId: 'check', executionId: 'missing-owner', status: 'running', tools: [], artifacts: [] }] }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    baseSha: git('rev-parse', 'HEAD'),
  };
  const file = path.join(data, 'harness', 'runs', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(service.get(id), /Running graph stage has no owner PID/i);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('Harness storage faults preserve only durably saved return segments and never launch reserved work', async (t) => {
  for (const persistBeforeThrow of [false, true]) {
    const { service, project } = fixture(t);
    const workflow = graph(['check'], [{ from: 'check', to: 'check', on: 'fail', maxReturns: 1 }]);
    workflow.stages[0] = programStage(
      'check',
      "const f=require('fs');f.appendFileSync('.harness/launch-count','x');f.writeFileSync('.harness/started','x');const timer=setInterval(()=>{if(f.existsSync('.harness/release')){clearInterval(timer);f.writeFileSync('.harness/closed','x');process.exit(1)}},10)",
    );
    await service.saveWorkflow(project, workflow);
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), 'writeRun');
    const executeDescriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), 'executeGraphProgram');
    assert.equal(typeof descriptor?.value, 'function');
    assert.equal(typeof executeDescriptor?.value, 'function');
    const realWrite = descriptor!.value.bind(service) as (run: HarnessRun) => void;
    let failWrites = false;
    let failures = 0;
    Object.defineProperty(service, 'writeRun', {
      value: (run: HarnessRun) => {
        if (failWrites) {
          failures++;
          if (persistBeforeThrow) realWrite(run);
          throw new Error('injected return transition write fault');
        }
        realWrite(run);
      },
    });
    Object.defineProperty(service, 'requestGraphStop', { value: () => {} });
    const launches: string[] = [];
    const realExecute = executeDescriptor!.value.bind(service) as (
      id: string,
      task: { stageId: string; executionId: string; stage: Extract<HarnessWorkflow['stages'][number], { kind: 'program' }> },
    ) => Promise<void>;
    Object.defineProperty(service, 'executeGraphProgram', {
      value: (
        id: string,
        task: { stageId: string; executionId: string; stage: Extract<HarnessWorkflow['stages'][number], { kind: 'program' }> },
      ) => {
        launches.push(task.executionId);
        return realExecute(id, task);
      },
    });

    const run = await service.begin(project, 'Do not launch a failed return transition', workflow);
    t.after(async () => {
      if (fs.existsSync(path.join(project, '.harness'))) fs.writeFileSync(path.join(project, '.harness', 'release'), 'x');
      await killGroup(`harness-${run.id}`);
    });
    const waitFor = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !condition(); attempt++) await delay(10);
      assert.ok(condition(), 'condition did not become true before the timeout');
    };
    await waitFor(() => fs.existsSync(path.join(project, '.harness', 'started')));
    failWrites = true;
    fs.writeFileSync(path.join(project, '.harness', 'release'), 'x');
    await waitFor(() => failures >= 2);
    failWrites = false;
    const recovered = await service.get(run.id);
    assert.equal(recovered?.status, 'interrupted');
    assert.equal(recovered?.stop, 'interrupted');
    assert.ok(recovered?.storageFault);
    assert.equal(launches.length, 1);
    assert.equal(fs.readFileSync(path.join(project, '.harness', 'launch-count'), 'utf8'), 'x');
    const rows = recovered!.attempts[0].stages;
    if (persistBeforeThrow) {
      assert.equal(rows.length, 2);
      assert.equal(rows[0].status, 'failed');
      assert.equal(rows[0].returned, true);
      assert.equal(rows[1].status, 'skipped');
    } else {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'blocked');
      assert.equal(rows[0].returned, undefined);
      assert.equal(rows[0].unknown, true);
    }
    await assert.rejects(service.retry(run.id), /interrupted|unknown|cannot retry|storage fault/i);
  }
});

test('Harness stop wins before reserved launch and a delayed duplicate gate has no effect', async (t) => {
  const { service, project, data } = fixture(t);
  const workflow = graph(['receipt', 'effect']);
  workflow.stages[0] = externalStage('receipt');
  workflow.stages[1] = programStage('effect', "require('fs').appendFileSync('.harness/effect-count','x')");
  await service.saveWorkflow(project, workflow);

  const prototype = Object.getPrototypeOf(service);
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'executeGraphProgram');
  assert.equal(typeof descriptor?.value, 'function');
  const realExecute = descriptor!.value.bind(service) as (id: string, task: GraphProgramTaskForTest) => Promise<void>;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => (releaseGate = resolve));
  let task: GraphProgramTaskForTest | undefined;
  let execution: Promise<void> | undefined;
  Object.defineProperty(service, 'executeGraphProgram', {
    value: (id: string, reserved: GraphProgramTaskForTest) => {
      task = reserved;
      execution = (async () => {
        await gate;
        await realExecute(id, reserved);
      })();
      return execution;
    },
  });

  const run = await service.begin(project, 'Stop before the reservation is issued', workflow);
  t.after(async () => {
    releaseGate();
    await execution;
    await killGroup(`harness-${run.id}`);
  });
  for (let attempt = 0; attempt < 100 && !task; attempt++) await delay(10);
  assert.ok(task);
  const reopened = new HarnessService(data);
  const receiptEvidence = receipt(run, 'session', run.baseSha!, 'fail');
  receiptEvidence.executionId = run.attempts[0].stages.find((row) => row.stageId === 'receipt')!.executionId;
  const stopped = await reopened.evidence(run.id, 'receipt', receiptEvidence);
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.attempts[0].stages.find((row) => row.stageId === 'effect')?.status, 'skipped');
  releaseGate();
  await execution;
  const final = await reopened.get(run.id);
  assert.equal(final?.status, 'failed');
  assert.equal(fs.existsSync(path.join(project, '.harness', 'effect-count')), false);
});

test('Harness issued child settles when a later receipt stops the graph', async (t) => {
  const { service, project, data } = fixture(t);
  const workflow = graph(['receipt', 'worker', 'after'], [{ from: 'worker', to: 'after', on: 'pass' }]);
  workflow.stages[0] = externalStage('receipt');
  workflow.stages[1] = programStage(
    'worker',
    "const f=require('fs');f.writeFileSync('.harness/started','x');const timer=setInterval(()=>{if(f.existsSync('.harness/release')){clearInterval(timer);f.writeFileSync('.harness/closed','x')}},10)",
  );
  workflow.stages[2] = programStage('after', "require('fs').writeFileSync('.harness/after','x')");
  workflow.stages[1].timeoutMs = 60000;
  await service.saveWorkflow(project, workflow);
  const run = await service.begin(project, 'Keep a spawned child live until its receipt stops the graph', workflow);
  t.after(async () => {
    if (fs.existsSync(project)) {
      fs.mkdirSync(path.join(project, '.harness'), { recursive: true });
      fs.writeFileSync(path.join(project, '.harness', 'release'), 'x');
    }
    await killGroup(`harness-${run.id}`);
  });
  for (let attempt = 0; attempt < 300 && !fs.existsSync(path.join(project, '.harness', 'started')); attempt++) await delay(10);
  assert.ok(fs.existsSync(path.join(project, '.harness', 'started')));
  const reopened = new HarnessService(data);
  const receiptEvidence = receipt(run, 'session', run.baseSha!, 'fail');
  receiptEvidence.executionId = run.attempts[0].stages.find((row) => row.stageId === 'receipt')!.executionId;
  const stopped = await reopened.evidence(run.id, 'receipt', receiptEvidence);
  assert.equal(stopped.status, 'running');
  assert.equal(stopped.stop, 'failed');
  assert.equal(stopped.attempts[0].stages.find((row) => row.stageId === 'worker')?.launchState, 'issued');
  assert.equal(stopped.attempts[0].stages.find((row) => row.stageId === 'after')?.status, 'skipped');
  assert.equal(fs.existsSync(path.join(project, '.harness', 'closed')), false);
  fs.writeFileSync(path.join(project, '.harness', 'release'), 'x');
  let final = await reopened.get(run.id);
  for (let attempt = 0; attempt < 300 && final?.status === 'running'; attempt++) {
    await delay(10);
    final = await reopened.get(run.id);
  }
  assert.equal(
    final?.status,
    'failed',
    JSON.stringify({
      status: final?.status,
      stop: final?.stop,
      storageFault: final?.storageFault,
      worker: final?.attempts[0].stages.find((row) => row.stageId === 'worker'),
      after: final?.attempts[0].stages.find((row) => row.stageId === 'after'),
    }),
  );
  assert.equal(final?.attempts[0].stages.find((row) => row.stageId === 'worker')?.status, 'passed');
  assert.equal(final?.attempts[0].stages.find((row) => row.stageId === 'after')?.status, 'skipped');
  assert.equal(fs.existsSync(path.join(project, '.harness', 'closed')), true);
  assert.equal(fs.existsSync(path.join(project, '.harness', 'after')), false);
});

test('Harness launch gate rechecks saved trust, HEAD and dirty worktree after reservation', async (t) => {
  for (const change of ['trust', 'head', 'dirty'] as const) {
    const { service, project } = fixture(t);
    const workflow = graph(['effect']);
    workflow.stages[0] = programStage('effect', "require('fs').writeFileSync('.harness/launched','x')");
    await service.saveWorkflow(project, workflow);
    const prototype = Object.getPrototypeOf(service);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'executeGraphProgram');
    assert.equal(typeof descriptor?.value, 'function');
    const realExecute = descriptor!.value.bind(service) as (id: string, task: GraphProgramTaskForTest) => Promise<void>;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => (releaseGate = resolve));
    let execution: Promise<void> | undefined;
    Object.defineProperty(service, 'executeGraphProgram', {
      value: (id: string, task: GraphProgramTaskForTest) => {
        execution = (async () => {
          await gate;
          await realExecute(id, task);
        })();
        return execution;
      },
    });

    const run = await service.begin(project, `Reject a ${change} change after reservation`, workflow);
    t.after(async () => {
      releaseGate();
      await execution;
      await killGroup(`harness-${run.id}`);
    });
    while (!execution) await delay(5);
    if (change === 'trust') {
      const changed = structuredClone(workflow);
      const stage = changed.stages[0];
      if (stage.kind !== 'program') throw new Error('Program expected');
      stage.args.push('newly trusted argument');
      await service.saveWorkflow(project, changed);
    } else if (change === 'head') {
      fs.writeFileSync(path.join(project, 'source.txt'), 'committed change');
      const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
      git('add', 'source.txt');
      git('commit', '-m', 'change HEAD before graph issue');
    } else {
      fs.writeFileSync(path.join(project, 'source.txt'), 'uncommitted change');
    }
    releaseGate();
    await execution;
    const final = await service.get(run.id);
    assert.equal(final?.status, 'blocked', change);
    assert.equal(final?.stop, 'blocked', change);
    assert.equal(final?.attempts[0].stages[0].status, 'skipped', change);
    assert.equal(fs.existsSync(path.join(project, '.harness', 'launched')), false, change);
  }
});

test('Harness unresolved storage writes fence other services until the owner reconciles', async (t) => {
  const { service, project, data } = fixture(t);
  const workflow = graph(['receipt', 'effect']);
  workflow.stages[0] = externalStage('receipt');
  workflow.stages[1] = programStage('effect', "require('fs').writeFileSync('.harness/effect','x')");
  await service.saveWorkflow(project, workflow);
  const prototype = Object.getPrototypeOf(service);
  const executeDescriptor = Object.getOwnPropertyDescriptor(prototype, 'executeGraphProgram');
  const writeDescriptor = Object.getOwnPropertyDescriptor(prototype, 'writeRun');
  const fenceDescriptor = Object.getOwnPropertyDescriptor(prototype, 'writeGraphFence');
  assert.equal(typeof executeDescriptor?.value, 'function');
  assert.equal(typeof writeDescriptor?.value, 'function');
  assert.equal(typeof fenceDescriptor?.value, 'function');
  const realExecute = executeDescriptor!.value.bind(service) as (id: string, task: GraphProgramTaskForTest) => Promise<void>;
  const realWrite = writeDescriptor!.value.bind(service) as (run: HarnessRun) => void;
  const realFence = fenceDescriptor!.value.bind(service) as (run: HarnessRun) => void;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => (releaseGate = resolve));
  let execution: Promise<void> | undefined;
  Object.defineProperty(service, 'executeGraphProgram', {
    value: (id: string, task: GraphProgramTaskForTest) => {
      execution = (async () => {
        await gate;
        await realExecute(id, task);
      })();
      return execution;
    },
  });
  const run = await service.begin(project, 'Do not admit writes behind a failed fence', workflow);
  t.after(async () => {
    releaseGate();
    await execution;
    await killGroup(`harness-${run.id}`);
  });
  while (!execution) await delay(5);
  let failStorage = true;
  Object.defineProperty(service, 'writeRun', {
    value: (value: HarnessRun) => {
      if (failStorage) throw new Error('injected durable write failure');
      realWrite(value);
    },
  });
  Object.defineProperty(service, 'writeGraphFence', {
    value: (value: HarnessRun) => {
      if (failStorage) throw new Error('injected fence creation failure');
      realFence(value);
    },
  });
  const receiptEvidence = receipt(run, 'session', run.baseSha!, 'fail');
  receiptEvidence.executionId = run.attempts[0].stages.find((row) => row.stageId === 'receipt')!.executionId;
  await assert.rejects(service.evidence(run.id, 'receipt', receiptEvidence), /fence creation failure/);
  const reopened = new HarnessService(data);
  await assert.rejects(reopened.evidence(run.id, 'receipt', { ...receiptEvidence, verdict: 'pass' }), /unresolved|busy|ambiguous/i);
  await assert.rejects(reopened.retry(run.id), /unresolved|busy|ambiguous/i);

  const runFile = path.join(data, 'harness', 'runs', `${run.id}.json`);
  const beforeQuarantine = fs.readFileSync(runFile, 'utf8');
  const quarantined = await reopened.get(run.id);
  assert.match(quarantined?.quarantineReason ?? '', /read-only snapshot|verify command effects/i);
  assert.match(quarantined?.quarantineReason ?? '', /effect\//i);
  assert.equal(fs.readFileSync(runFile, 'utf8'), beforeQuarantine);
  failStorage = false;
  const recovered = await service.get(run.id);
  assert.equal(recovered?.status, 'interrupted');
  assert.equal(recovered?.storageFault, 'injected fence creation failure');
  assert.equal(recovered?.attempts[0].stages.find((row) => row.stageId === 'effect')?.status, 'skipped');
  releaseGate();
  await execution;
  assert.equal(fs.existsSync(path.join(project, '.harness', 'effect')), false);
});

test('Harness graph lock contention waits through another service receipt save', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = graph(
    ['left', 'right', 'join'],
    [
      { from: 'left', to: 'join', on: 'pass' },
      { from: 'right', to: 'join', on: 'pass' },
    ],
  );
  workflow.stages[0] = externalStage('left');
  workflow.stages[1] = externalStage('right');
  workflow.stages[2] = programStage('join', "require('fs').writeFileSync('.harness/join','x')");
  const waiting = await trustedStart(service, project, 'Keep a short graph transition lock', workflow);
  const rows = waiting.attempts[0].stages;
  const left = receipt(waiting, 'left', git('rev-parse', 'HEAD'));
  left.executionId = rows.find((row) => row.stageId === 'left')!.executionId;
  const right = { ...left, actor: 'right', executionId: rows.find((row) => row.stageId === 'right')!.executionId };

  const realRevision = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), 'revision')!.value.bind(service) as (
    projectPath: string,
  ) => Promise<{ sha: string; clean: boolean }>;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const reached = new Promise<void>((resolve) => (entered = resolve));
  let hold = true;
  Object.defineProperty(service, 'revision', {
    value: async (projectPath: string) => {
      if (hold) {
        hold = false;
        entered();
        await gate;
      }
      return realRevision(projectPath);
    },
  });

  const first = service.evidence(waiting.id, 'left', left);
  t.after(() => release());
  await reached;
  const lockFile = path.join(data, 'harness', 'runs', `${waiting.id}.json.lock`);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), `${process.pid}\nHARNESS_GRAPH_V2`);
  const secondService = new HarnessService(data);
  let secondSettled = false;
  const second = secondService.evidence(waiting.id, 'right', right).finally(() => (secondSettled = true));
  await delay(80);
  assert.equal(secondSettled, false, 'the second service should wait while the first receipt owns the lock');
  release();
  await Promise.all([first, second]);
  let final = await service.get(waiting.id);
  for (let attempt = 0; attempt < 100 && final?.status === 'running'; attempt++) {
    await delay(10);
    final = await service.get(waiting.id);
  }
  assert.equal(final?.status, 'passed');
  assert.equal(final?.attempts[0].stages.find((row) => row.stageId === 'left')?.evidence?.actor, 'left');
  assert.equal(final?.attempts[0].stages.find((row) => row.stageId === 'right')?.evidence?.actor, 'right');
  assert.equal(fs.readFileSync(path.join(project, '.harness', 'join'), 'utf8'), 'x');
});

test('Harness dead v2 graph locks quarantine snapshots without mutation or replay', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = graph(['receipt', 'effect'], [{ from: 'receipt', to: 'effect', on: 'pass' }]);
  workflow.stages[0] = externalStage('receipt');
  workflow.stages[1] = programStage('effect', "require('fs').writeFileSync('.harness/effect','x')");
  const run = await trustedStart(service, project, 'Keep ambiguous v2 lock quarantined', workflow);
  const evidence = receipt(run, 'session', git('rev-parse', 'HEAD'));
  evidence.executionId = run.attempts[0].stages[0].executionId;
  const runFile = path.join(data, 'harness', 'runs', `${run.id}.json`);
  const lockFile = `${runFile}.lock`;
  const runBefore = fs.readFileSync(runFile, 'utf8');
  const ambiguousHeaders = ['2147483647\nHARNESS_GRAPH_V2', '2147483647', '', '2147483647\nPARTIAL'];
  for (const header of ambiguousHeaders) {
    fs.writeFileSync(lockFile, header);
    const snapshot = await new HarnessService(data).get(run.id);
    assert.ok(snapshot?.quarantineReason);
    assert.match(snapshot.quarantineReason, /read-only snapshot|manual verification|ambiguous/i);
    assert.equal(fs.readFileSync(lockFile, 'utf8'), header);
    assert.equal(fs.readFileSync(runFile, 'utf8'), runBefore);
    if (header === ambiguousHeaders[0]) {
      await assert.rejects(new HarnessService(data).evidence(run.id, 'receipt', evidence), /quarantined|manual verification|ambiguous/i);
      await assert.rejects(new HarnessService(data).retry(run.id), /quarantined|manual verification|ambiguous/i);
    }
    assert.equal(fs.existsSync(path.join(project, '.harness', 'effect')), false);
  }
});

test('Harness only recovers a dead PID-only lock for a validated v1 run', async (t) => {
  const { service, project, data } = fixture(t);
  const run = await service.start(project, 'Keep confirmed v1 stale-lock recovery', defaultHarnessWorkflow());
  assert.equal(run.workflow.version, 1);
  assert.equal(run.status, 'waiting');
  const lockFile = path.join(data, 'harness', 'runs', `${run.id}.json.lock`);
  fs.writeFileSync(lockFile, '2147483647');
  const recovered = await new HarnessService(data).get(run.id);
  assert.equal(recovered?.status, 'waiting');
  assert.equal(recovered?.quarantineReason, undefined);
  assert.equal(fs.existsSync(lockFile), false);
});

test('Harness duplicate graph launch gates issue one process exactly once', async (t) => {
  const { service, project } = fixture(t);
  const workflow = graph(['effect']);
  workflow.stages[0] = programStage('effect', "require('fs').appendFileSync('.harness/launch-count','x')");
  await service.saveWorkflow(project, workflow);
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), 'executeGraphProgram');
  assert.equal(typeof descriptor?.value, 'function');
  const realExecute = descriptor!.value.bind(service) as (id: string, task: GraphProgramTaskForTest) => Promise<void>;
  Object.defineProperty(service, 'executeGraphProgram', {
    value: (id: string, task: GraphProgramTaskForTest) => Promise.all([realExecute(id, task), realExecute(id, task)]),
  });
  const run = await service.start(project, 'Issue once despite duplicate callbacks', workflow);
  assert.equal(run.status, 'passed');
  assert.equal(fs.readFileSync(path.join(project, '.harness', 'launch-count'), 'utf8'), 'x');
});

test('Harness stale-cycle reservation callback cannot issue after retry', async (t) => {
  const { service, project } = fixture(t);
  const workflow = graph(['receipt', 'effect']);
  workflow.stages[0] = externalStage('receipt');
  workflow.stages[1] = programStage('effect', "require('fs').appendFileSync('.harness/launch-count','x')");
  await service.saveWorkflow(project, workflow);
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), 'executeGraphProgram');
  assert.equal(typeof descriptor?.value, 'function');
  const realExecute = descriptor!.value.bind(service) as (id: string, task: GraphProgramTaskForTest) => Promise<void>;
  const gates: { task: GraphProgramTaskForTest; release: () => void; execution: Promise<void> }[] = [];
  Object.defineProperty(service, 'executeGraphProgram', {
    value: (id: string, task: GraphProgramTaskForTest) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const execution = (async () => {
        await gate;
        await realExecute(id, task);
      })();
      gates.push({ task, release, execution });
      return execution;
    },
  });
  const run = await service.begin(project, 'Ignore the delayed callback from the previous cycle', workflow);
  t.after(async () => {
    for (const gate of gates) gate.release();
    await Promise.all(gates.map((gate) => gate.execution));
    await killGroup(`harness-${run.id}`);
  });
  for (let attempt = 0; attempt < 100 && gates.length < 1; attempt++) await delay(10);
  assert.equal(gates.length, 1);
  const failReceipt = receipt(run, 'session', run.baseSha!, 'fail');
  failReceipt.executionId = run.attempts[0].stages.find((row) => row.stageId === 'receipt')!.executionId;
  await service.evidence(run.id, 'receipt', failReceipt);
  const retryResult = await service.retry(run.id);
  assert.equal(retryResult.cycle, 2);
  for (let attempt = 0; attempt < 100 && gates.length < 2; attempt++) await delay(10);
  assert.equal(gates.length, 2);
  assert.notEqual(gates[0].task.executionId, gates[1].task.executionId);
  gates[0].release();
  await gates[0].execution;
  assert.equal(fs.existsSync(path.join(project, '.harness', 'launch-count')), false);
  gates[1].release();
  await gates[1].execution;
  let final = await service.get(run.id);
  for (let attempt = 0; attempt < 100 && final?.status === 'running'; attempt++) {
    await delay(10);
    final = await service.get(run.id);
  }
  assert.equal(final?.status, 'waiting');
  assert.equal(fs.readFileSync(path.join(project, '.harness', 'launch-count'), 'utf8'), 'x');
});

test('Harness graph receipts require the current execution ID after return and service restart', async (t) => {
  const { service, project, data, git } = fixture(t);
  const g = graph(['checks'], [{ from: 'checks', to: 'checks', on: 'fail', maxReturns: 1 }]);
  g.stages[0] = externalStage('checks');
  await service.saveWorkflow(project, g);
  const run = await service.start(project, 'Address each external pass', g);
  assert.equal(run.status, 'waiting');
  const old = receipt(run, 'session', git('rev-parse', 'HEAD'), 'fail');
  old.executionId = run.attempts[0].stages[0].executionId;
  const returned = await service.evidence(run.id, 'checks', old);
  assert.equal(returned.status, 'waiting');
  const next = returned.attempts[0].stages.at(-1)!;
  assert.equal(next.status, 'waiting');
  assert.notEqual(next.executionId, old.executionId);
  const reopened = new HarnessService(data);
  const beforeStale = fs.readFileSync(path.join(data, 'harness', 'runs', `${run.id}.json`), 'utf8');
  await assert.rejects(reopened.evidence(run.id, 'checks', old), /stale|unexpected/i);
  assert.equal(fs.readFileSync(path.join(data, 'harness', 'runs', `${run.id}.json`), 'utf8'), beforeStale);
  const fresh = { ...old, executionId: next.executionId, verdict: 'pass' as const };
  const completed = await reopened.evidence(run.id, 'checks', fresh);
  assert.equal(completed.status, 'passed');
  assert.equal(completed.attempts[0].stages.length, 2);
  assert.equal(completed.attempts[0].stages[0].returned, true);
});

test('Harness blocks a waiting graph when its source SHA changes', async (t) => {
  const { service, project, git } = fixture(t);
  const workflow = graph(['checks']);
  workflow.stages[0] = externalStage('checks');
  const run = await service.start(project, 'Keep the waiting graph on its source SHA', workflow);
  assert.equal(run.status, 'waiting');
  fs.writeFileSync(path.join(project, 'source.txt'), 'dirty while waiting');
  const inspected = await service.get(run.id);
  assert.equal(inspected?.status, 'blocked');
  assert.equal(inspected?.attempts[0].stages[0].status, 'skipped');
  const old = receipt(run, 'session', git('rev-parse', 'HEAD'));
  old.executionId = run.attempts[0].stages[0].executionId;
  await assert.rejects(service.evidence(run.id, 'checks', old), /stale|unexpected/i);
  assert.equal(fs.existsSync(path.join(project, '.harness', 'join')), false);
});

test('Harness return limits remain spent after a failed cycle is retried', async (t) => {
  const { service, project, git } = fixture(t);
  const workflow = graph(['checks'], [{ from: 'checks', to: 'checks', on: 'fail', maxReturns: 1 }]);
  workflow.stages[0] = externalStage('checks');
  await service.saveWorkflow(project, workflow);
  let run = await service.start(project, 'Keep graph return usage across retries', workflow);
  const failWaiting = async (current: HarnessRun) => {
    const evidence = receipt(
      current,
      `session-${current.cycle}-${current.attempts.at(-1)!.stages.length}`,
      git('rev-parse', 'HEAD'),
      'fail',
    );
    evidence.executionId = current.attempts.at(-1)!.stages.at(-1)!.executionId;
    return service.evidence(current.id, 'checks', evidence);
  };
  run = await failWaiting(run);
  assert.equal(run.status, 'waiting');
  run = await failWaiting(run);
  assert.equal(run.status, 'failed');
  assert.equal(run.attempts[0].stages[0].returned, true);
  assert.match(run.attempts[0].stages[1].message!, /предел возвратов 1 исчерпан/i);

  run = await service.retry(run.id);
  assert.equal(run.cycle, 2);
  assert.equal(run.status, 'waiting');
  run = await failWaiting(run);
  assert.equal(run.status, 'failed');
  assert.equal(run.stop, 'failed');
  assert.equal(run.attempts[1].stages.length, 1);
  assert.equal(run.attempts[1].stages[0].returned, undefined);
  assert.match(run.attempts[1].stages[0].message!, /предел возвратов 1 исчерпан/i);
});

test('Harness rejects persisted return usage over budget across cycles before effects', async (t) => {
  const { service, project, data, git } = fixture(t);
  const workflow = graph(['gate', 'effect'], [{ from: 'gate', to: 'gate', on: 'fail', maxReturns: 1 }]);
  workflow.stages[0] = externalStage('gate');
  workflow.stages[1] = programStage('effect', "require('fs').writeFileSync('.harness/over-budget','x')");
  await service.saveWorkflow(project, workflow);
  let nextId = 0;
  const row = (stageId: string, status: HarnessStageResult['status'], extra: Partial<HarnessStageResult> = {}) => ({
    stageId,
    status,
    executionId: `over-budget-${nextId++}`,
    tools: [],
    artifacts: [],
    ...extra,
  });
  const run: HarnessRun = {
    id: 'corrupt-global-return-budget',
    projectPath: project,
    request: 'Reject impossible whole-run return usage',
    workflow,
    cycle: 2,
    status: 'waiting',
    attempts: [
      { cycle: 1, stages: [row('gate', 'failed', { returned: true }), row('effect', 'skipped'), row('gate', 'failed')] },
      { cycle: 2, stages: [row('gate', 'failed', { returned: true }), row('effect', 'pending'), row('gate', 'waiting')] },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    baseSha: git('rev-parse', 'HEAD'),
  };
  const file = path.join(data, 'harness', 'runs', `${run.id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
  await assert.rejects(service.get(run.id), /whole-run bound/i);
  assert.equal(fs.existsSync(path.join(project, '.harness', 'over-budget')), false);
});

test('Harness CLI applies different and duplicate graph receipts safely across processes', async (t) => {
  const { service, project, data, git } = fixture(t);
  const start = async (request: string, workflow: HarnessWorkflow) => {
    // Admission and later receipts must use the same production instruction
    // boundary; a bare HarnessService fixture has no project/snapshot port.
    const saved = await runHarnessCli({ action: 'save', dataDir: data, projectPath: project, workflow });
    assert.equal(saved.response.ok, true, JSON.stringify(saved.response));
    const started = await runHarnessCli({ action: 'start', dataDir: data, projectPath: project, request, workflow });
    assert.equal(started.response.ok, true, JSON.stringify(started.response));
    const run = started.response.result as HarnessRun;
    assert.equal(run.status, 'waiting', run.attempts[0]?.stages.at(-1)?.message);
    assert.ok(run.attempts[0]?.instructionSnapshot, 'production admission must capture frozen instructions');
    return run;
  };
  const concurrent = graph(
    ['left', 'right', 'join'],
    [
      { from: 'left', to: 'join', on: 'pass' },
      { from: 'right', to: 'join', on: 'pass' },
    ],
  );
  concurrent.stages[0] = externalStage('left');
  concurrent.stages[1] = externalStage('right');
  concurrent.stages[2] = programStage('join', "require('fs').appendFileSync('.harness/join','x')");
  const waiting = await start('Concurrent independent receipts', concurrent);
  const rootRows = waiting.attempts[0].stages;
  const left = receipt(waiting, 'left-session', git('rev-parse', 'HEAD'));
  left.executionId = rootRows.find((row) => row.stageId === 'left')!.executionId;
  const right = { ...left, actor: 'right-session', executionId: rootRows.find((row) => row.stageId === 'right')!.executionId };
  const stale = { ...left, executionId: 'stale-execution-id' };
  const staleResult = await runHarnessCli({ action: 'evidence', dataDir: data, id: waiting.id, stageId: 'left', evidence: stale });
  assert.equal(staleResult.response.ok, false);
  const results = await Promise.all([
    runHarnessCli({ action: 'evidence', dataDir: data, id: waiting.id, stageId: 'left', evidence: left }),
    runHarnessCli({ action: 'evidence', dataDir: data, id: waiting.id, stageId: 'left', evidence: left }),
    runHarnessCli({ action: 'evidence', dataDir: data, id: waiting.id, stageId: 'right', evidence: right }),
  ]);
  assert.equal(results.filter((result) => result.response.ok).length, 2, JSON.stringify(results.map((result) => result.response)));
  assert.equal(results.filter((result) => !result.response.ok).length, 1, JSON.stringify(results.map((result) => result.response)));
  const finished = await service.get(waiting.id);
  assert.equal(finished?.status, 'passed', finished?.attempts[0]?.stages.at(-1)?.message);
  const savedReceipts = (await service.get(waiting.id))!.attempts[0].stages;
  assert.equal(savedReceipts.find((row) => row.stageId === 'left')?.evidence?.executionId, left.executionId);
  assert.equal(savedReceipts.find((row) => row.stageId === 'right')?.evidence?.executionId, right.executionId);
  assert.equal(fs.readFileSync(path.join(project, '.harness', 'join'), 'utf8'), 'x');

  const duplicate = graph(['gate', 'effect'], [{ from: 'gate', to: 'effect', on: 'pass' }]);
  duplicate.stages[0] = externalStage('gate');
  duplicate.stages[1] = programStage('effect', "require('fs').appendFileSync('.harness/effect','x')");
  const duplicateRun = await start('Duplicate external receipt', duplicate);
  const evidence = receipt(duplicateRun, 'same-session', git('rev-parse', 'HEAD'));
  evidence.executionId = duplicateRun.attempts[0].stages[0].executionId;
  const same = await Promise.all([
    runHarnessCli({ action: 'evidence', dataDir: data, id: duplicateRun.id, stageId: 'gate', evidence }),
    runHarnessCli({ action: 'evidence', dataDir: data, id: duplicateRun.id, stageId: 'gate', evidence }),
  ]);
  assert.equal(same.filter((result) => result.response.ok).length, 1);
  assert.equal(same.filter((result) => !result.response.ok).length, 1);
  assert.equal((await service.get(duplicateRun.id))?.status, 'passed');
  assert.equal(fs.readFileSync(path.join(project, '.harness', 'effect'), 'utf8'), 'x');
});

test('Harness graph reserves independent peers before launching and joins them once', async (t) => {
  const { service, project } = fixture(t);
  const g = graph(
    ['left', 'right', 'join'],
    [
      { from: 'left', to: 'join', on: 'pass' },
      { from: 'right', to: 'join', on: 'pass' },
    ],
  );
  const peer = (own: string, other: string) =>
    `const f=require('fs');f.writeFileSync('.harness/${own}','');const wait=()=>f.existsSync('.harness/${other}')?undefined:setTimeout(wait,10);wait()`;
  g.stages[0] = programStage('left', peer('left', 'right'));
  g.stages[1] = programStage('right', peer('right', 'left'));
  g.stages[2] = programStage('join', "require('fs').appendFileSync('.harness/join','x')");
  const run = await trustedStart(service, project, 'Meet at the graph join', g);
  assert.equal(run.status, 'passed');
  assert.equal(fs.readFileSync(path.join(project, '.harness', 'join'), 'utf8'), 'x');
  assert.deepEqual(
    run.attempts[0].stages.map((result) => result.status),
    ['passed', 'passed', 'passed'],
  );
});

test('Harness graph counts self-returns once across the run and stops at N', async (t) => {
  const { service, project } = fixture(t);
  const g = graph(['check'], [{ from: 'check', to: 'check', on: 'fail', maxReturns: 1 }]);
  g.stages[0] = programStage(
    'check',
    "const f=require('fs');const p='.harness/count';const n=f.existsSync(p)?Number(f.readFileSync(p,'utf8'))+1:1;f.writeFileSync(p,String(n));process.exit(1)",
  );
  const run = await trustedStart(service, project, 'Exhaust one return', g);
  const rows = run.attempts[0].stages;
  assert.equal(run.status, 'failed');
  assert.equal(run.stop, 'failed');
  assert.equal(fs.readFileSync(path.join(project, '.harness', 'count'), 'utf8'), '2');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].returned, true);
  assert.match(rows[1].message!, /предел возвратов 1 исчерпан/i);
  assert.notEqual(rows[0].executionId, rows[1].executionId);
});

test('Harness graph failure stops new work but waits for a live sibling', async (t) => {
  const { service, project } = fixture(t);
  const g = graph(['fail', 'slow', 'after'], [{ from: 'slow', to: 'after', on: 'pass' }]);
  g.stages[0] = programStage('fail', 'process.exit(9)');
  g.stages[1] = programStage('slow', "setTimeout(()=>require('fs').writeFileSync('.harness/slow-done','x'),500)");
  g.stages[2] = programStage('after', "require('fs').writeFileSync('.harness/after','x')");
  const run = await trustedStart(service, project, 'Stop issuing after first failure', g);
  assert.equal(run.status, 'failed');
  assert.ok(fs.existsSync(path.join(project, '.harness', 'slow-done')));
  assert.equal(fs.existsSync(path.join(project, '.harness', 'after')), false);
  assert.equal(run.attempts[0].stages.find((result) => result.stageId === 'after')?.status, 'skipped');
});

test('Harness graph does not launch a reserved program if the initial save fails', async (t) => {
  const { service, project } = fixture(t);
  const g = graph(['check']);
  g.stages[0] = programStage('check', "require('fs').writeFileSync('.harness/launched','x')");
  await service.saveWorkflow(project, g);
  Object.defineProperty(service, 'save', {
    value: () => {
      throw new Error('injected storage failure');
    },
  });
  await assert.rejects(service.start(project, 'Save before launch', g), /injected storage failure/);
  assert.equal(fs.existsSync(path.join(project, '.harness', 'launched')), false);
});

test('Harness graph blocks changed project content after a program exits successfully', async (t) => {
  const { service, project } = fixture(t);
  const g = graph(['mutate', 'after'], [{ from: 'mutate', to: 'after', on: 'pass' }]);
  g.stages[0] = programStage('mutate', "require('fs').writeFileSync('source.txt','changed')");
  g.stages[1] = programStage('after', "require('fs').writeFileSync('.harness/after','x')");
  const run = await trustedStart(service, project, 'Do not continue after a dirty SHA', g);
  assert.equal(run.status, 'blocked');
  assert.equal(run.stop, 'blocked');
  assert.equal(run.attempts[0].stages[0].status, 'blocked');
  assert.equal(run.attempts[0].stages[1].status, 'skipped');
  assert.equal(fs.existsSync(path.join(project, '.harness', 'after')), false);
});

test('Harness graph blocks later work if its saved trust grant changes during execution', async (t) => {
  const { service, project } = fixture(t);
  const g = graph(['wait', 'next'], [{ from: 'wait', to: 'next', on: 'pass' }]);
  g.stages[0] = programStage('wait', "setTimeout(()=>require('fs').writeFileSync('.harness/finished','x'),350)");
  g.stages[1] = programStage('next', "require('fs').writeFileSync('.harness/next','x')");
  await service.saveWorkflow(project, g);
  const run = await service.begin(project, 'Recheck route grant before next stage', g);
  assert.equal(run.status, 'running');
  const changed = structuredClone(g);
  changed.edges = [];
  await service.saveWorkflow(project, changed);
  const result = await service.get(run.id);
  let final = result;
  while (final?.status === 'running') {
    await delay(25);
    final = await service.get(run.id);
  }
  assert.equal(final?.status, 'blocked');
  assert.equal(fs.existsSync(path.join(project, '.harness', 'finished')), false);
  assert.equal(fs.existsSync(path.join(project, '.harness', 'next')), false);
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

test('B1 persists execution ID then scope before allocation and keeps the workflow stage ID', async (t) => {
  const { project, data, git } = fixture(t);
  const profileStage = defaultHarnessWorkflow().stages[0];
  assert.equal(profileStage.kind, 'external');
  if (profileStage.kind !== 'external') throw new Error('Expected external profile');
  const workflow: HarnessWorkflow = {
    version: 1,
    name: 'B1',
    stages: [
      {
        id: 'custom-work',
        title: 'Work',
        role: 'executor',
        kind: 'agent',
        adapter: 'codex',
        isolation: 'project-only',
        timeoutMs: 1000,
        profile: profileStage.profile,
      },
    ],
  };
  const scope = {
    projectId: 'trusted-project',
    memberVersion: 1,
    accessVersion: 1,
    pins: { one: git('rev-parse', 'HEAD') },
    grants: { one: 'write' as const },
  };
  const calls: string[] = [];
  const service = new HarnessService(data, process.env, {
    async capture(target) {
      calls.push('capture');
      const saved = JSON.parse(fs.readFileSync(path.join(data, 'harness/runs', `${target.runId}.json`), 'utf8')) as HarnessRun;
      assert.equal(saved.attempts[0].stages[0].executionId, target.executionId);
      assert.equal(saved.attempts[0].stages[0].sha, target.expectedStageSha);
      assert.equal(saved.attempts[0].stages[0].assignment, undefined);
      return scope;
    },
    async allocate(target, authority) {
      calls.push('allocate');
      const saved = JSON.parse(fs.readFileSync(path.join(data, 'harness/runs', `${target.runId}.json`), 'utf8')) as HarnessRun;
      assert.deepEqual(saved.attempts[0].stages[0].assignment, authority);
      assert.equal(saved.attempts[0].stages[0].executionId, target.executionId);
      return [];
    },
  });
  const run = await service.start(project, 'Persist before issuing', workflow);
  assert.deepEqual(calls, ['capture', 'allocate']);
  assert.equal(run.status, 'blocked');
  const result = run.attempts[0].stages[0];
  assert.equal(result.stageId, 'custom-work');
  assert.equal(result.launchState, undefined);
  assert.equal(result.ownerPid, undefined);
  assert.match(result.message!, /изолированный исполнитель Codex недоступен/);
  assert.deepEqual(await new HarnessService(data).get(run.id), run);
});

test('B1 scope persistence failure prevents bind and old agent runs without assignment remain readable', async (t) => {
  const { project, data, git } = fixture(t);
  const external = defaultHarnessWorkflow().stages[0];
  if (external.kind !== 'external') throw new Error('Expected external profile');
  const workflow: HarnessWorkflow = {
    version: 1,
    name: 'B1 closed',
    stages: [
      {
        id: 'custom-work',
        title: 'Work',
        role: 'executor',
        kind: 'agent',
        adapter: 'codex',
        isolation: 'project-only',
        timeoutMs: 1000,
        profile: external.profile,
      },
    ],
  };
  let allocations = 0;
  let blockedFile = '';
  let original = '';
  const service = new HarnessService(data, process.env, {
    async capture(target) {
      blockedFile = path.join(data, 'harness/runs', `${target.runId}.json`);
      original = fs.readFileSync(blockedFile, 'utf8');
      fs.unlinkSync(blockedFile);
      fs.mkdirSync(blockedFile);
      return {
        projectId: 'trusted-project',
        memberVersion: 1,
        accessVersion: 1,
        pins: { one: git('rev-parse', 'HEAD') },
        grants: { one: 'write' },
      };
    },
    async allocate() {
      allocations++;
      return [];
    },
  });
  try {
    await assert.rejects(service.start(project, 'Storage must precede allocation', workflow));
    assert.equal(allocations, 0);
  } finally {
    if (blockedFile) {
      fs.rmdirSync(blockedFile);
      fs.writeFileSync(blockedFile, original);
    }
  }
  const legacy = await new HarnessService(data).start(project, 'Legacy closed refusal', workflow);
  assert.equal(legacy.status, 'blocked');
  assert.equal(legacy.attempts[0].stages[0].assignment, undefined);
  assert.equal(legacy.attempts[0].stages[0].executionId, undefined);
  assert.deepEqual(await new HarnessService(data).get(legacy.id), legacy);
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
  let current = service;
  for (let cycle = 1; cycle <= 6; cycle++) {
    if (cycle > 1) await assert.rejects(current.evidence(run.id, 'planner', late), /Stale/);
    run = await current.evidence(run.id, 'planner', {
      ...receipt(run, `session-${cycle}`, sha, 'fail'),
      summary: `Failure reason ${cycle}`,
    });
    assert.equal(run.status, 'failed');
    if (cycle === 2) {
      current = new HarnessService(data);
      run = (await current.get(run.id))!;
      assert.equal(run.attempts.length, 2);
    }
    if (cycle < 6) run = await current.retry(run.id);
  }
  assert.equal(run.cycle, 6);
  assert.equal(run.attempts.length, 6);
  assert.deepEqual(
    run.attempts.map((attempt) => attempt.stages[0].evidence!.summary),
    Array.from({ length: 6 }, (_, index) => `Failure reason ${index + 1}`),
  );
  await assert.rejects(new HarnessService(data).retry(run.id), /Six cycles exhausted/);
});

test('Harness desktop API returns its durable ID while the actual program is still running', async (t) => {
  let closeMemory = () => {};
  t.after(() => closeMemory());
  const { project, data } = fixture(t);
  const core = new Orchestrator({
    dataDir: data,
    promptsDir: path.join(repositoryRoot, 'core/prompts'),
    env: process.env,
    getSettings: () => ({}) as CoreSettings,
  });
  closeMemory = () => core.kernel.closeMemoryServices();
  const workflow = program('console.log("started");setTimeout(()=>console.log("finished"),2500)');
  assert.deepEqual(await core.listProjectMembers(), []);
  await core.getHarnessWorkflow(project); // The existing Open Project entry point.
  const registered = await core.listProjectMembers();
  assert.equal(registered.length, 1);
  assert.equal(registered[0]!.members[0]!.root.toLowerCase(), fs.realpathSync.native(project).toLowerCase());
  assert.deepEqual((await core.getProjectAccess(registered[0]!.projectId)).stages, {});
  await core.saveHarnessWorkflow(project, workflow);
  const started = await core.startHarnessRun(project, 'Observe while executing', workflow);
  assert.equal((await core.getHarnessRunInstructions(project, started.id, 1))!.project, registered[0]!.projectId);
  assert.equal(started.status, 'running');
  let current = (await core.getHarnessRun(started.id))!;
  try {
    const deadline = Date.now() + 7000;
    while (!current.attempts[0].stages[0].events?.length && current.status === 'running' && Date.now() < deadline) {
      await delay(30);
      current = (await core.getHarnessRun(started.id))!;
    }
    assert.equal(current.status, 'running');
    assert.equal(current.attempts[0].stages[0].status, 'running');
    assert.ok(current.attempts[0].stages[0].events!.some((event) => event.text.includes('started')));
    while (current.status === 'running' && Date.now() < deadline) {
      await delay(50);
      current = (await core.getHarnessRun(started.id))!;
    }
    assert.equal(current.status, 'passed');
    assert.match(current.attempts[0].stages[0].stdout!, /finished/);
  } finally {
    await killGroup(`harness-${started.id}`);
  }
});

test('Harness CLI still waits for early-started programs and returns their full terminal run', (t) => {
  const { project, data } = fixture(t);
  const cli = (input: object) =>
    JSON.parse(
      execFileSync(process.execPath, [tsxCli, path.join(repositoryRoot, 'scripts/harness-run.ts')], {
        input: JSON.stringify({ ...input, dataDir: data }),
        encoding: 'utf8',
        timeout: 15000,
      }),
    );
  const workflow = program('setTimeout(()=>console.log("cli complete"),200)');
  assert.equal(cli({ action: 'save', projectPath: project, workflow }).ok, true);
  const response = cli({ action: 'start', projectPath: project, request: 'CLI settle', workflow });
  assert.equal(response.result.status, 'passed');
  assert.match(response.result.attempts[0].stages[0].stdout, /cli complete/);
});

test('Harness validates every reviewer, rejects reordered code roles and multiple executors', () => {
  const workflow = defaultHarnessWorkflow();
  const executor = workflow.stages[1];
  const reviewer = workflow.stages[3];
  const lateWeak = structuredClone(reviewer);
  lateWeak.id = 'late-weak';
  if (lateWeak.kind === 'external') lateWeak.profile.model = 'gpt-6-luna';
  workflow.stages.push(lateWeak);
  assert.throws(() => validateHarnessWorkflow(workflow), /stronger/);
  workflow.stages = [reviewer, executor];
  assert.throws(() => validateHarnessWorkflow(workflow), /follow its executor/);
  workflow.stages = [executor, { ...executor, id: 'second-executor' }, reviewer];
  assert.throws(() => validateHarnessWorkflow(workflow), /Multiple.*executors/);
  const free = program('');
  free.stages = [
    { ...free.stages[0], role: 'reviewer' },
    { ...free.stages[0], id: 'executor', role: 'executor' },
  ];
  assert.doesNotThrow(() => validateHarnessWorkflow(free));
});

test('Harness actor independence is symmetric and established candidates bind later executors too', async (t) => {
  const { service, project, git } = fixture(t);
  const workflow = defaultHarnessWorkflow();
  workflow.stages = [workflow.stages[5], workflow.stages[1]];
  let run = await service.start(project, 'Auditor before executor', workflow);
  const sha = git('rev-parse', 'HEAD');
  run = await service.evidence(run.id, 'auditor', receipt(run, 'shared-actor', sha));
  await assert.rejects(service.evidence(run.id, 'executor', receipt(run, 'shared-actor', sha)), /independent/);
  fs.writeFileSync(path.join(project, 'source.txt'), 'second candidate');
  git('add', '.');
  git('commit', '-m', 'changed after audit');
  await assert.rejects(service.evidence(run.id, 'executor', receipt(run, 'new-executor', git('rev-parse', 'HEAD'))), /expected candidate/);
});

test('Harness redacts secrets from live events, final stdout/stderr and persisted state across split chunks', async (t) => {
  const { project, data } = fixture(t);
  const env = {
    ...process.env,
    AUDIT_API_KEY: 'ENV_ONLY_PRIVATE_MARKER',
    AUDIT_PAYLOAD: 'FAKE_AUDIT_MARKER',
    AUDIT_PHRASE: 'long pass phrase, suffix with "escaped quotes" and final tail',
  };
  const service = new HarnessService(data, env);
  // Markers come from the environment, never from the stored workflow script itself.
  const workflow = program(`
    const p=process.env.AUDIT_PAYLOAD;
    process.stdout.write('Authorization: Bearer '+p.slice(0,5));
    setTimeout(()=>{process.stdout.write(p.slice(5)+'\\napi_key='+p+'\\nplain '+process.env.AUDIT_API_KEY+'\\n');
      process.stderr.write('token='+p+'\\npassword="'+p+'"\\nBearer '+p+'\\n');
      console.log(JSON.stringify({password:process.env.AUDIT_PHRASE,api_key:process.env.AUDIT_PHRASE}));
      console.error(JSON.stringify({token:process.env.AUDIT_PHRASE}));
      console.log("password='"+process.env.AUDIT_PHRASE+"' trailing ordinary output");},60);
  `);
  const run = await trustedStart(service, project, 'Redact diagnostics', workflow);
  assert.equal(run.status, 'passed');
  const output = run.attempts[0].stages[0];
  for (const value of [
    output.stdout!,
    output.stderr!,
    ...output.events!.map((event) => event.text),
    fs.readFileSync(path.join(data, 'harness', 'runs', `${run.id}.json`), 'utf8'),
  ]) {
    assert.doesNotMatch(value, /FAKE_AUDIT_MARKER|ENV_ONLY_PRIVATE_MARKER/);
    assert.doesNotMatch(value, /long pass phrase|suffix with|escaped quotes|final tail/);
  }
  assert.match(output.stdout!, /<secret>/);
  assert.match(output.stderr!, /<secret>/);
  assert.ok(output.events!.every((event) => !event.text.includes('FAKE_')));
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

test('Harness rechecks v1 trust before retry and before spawning after a receipt', async (t) => {
  const { service, project, git } = fixture(t);
  const profile = defaultHarnessWorkflow().stages[0];
  const originalProgram = program("require('fs').writeFileSync('.harness/untrusted-effect','x')").stages[0];
  const workflow: HarnessWorkflow = { version: 1, name: 'Recheck v1 grant', stages: [profile, originalProgram] };
  await service.saveWorkflow(project, workflow);
  const waiting = await service.start(project, 'Recheck v1 trust after receipt', workflow);
  assert.equal(waiting.status, 'waiting');
  const revoked = structuredClone(workflow);
  const revokedStage = revoked.stages[1];
  if (revokedStage.kind !== 'program') throw new Error('Program expected');
  revokedStage.args = ['-e', 'process.exit(0)'];
  await service.saveWorkflow(project, revoked);
  const evidence = receipt(waiting, 'review-session', git('rev-parse', 'HEAD'));
  const afterReceipt = await service.evidence(waiting.id, profile.id, evidence);
  assert.equal(afterReceipt.status, 'blocked');
  assert.equal(fs.existsSync(path.join(project, '.harness', 'untrusted-effect')), false);

  const failedWorkflow = program('process.exit(1)');
  await service.saveWorkflow(project, failedWorkflow);
  const failed = await service.start(project, 'Recheck v1 trust before retry', failedWorkflow);
  assert.equal(failed.status, 'failed');
  const newlyTrusted = program('process.exit(0)');
  await service.saveWorkflow(project, newlyTrusted);
  await assert.rejects(service.retry(failed.id), /not trusted/i);
  const unchanged = await service.get(failed.id);
  assert.equal(unchanged?.cycle, 1);
  assert.equal(unchanged?.attempts.length, 1);
  assert.equal(unchanged?.status, 'failed');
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

test('Harness public get/save template support an unborn Git root while launch still requires a commit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-unborn-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  const core = new Orchestrator({
    dataDir: path.join(dir, 'data'),
    promptsDir: path.resolve('core/prompts'),
    env: process.env,
    getSettings: () => ({}) as CoreSettings,
  });
  t.after(() => {
    core.kernel.closeMemoryServices();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(await core.getHarnessWorkflow(project), defaultHarnessWorkflow());
  const template = program("require('fs').writeFileSync('.harness/unborn-effect','x')");
  await core.saveHarnessWorkflow(project, template);
  assert.deepEqual(await core.getHarnessWorkflow(project), template);
  assert.deepEqual(await core.listProjectMembers(), []);
  await assert.rejects(core.startHarnessRun(project, 'Do not launch without a commit', template));
  assert.equal(fs.existsSync(path.join(project, '.harness', 'unborn-effect')), false);
});
