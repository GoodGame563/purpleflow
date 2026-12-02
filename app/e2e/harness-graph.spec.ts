import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { HarnessEvidence, HarnessGraph, HarnessRun, HarnessStage } from '@purpleflow/core';
import { launch, makeSandbox, quit, type Launched } from './harness';
import type { PurpleFlowBridge } from '../src/shared/ipc';

const python = process.env.HARNESS_TEST_PYTHON ?? 'C:\\Python312\\python.exe';

function program(id: string, title: string, code: string, args: string[] = []): HarnessStage {
  return {
    id,
    title,
    role: 'checks',
    kind: 'program',
    command: python,
    args: ['-c', code, ...args],
    isolation: 'trusted-host',
    timeoutMs: 20_000,
  };
}

function external(id: string, title: string): HarnessStage {
  return {
    id,
    title,
    role: 'checks',
    kind: 'external',
    timeoutMs: 20_000,
    profile: { model: 'gpt-6.1-sol', effort: 'high', instructions: '', skills: [], tools: [] },
  };
}

function graph(name: string, stages: HarnessStage[], edges: HarnessGraph['edges']): HarnessGraph {
  return { version: 2, name, stages, edges };
}

async function openHarness(page: Page) {
  await page.getByRole('button', { name: 'Сценарии', exact: true }).click();
  await page.getByRole('button', { name: 'Открыть проект', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Настройка этапов' })).toBeVisible();
}

async function startOnProject(l: Launched, project: string, workflow: HarnessGraph, request: string): Promise<HarnessRun> {
  return l.page.evaluate(
    async ({ project, workflow, request }) => {
      const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
      await core.previewHarnessWorkflow(workflow);
      await core.saveHarnessWorkflow(project, workflow);
      return core.startHarnessRun(project, request, workflow);
    },
    { project, workflow, request },
  );
}

async function getRun(page: Page, id: string): Promise<HarnessRun> {
  return page.evaluate(async (runId) => {
    const run = await (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.getHarnessRun(runId);
    if (!run) throw new Error(`Missing Harness run ${runId}`);
    return run;
  }, id);
}

async function waitForRun(page: Page, id: string, predicate: (run: HarnessRun) => boolean, message: string) {
  await expect.poll(async () => predicate(await getRun(page, id)), { timeout: 45_000, message }).toBe(true);
  return getRun(page, id);
}

function result(run: HarnessRun, stageId: string, cycle = 1) {
  const row = run.attempts.find((attempt) => attempt.cycle === cycle)?.stages.find((entry) => entry.stageId === stageId);
  if (!row) throw new Error(`Missing ${stageId} result for cycle ${cycle}`);
  return row;
}

function receipt(run: HarnessRun, stageId: string, actor: string, sha: string): HarnessEvidence {
  const stage = run.workflow.stages.find((entry) => entry.id === stageId);
  if (!stage || stage.kind !== 'external') throw new Error(`Expected external stage ${stageId}`);
  return {
    cycle: run.cycle,
    executionId: result(run, stageId, run.cycle).executionId,
    actor,
    model: stage.profile.model,
    effort: stage.profile.effort,
    sha,
    verdict: 'pass',
    summary: `Synthetic E2E receipt for ${stageId}`,
    artifacts: [`fixture:${stageId}`],
  };
}

async function submitEvidence(l: Launched, id: string, stageId: string, evidence: HarnessEvidence) {
  return l.page.evaluate(
    ({ id, stageId, evidence }) =>
      (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.recordHarnessEvidence(id, stageId, evidence),
    { id, stageId, evidence },
  );
}

test('Harness graph runtime: real Python chooses a branch, joins concurrent peers once, and skips the inactive branch', async () => {
  expect(fs.existsSync(python), `Python runtime must exist at ${python}`).toBe(true);
  const box = makeSandbox();
  const effects = path.join(box.root, 'owned-effects');
  fs.mkdirSync(effects);
  const l = await launch(box, { HARNESS_TEST_PYTHON: python });
  try {
    await openHarness(l.page);
    const gate = `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True); (p/'route').write_text('pass'); print('selected: pass'); sys.exit(0)`;
    const peer = (own: string, other: string) =>
      `import pathlib,sys,time; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True); (p/'${own}.started').write_text(''); end=time.monotonic()+15\nwhile not (p/'${other}.started').exists():\n  if time.monotonic()>end: raise SystemExit('barrier timeout')\n  time.sleep(.02)\n(p/'${own}.done').write_text('complete'); print('${own} complete')`;
    const join = `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True); f=p/'join.count'; f.write_text(str(int(f.read_text())+1) if f.exists() else '1'); print('joined')`;
    const inactive = `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True); (p/'inactive').write_text('unexpected')`;
    const workflow = graph(
      'G2 · Python branch and barrier',
      [
        program('gate', 'Выбор маршрута', gate, [effects]),
        program('left', 'Левая проверка', peer('left', 'right'), [effects]),
        program('right', 'Правая проверка', peer('right', 'left'), [effects]),
        program('join', 'Сводная проверка', join, [effects]),
        program('inactive', 'Неактивная ветвь', inactive, [effects]),
      ],
      [
        { from: 'gate', to: 'left', on: 'pass' },
        { from: 'gate', to: 'right', on: 'pass' },
        { from: 'gate', to: 'inactive', on: 'fail' },
        { from: 'left', to: 'join', on: 'pass' },
        { from: 'right', to: 'join', on: 'pass' },
      ],
    );
    const started = await startOnProject(l, box.repo, workflow, 'G2 real Python branch and join');
    const run = await waitForRun(l.page, started.id, (current) => current.status !== 'running', 'Python graph should settle');
    expect(run.status, JSON.stringify(run, null, 2)).toBe('passed');
    expect(result(run, 'gate').stdout).toContain('selected: pass');
    expect(result(run, 'left').stdout).toContain('left complete');
    expect(result(run, 'right').stdout).toContain('right complete');
    expect(result(run, 'join').status).toBe('passed');
    expect(result(run, 'inactive').status).toBe('skipped');
    expect(fs.readFileSync(path.join(effects, 'join.count'), 'utf8')).toBe('1');
    expect(fs.existsSync(path.join(effects, 'inactive'))).toBe(false);
    expect(box.calls()).toEqual([]);
    const history = l.page.getByRole('region', { name: 'История прогонов', exact: true });
    await history.getByRole('button', { name: 'Обновить' }).click();
    await expect(history.locator('.harness-run-choice')).toContainText('G2 real Python branch and join');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness graph runtime: known failure returns only N times, keeps history, and retry does not replenish the run bound', async () => {
  expect(fs.existsSync(python), `Python runtime must exist at ${python}`).toBe(true);
  const box = makeSandbox();
  const effects = path.join(box.root, 'owned-effects');
  fs.mkdirSync(effects);
  const l = await launch(box, { HARNESS_TEST_PYTHON: python });
  try {
    await openHarness(l.page);
    const fail = `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True); f=p/'count'; f.write_text(str(int(f.read_text())+1) if f.exists() else '1'); print('known failure'); sys.exit(9)`;
    const workflow = graph(
      'G3 · Bounded return',
      [program('check', 'Повторяемая проверка', fail, [effects])],
      [{ from: 'check', to: 'check', on: 'fail', maxReturns: 1 }],
    );
    const started = await startOnProject(l, box.repo, workflow, 'G3 return exhaustion');
    const failed = await waitForRun(l.page, started.id, (current) => current.status === 'failed', 'Return budget should exhaust');
    expect(failed.attempts[0].stages).toHaveLength(2);
    expect(failed.attempts[0].stages[0].returned).toBe(true);
    expect(failed.attempts[0].stages[0].executionId).not.toBe(failed.attempts[0].stages[1].executionId);
    expect(failed.attempts[0].stages[1].message).toMatch(/предел возвратов 1 исчерпан/i);
    expect(fs.readFileSync(path.join(effects, 'count'), 'utf8')).toBe('2');

    const retried = await l.page.evaluate(
      (id) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.retryHarnessRun(id),
      started.id,
    );
    const exhaustedAgain = await waitForRun(l.page, retried.id, (current) => current.status === 'failed', 'Retry should remain bounded');
    expect(exhaustedAgain.cycle).toBe(2);
    expect(exhaustedAgain.attempts).toHaveLength(2);
    expect(exhaustedAgain.attempts[1].stages[0].message).toMatch(/предел возвратов 1 исчерпан/i);
    expect(fs.readFileSync(path.join(effects, 'count'), 'utf8')).toBe('3');
    expect(box.calls()).toEqual([]);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness graph runtime: two waiting reports survive restart, reject stale evidence, accept reverse concurrent receipts once', async () => {
  expect(fs.existsSync(python), `Python runtime must exist at ${python}`).toBe(true);
  const box = makeSandbox();
  const effects = path.join(box.root, 'owned-effects');
  fs.mkdirSync(effects);
  let l = await launch(box, { HARNESS_TEST_PYTHON: python });
  try {
    await openHarness(l.page);
    const programScript = `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True); f=p/'program.count'; f.write_text(str(int(f.read_text())+1) if f.exists() else '1'); print('program receipt')`;
    const joinScript = `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True); f=p/'join.count'; f.write_text(str(int(f.read_text())+1) if f.exists() else '1'); print('both reports joined')`;
    const workflow = graph(
      'G4 · Concurrent reports',
      [
        external('review-a', 'Независимый отчёт A'),
        external('review-b', 'Независимый отчёт B'),
        program('worker', 'Параллельная программа', programScript, [effects]),
        program('join', 'После двух отчётов', joinScript, [effects]),
      ],
      [
        { from: 'review-a', to: 'join', on: 'pass' },
        { from: 'review-b', to: 'join', on: 'pass' },
      ],
    );
    const started = await startOnProject(l, box.repo, workflow, 'G4 reverse concurrent receipts');
    const waiting = await waitForRun(
      l.page,
      started.id,
      (current) => current.status === 'waiting' && result(current, 'worker').status === 'passed',
      'Two reports should be outstanding after the worker finishes',
    );
    expect(result(waiting, 'review-a').status).toBe('waiting');
    expect(result(waiting, 'review-b').status).toBe('waiting');
    expect(fs.readFileSync(path.join(effects, 'program.count'), 'utf8')).toBe('1');
    const sha = box.git('rev-parse', 'HEAD');

    await quit(l);
    l = await launch(box, { HARNESS_TEST_PYTHON: python });
    await openHarness(l.page);
    await l.page.locator('.harness-run-choice').filter({ hasText: 'G4 reverse concurrent receipts' }).click();
    const detail = l.page.getByRole('region', { name: 'Детали прогона' });
    await expect(detail.locator('.harness-evidence')).toHaveCount(2);
    const expectedIds = [result(waiting, 'review-a').executionId, result(waiting, 'review-b').executionId];
    for (let index = 0; index < 2; index += 1) {
      const form = detail.locator('.harness-evidence').nth(index);
      await expect(form.locator('textarea')).toContainText('executionId');
      await expect(form).toContainText(expectedIds[index]!);
    }

    const current = await getRun(l.page, started.id);
    const stale = receipt(current, 'review-b', 'g4-review-b', sha);
    stale.executionId = 'stale-execution-id';
    const staleResult = await l.page.evaluate(
      async ({ id, evidence }) => {
        const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
        try {
          await core.recordHarnessEvidence(id, 'review-b', evidence);
          return '';
        } catch (error) {
          return String(error);
        }
      },
      { id: started.id, evidence: stale },
    );
    expect(staleResult).toMatch(/execution|waiting|receipt/i);
    const wrongSha = receipt(current, 'review-b', 'g4-review-b', '0'.repeat(40));
    const shaResult = await l.page.evaluate(
      async ({ id, evidence }) => {
        const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
        try {
          await core.recordHarnessEvidence(id, 'review-b', evidence);
          return '';
        } catch (error) {
          return String(error);
        }
      },
      { id: started.id, evidence: wrongSha },
    );
    expect(shaResult).toMatch(/sha|revision|commit/i);
    expect((await getRun(l.page, started.id)).status).toBe('waiting');

    // Deliver B first, then A: the join must wait for both and then execute once.
    await submitEvidence(l, started.id, 'review-b', receipt(current, 'review-b', 'g4-review-b', sha));
    expect((await getRun(l.page, started.id)).status).toBe('waiting');
    const beforeLast = await getRun(l.page, started.id);
    const last = receipt(beforeLast, 'review-a', 'g4-review-a', sha);
    await submitEvidence(l, started.id, 'review-a', last);
    const passed = await waitForRun(l.page, started.id, (run) => run.status === 'passed', 'Both valid reports should finish the graph');
    expect(result(passed, 'join').status).toBe('passed');
    expect(result(passed, 'worker').executionId).toBe(result(waiting, 'worker').executionId);
    expect(fs.readFileSync(path.join(effects, 'program.count'), 'utf8')).toBe('1');
    expect(fs.readFileSync(path.join(effects, 'join.count'), 'utf8')).toBe('1');
    expect(result(passed, 'review-a').evidence?.sha).toBe(sha);
    expect(result(passed, 'review-b').evidence?.sha).toBe(sha);
    expect(result(passed, 'review-a').evidence?.artifacts).toEqual(['fixture:review-a']);

    const parallelWorkflow = graph(
      'G4 · Parallel receipt race',
      [
        external('receipt-left', 'Параллельный отчёт слева'),
        external('receipt-right', 'Параллельный отчёт справа'),
        program('receipt-join', 'Единичное продолжение', joinScript, [effects]),
      ],
      [
        { from: 'receipt-left', to: 'receipt-join', on: 'pass' },
        { from: 'receipt-right', to: 'receipt-join', on: 'pass' },
      ],
    );
    const parallelStart = await startOnProject(l, box.repo, parallelWorkflow, 'G4 simultaneous independent receipts');
    const parallelWaiting = await waitForRun(
      l.page,
      parallelStart.id,
      (run) => run.status === 'waiting',
      'Both parallel reports should be outstanding',
    );
    const leftEvidence = receipt(parallelWaiting, 'receipt-left', 'g4-left', sha);
    const rightEvidence = receipt(parallelWaiting, 'receipt-right', 'g4-right', sha);
    const simultaneous = await l.page.evaluate(
      async ({ id, leftEvidence, rightEvidence }) => {
        const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
        return Promise.allSettled([
          core.recordHarnessEvidence(id, 'receipt-left', leftEvidence),
          core.recordHarnessEvidence(id, 'receipt-right', rightEvidence),
        ]);
      },
      { id: parallelStart.id, leftEvidence, rightEvidence },
    );
    expect(simultaneous.every((entry) => entry.status === 'fulfilled')).toBe(true);
    const parallelPassed = await waitForRun(
      l.page,
      parallelStart.id,
      (run) => run.status === 'passed',
      'Concurrent independent receipts should continue once',
    );
    expect(result(parallelPassed, 'receipt-join').status).toBe('passed');
    expect(fs.readFileSync(path.join(effects, 'join.count'), 'utf8')).toBe('2');
    expect(box.calls()).toEqual([]);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness graph runtime: trust revocation and dirty SHA stop later program effects', async () => {
  expect(fs.existsSync(python), `Python runtime must exist at ${python}`).toBe(true);
  const box = makeSandbox();
  const effects = path.join(box.root, 'owned-effects');
  fs.mkdirSync(effects);
  const l = await launch(box, { HARNESS_TEST_PYTHON: python });
  try {
    await openHarness(l.page);
    const marker = (name: string) =>
      `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.mkdir(parents=True,exist_ok=True); (p/'${name}').write_text('unexpected')`;
    const trustWorkflow = graph(
      'G6 · Trust change',
      [external('receipt', 'Ожидаемый отчёт'), program('next', 'Запрещённый эффект', marker('trust-effect'), [effects])],
      [{ from: 'receipt', to: 'next', on: 'pass' }],
    );
    const trustRun = await startOnProject(l, box.repo, trustWorkflow, 'G6 revoked command grant');
    const waiting = await waitForRun(l.page, trustRun.id, (run) => run.status === 'waiting', 'External stage should wait');
    const changed = structuredClone(trustWorkflow);
    const next = changed.stages.find((stage) => stage.id === 'next');
    if (!next || next.kind !== 'program') throw new Error('Expected trusted-host program');
    next.args = ['-c', "print('changed command')"];
    await l.page.evaluate(
      ({ project, changed }) =>
        (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.saveHarnessWorkflow(project, changed),
      { project: box.repo, changed },
    );
    const denied = await submitEvidence(
      l,
      trustRun.id,
      'receipt',
      receipt(waiting, 'receipt', 'g6-revoked-receipt', box.git('rev-parse', 'HEAD')),
    ).then(
      () => false,
      () => true,
    );
    const trustState = await getRun(l.page, trustRun.id);
    expect(denied || trustState.status === 'blocked', JSON.stringify(trustState, null, 2)).toBe(true);
    const blocked = await waitForRun(
      l.page,
      trustRun.id,
      (run) => run.status === 'blocked',
      'Changed workflow grant should block the waiting run',
    );
    expect(blocked.stop).toBe('blocked');
    expect(fs.existsSync(path.join(effects, 'trust-effect'))).toBe(false);

    // A separate fresh run confirms a dirty working tree blocks on the SHA gate, before its downstream effect.
    const shaWorkflow = graph(
      'G6 · SHA change',
      [external('receipt-sha', 'Отчёт на исходном SHA'), program('next-sha', 'Эффект после SHA', marker('sha-effect'), [effects])],
      [{ from: 'receipt-sha', to: 'next-sha', on: 'pass' }],
    );
    const shaRun = await startOnProject(l, box.repo, shaWorkflow, 'G6 changed project SHA');
    const shaWaiting = await waitForRun(l.page, shaRun.id, (run) => run.status === 'waiting', 'Second external stage should wait');
    fs.writeFileSync(path.join(box.repo, 'src', 'math.js'), 'export const add = (a, b) => a - b;\n');
    const wrongRevision = await submitEvidence(
      l,
      shaRun.id,
      'receipt-sha',
      receipt(shaWaiting, 'receipt-sha', 'g6-sha-receipt', box.git('rev-parse', 'HEAD')),
    ).then(
      () => false,
      () => true,
    );
    expect(wrongRevision).toBe(true);
    const shaBlocked = await waitForRun(l.page, shaRun.id, (run) => run.status === 'blocked', 'Dirty tree must stop the graph');
    expect(shaBlocked.stop).toBe('blocked');
    expect(fs.existsSync(path.join(effects, 'sha-effect'))).toBe(false);
    expect(box.calls()).toEqual([]);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});
