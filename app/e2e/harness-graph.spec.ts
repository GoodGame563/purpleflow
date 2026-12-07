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
    async ({ project, workflowJson, request }) => {
      const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
      const workflow = JSON.parse(workflowJson) as HarnessGraph;
      await core.previewHarnessWorkflow(workflow);
      await core.saveHarnessWorkflow(project, workflow);
      return core.startHarnessRun(project, request, workflow);
    },
    { project, workflowJson: JSON.stringify(workflow), request },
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

type HeldCoreReply = { held: boolean; release: () => void };

async function holdCoreReply(l: Launched, method: 'listHarnessRuns' | 'getHarnessRun', firstArg: string) {
  await l.app.evaluate(
    ({ ipcMain }, filter) => {
      type IpcHandler = (event: unknown, name: string, args: unknown[]) => Promise<unknown>;
      type Gate = HeldCoreReply & { holdNext: boolean };
      const ipc = ipcMain as unknown as {
        _invokeHandlers: Map<string, IpcHandler>;
        removeHandler: (channel: string) => void;
        handle: (channel: string, listener: IpcHandler) => void;
      };
      const original = ipc._invokeHandlers.get('core:call');
      if (!original) throw new Error('Missing core:call IPC handler');
      const gate: Gate = { held: false, holdNext: true, release: () => {} };
      (globalThis as typeof globalThis & { __p2aCycle6Gate?: Gate }).__p2aCycle6Gate = gate;
      ipc.removeHandler('core:call');
      ipc.handle('core:call', async (event, name, args) => {
        const reply = await original(event, name, args);
        if (name !== filter.method || args[0] !== filter.firstArg || !gate.holdNext) return reply;
        gate.holdNext = false;
        gate.held = true;
        return new Promise((resolve) => {
          gate.release = () => resolve(reply);
        });
      });
    },
    { method, firstArg },
  );
}

async function waitForHeldReply(l: Launched) {
  await expect
    .poll(() => l.app.evaluate(() => (globalThis as typeof globalThis & { __p2aCycle6Gate: HeldCoreReply }).__p2aCycle6Gate.held))
    .toBe(true);
}

async function releaseHeldReply(l: Launched) {
  await l.app.evaluate(() => (globalThis as typeof globalThis & { __p2aCycle6Gate: HeldCoreReply }).__p2aCycle6Gate.release());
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
      ({ project, changedJson }) =>
        (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.saveHarnessWorkflow(
          project,
          JSON.parse(changedJson) as HarnessGraph,
        ),
      { project: box.repo, changedJson: JSON.stringify(changed) },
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

test('Harness P2a UI: invalid cycles keep an editable route and narrow stage forms follow panel width', async ({
  request: _request,
}, testInfo) => {
  const box = makeSandbox();
  const l = await launch(box, { HARNESS_TEST_PYTHON: python });
  try {
    const workflow = graph(
      'Маршрут проверок',
      [
        external('gate', 'Выбор маршрута'),
        external('left', 'Левая проверка'),
        external('right', 'Правая проверка'),
        program('join', 'Сводная проверка', "print('ok')"),
        external('unused', 'Неактивная ветвь'),
      ],
      [
        { from: 'gate', to: 'left', on: 'pass' },
        { from: 'gate', to: 'right', on: 'pass' },
        { from: 'gate', to: 'unused', on: 'fail' },
        { from: 'left', to: 'join', on: 'pass' },
        { from: 'right', to: 'join', on: 'pass' },
        { from: 'join', to: 'join', on: 'fail', maxReturns: 2 },
      ],
    );
    await l.page.evaluate(
      async ({ project, workflowJson }) => {
        const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
        const workflow = JSON.parse(workflowJson) as HarnessGraph;
        await core.previewHarnessWorkflow(workflow);
        await core.saveHarnessWorkflow(project, workflow);
      },
      { project: box.repo, workflowJson: JSON.stringify(workflow) },
    );
    await openHarness(l.page);
    const graphRegion = l.page.getByRole('region', { name: 'Граф этапов' });
    const resize = async (width: number, height: number) => {
      await l.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size.width, size.height), {
        width,
        height,
      });
      await expect.poll(() => l.page.evaluate(() => window.innerWidth)).toBe(width);
    };
    const capture = async (name: string) => {
      const directory = process.env.P2A_UI_CYCLE3_VISUAL;
      const output = directory ? path.join(directory, name) : testInfo.outputPath(name);
      if (directory) fs.mkdirSync(directory, { recursive: true });
      await l.page.screenshot({ path: output });
    };
    const layoutMetrics = () =>
      l.page.evaluate(() => {
        const rect = (element: Element) => {
          const value = element.getBoundingClientRect();
          return { left: value.left, top: value.top, right: value.right, bottom: value.bottom, width: value.width, height: value.height };
        };
        const workArea = document.querySelector('.harness-workflow');
        const layout = document.querySelector('.harness-editor-layout');
        const list = document.querySelector('.harness-stage-list');
        const editorColumn = layout?.children.item(1);
        const form = document.querySelector('.harness-stage-editor');
        const fields = form?.querySelector('.harness-fields');
        const fieldRects = fields ? [...fields.children].slice(0, 2).map(rect) : [];
        const scroller = document.querySelector('.harness-graph-scroller') as HTMLElement | null;
        return {
          viewport: window.innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          workArea: workArea ? rect(workArea) : null,
          layout: layout ? rect(layout) : null,
          list: list ? rect(list) : null,
          editorColumn: editorColumn ? rect(editorColumn) : null,
          form: form ? rect(form) : null,
          firstFields: fieldRects,
          graphWidth: scroller?.scrollWidth ?? 0,
          graphClientWidth: scroller?.clientWidth ?? 0,
        };
      });

    await resize(1440, 1000);
    await graphRegion.scrollIntoViewIfNeeded();
    const wide = await layoutMetrics();
    expect(wide.documentWidth).toBeLessThanOrEqual(wide.viewport);
    expect(wide.list).not.toBeNull();
    expect(wide.editorColumn).not.toBeNull();
    expect(Math.abs(wide.list!.top - wide.editorColumn!.top)).toBeLessThan(8);
    expect(wide.firstFields).toHaveLength(2);
    expect(Math.abs(wide.firstFields[0].top - wide.firstFields[1].top)).toBeLessThan(8);
    expect(wide.firstFields[0].left).toBeLessThan(wide.firstFields[1].left);
    await capture('wide.png');

    await resize(900, 900);
    const narrow = await layoutMetrics();
    expect(narrow.documentWidth).toBeLessThanOrEqual(narrow.viewport);
    expect(narrow.list).not.toBeNull();
    expect(narrow.editorColumn).not.toBeNull();
    expect(narrow.editorColumn!.top).toBeGreaterThanOrEqual(narrow.list!.bottom - 1);
    expect(narrow.firstFields).toHaveLength(2);
    expect(narrow.firstFields[0].top).toBeLessThan(narrow.firstFields[1].top);
    expect(narrow.graphWidth).toBeGreaterThan(narrow.graphClientWidth);
    await graphRegion.scrollIntoViewIfNeeded();
    await capture('narrow.png');

    await resize(1440, 1000);
    await graphRegion.scrollIntoViewIfNeeded();
    const original = await l.page.evaluate(async (project) => {
      const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
      return core.getHarnessWorkflow(project);
    }, box.repo);
    expect(original).toEqual(workflow);
    await l.page.getByLabel('Задача для этого запуска').fill('Отладить ошибочный маршрут');

    const leftNode = graphRegion.getByRole('button', { name: 'Блок Левая проверка, ID left' });
    await leftNode.focus();
    await l.page.keyboard.press('Enter');
    await expect(leftNode).toHaveAttribute('aria-pressed', 'true');

    const from = graphRegion.getByLabel('Связь 1: из этапа');
    await from.focus();
    await l.page.keyboard.press('Enter');
    await l.page.keyboard.press('ArrowDown');
    await l.page.keyboard.press('ArrowDown');
    await l.page.keyboard.press('ArrowDown');
    await l.page.keyboard.press('Enter');
    await expect(from).toBeFocused();
    await expect(from).toContainText('Сводная проверка');
    const alert = l.page.locator('.harness-error[role="alert"]');
    await expect(alert).toContainText('left');
    await expect(alert).toContainText('join');
    await expect(graphRegion.locator('.harness-graph-node')).toHaveCount(5);
    await expect(graphRegion.locator('.harness-edge-list > li')).toHaveCount(6);
    await expect(leftNode).toHaveAttribute('aria-pressed', 'true');
    await expect(l.page.getByRole('button', { name: 'Сохранить и разрешить команды' })).toBeDisabled();
    await expect(l.page.getByRole('button', { name: 'Запустить', exact: true })).toBeDisabled();
    expect(
      await l.page.evaluate(
        async (project) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.getHarnessWorkflow(project),
        box.repo,
      ),
    ).toEqual(workflow);
    await expect(graphRegion.locator('.harness-return-band')).toContainText('до 2 раз');

    const routing = await l.page.evaluate(() => {
      const nodes = [...document.querySelectorAll<HTMLElement>('.harness-graph-node')].map((node) => node.getBoundingClientRect());
      const paths = [...document.querySelectorAll<SVGPathElement>('path[data-edge-route]')];
      const labels = [...document.querySelectorAll<SVGRectElement>('.harness-edge-label rect')].map((node) => node.getBoundingClientRect());
      const intersections: string[] = [];
      for (const [pathIndex, path] of paths.entries()) {
        const transform = path.getScreenCTM();
        if (!transform) throw new Error('Missing SVG screen transform');
        const length = path.getTotalLength();
        for (let distance = 0; distance <= length; distance += 2) {
          const point = path.getPointAtLength(distance);
          const screen = new DOMPoint(point.x, point.y).matrixTransform(transform);
          if (
            nodes.some(
              (node) => screen.x > node.left + 2 && screen.x < node.right - 2 && screen.y > node.top + 2 && screen.y < node.bottom - 2,
            )
          ) {
            intersections.push(`path ${pathIndex} at ${Math.round(distance)}px`);
            break;
          }
        }
      }
      const labelIntersections = labels.flatMap((label, labelIndex) =>
        nodes
          .map((node, nodeIndex) => ({ node, nodeIndex }))
          .filter(({ node }) => label.left < node.right && label.right > node.left && label.top < node.bottom && label.bottom > node.top)
          .map(({ nodeIndex }) => `label ${labelIndex} overlaps node ${nodeIndex}`),
      );
      const labelCollisions = labels.flatMap((label, labelIndex) =>
        labels
          .slice(labelIndex + 1)
          .map((other, offset) => ({ other, otherIndex: labelIndex + offset + 1 }))
          .filter(
            ({ other }) => label.left < other.right && label.right > other.left && label.top < other.bottom && label.bottom > other.top,
          )
          .map(({ otherIndex }) => `label ${labelIndex} overlaps label ${otherIndex}`),
      );
      return {
        pathCount: paths.length,
        labelCount: labels.length,
        intersections,
        labelIntersections,
        labelCollisions,
        dataLayout: document.querySelector('.harness-graph-scroller')?.getAttribute('data-layout'),
        documentWidth: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
        graphWidth: (document.querySelector('.harness-graph-scroller') as HTMLElement).scrollWidth,
        graphClientWidth: (document.querySelector('.harness-graph-scroller') as HTMLElement).clientWidth,
      };
    });
    expect(routing.dataLayout).toBe('invalid-route');
    expect(routing.pathCount).toBe(5);
    expect(routing.labelCount).toBe(5);
    expect(routing.intersections).toEqual([]);
    expect(routing.labelIntersections).toEqual([]);
    expect(routing.labelCollisions).toEqual([]);
    expect(routing.documentWidth).toBeLessThanOrEqual(routing.viewport);
    const visualDirectory = process.env.P2A_UI_CYCLE3_VISUAL;
    if (visualDirectory) {
      fs.writeFileSync(path.join(visualDirectory, 'metrics.json'), `${JSON.stringify({ wide, narrow, invalid: routing }, null, 2)}\n`);
    }
    await graphRegion.evaluate((element) => element.scrollIntoView({ block: 'start' }));
    await capture('invalid.png');

    await l.page.keyboard.press('ArrowUp');
    await l.page.keyboard.press('ArrowUp');
    await l.page.keyboard.press('ArrowUp');
    await l.page.keyboard.press('ArrowUp');
    await l.page.keyboard.press('Enter');
    await expect(from).toBeFocused();
    await expect(from).toContainText('Выбор маршрута');
    await expect(l.page.locator('.harness-error[role="alert"]')).toHaveCount(0);
    await expect(graphRegion.locator('.harness-graph-scroller')).toHaveAttribute('data-layout', 'dag');
    await expect(graphRegion.locator('.harness-return-band')).toContainText('до 2 раз');
    await expect(l.page.getByRole('button', { name: 'Сохранить и разрешить команды' })).toBeEnabled();
    await expect(leftNode).toHaveAttribute('aria-pressed', 'true');

    const deleteSecondEdge = graphRegion.getByRole('button', { name: 'Удалить связь 2' });
    await deleteSecondEdge.focus();
    await l.page.keyboard.press('Enter');
    await expect(graphRegion.locator('.harness-edge-list > li')).toHaveCount(5);
    const unsaved = await l.page.evaluate(
      async (project) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.getHarnessWorkflow(project),
      box.repo,
    );
    expect(unsaved).toEqual(workflow);
    await l.page.getByRole('button', { name: 'Сохранить и разрешить команды' }).click();
    await expect(l.page.locator('.harness-notice')).toContainText('Сценарий сохранён');
    const saved = await l.page.evaluate(
      async (project) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.getHarnessWorkflow(project),
      box.repo,
    );
    if (saved.version !== 2) throw new Error('Expected graph workflow');
    expect(saved.edges).toHaveLength(5);
    expect(saved.edges).toContainEqual({ from: 'join', to: 'join', on: 'fail', maxReturns: 2 });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness P2a UI: persisted graph quarantine survives restart and disables run effects', async () => {
  const box = makeSandbox();
  let l = await launch(box, { HARNESS_TEST_PYTHON: python });
  let appOpen = true;
  const fence = (id: string) => path.join(box.profile, 'data', 'harness', 'runs', `${id}.json.dirty`);
  const runFile = (id: string) => path.join(box.profile, 'data', 'harness', 'runs', `${id}.json`);
  const holdBackEffect = path.join(box.root, 'must-remain-absent.txt');
  const failureCount = path.join(box.root, 'failure-count.txt');
  const passCount = path.join(box.root, 'pass-count.txt');
  const jsonPath = (value: string) => JSON.stringify(value).slice(1, -1);
  const capture = async (name: string) => {
    const directory = process.env.P2A_UI_QUARANTINE_VISUAL;
    if (!directory) return;
    fs.mkdirSync(directory, { recursive: true });
    await l.page.screenshot({ path: path.join(directory, name), fullPage: true });
  };
  let waitingRun: HarnessRun;
  let failedRun: HarnessRun;
  let passedRun: HarnessRun;
  let waitingFileBefore: string;
  let failedFileBefore: string;
  let passedFileBefore: string;
  try {
    await openHarness(l.page);
    const waitingWorkflow = graph(
      'Карантин внешнего отчёта',
      [
        external('receipt', 'Подтверждение ревизии'),
        program('effect', 'Следующая команда', `import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('unexpected')`, [holdBackEffect]),
      ],
      [{ from: 'receipt', to: 'effect', on: 'pass' }],
    );
    waitingRun = await startOnProject(l, box.repo, waitingWorkflow, 'Quarantine waiting report');
    waitingRun = await waitForRun(l.page, waitingRun.id, (run) => run.status === 'waiting', 'External report should be waiting');
    waitingFileBefore = fs.readFileSync(runFile(waitingRun.id), 'utf8');
    fs.writeFileSync(fence(waitingRun.id), 'test fixture: unresolved graph storage write after receipt\n');

    const failedWorkflow = graph(
      'Карантин после отказа команды',
      [
        program(
          'failure',
          'Команда с известным отказом',
          `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text()+'x' if p.exists() else 'x'); raise SystemExit(9)`,
          [failureCount],
        ),
        external('afterFailure', 'Проверка после отказа'),
      ],
      [{ from: 'failure', to: 'afterFailure', on: 'pass' }],
    );
    failedRun = await startOnProject(l, box.repo, failedWorkflow, 'Quarantine failed program');
    failedRun = await waitForRun(l.page, failedRun.id, (run) => run.status === 'failed', 'Program failure should be saved');
    failedFileBefore = fs.readFileSync(runFile(failedRun.id), 'utf8');
    fs.writeFileSync(fence(failedRun.id), 'test fixture: unresolved graph storage write after failure\n');

    const passedWorkflow = graph(
      'Карантин после успешной команды',
      [
        external('receipt', 'Подтверждение перед успешной командой'),
        program(
          'passed',
          'Успешная команда',
          `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text()+'x' if p.exists() else 'x')`,
          [passCount],
        ),
      ],
      [{ from: 'receipt', to: 'passed', on: 'pass' }],
    );
    passedRun = await startOnProject(l, box.repo, passedWorkflow, 'Quarantine passed program');
    passedRun = await waitForRun(l.page, passedRun.id, (run) => run.status === 'waiting', 'External report should be waiting');
    await submitEvidence(l, passedRun.id, 'receipt', receipt(passedRun, 'receipt', 'quarantine-test', passedRun.baseSha!));
    passedRun = await waitForRun(l.page, passedRun.id, (run) => run.status === 'passed', 'Program success should be saved');
    passedFileBefore = fs.readFileSync(runFile(passedRun.id), 'utf8');
    await l.page.getByRole('button', { name: 'Обновить', exact: true }).click();
    const passedChoice = l.page.locator('.harness-run-choice').filter({ hasText: 'Quarantine passed program' });
    await expect(passedChoice).toContainText('Пройдено');
    let startButton = l.page.getByRole('button', { name: 'Запустить', exact: true });
    await l.page.getByLabel('Задача для этого запуска').fill('Проверить обновление выбранного прогона');
    await passedChoice.click();
    const liveDetail = l.page.getByRole('region', { name: 'Детали прогона' });
    await expect(liveDetail.locator('.harness-status.is-passed').first()).toHaveText('Пройдено');
    await expect(startButton).toBeEnabled();
    fs.writeFileSync(fence(passedRun.id), 'test fixture: unresolved graph storage write after success\n');
    const liveQuarantine = liveDetail.getByRole('status', { name: 'Прогон в карантине' });
    await expect(liveQuarantine).toContainText('unresolved graph storage write after success');
    await expect(liveQuarantine).toContainText('Последний сохранённый статус: Пройдено');
    await expect(liveDetail.locator('.harness-status.is-quarantined')).toHaveText('Карантин');
    await expect(passedChoice).toContainText('Карантин');
    await expect(passedChoice).toContainText('последний сохранённый статус: Пройдено (не подтверждён)');
    await expect(startButton).toBeDisabled();
    await capture('passed-quarantine.png');

    const quarantined = await l.page.evaluate(async (project) => {
      const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
      return core.listHarnessRuns(project);
    }, box.repo);
    expect(quarantined.find((run) => run.id === waitingRun.id)?.quarantineReason).toContain('unresolved graph storage write after receipt');
    expect(quarantined.find((run) => run.id === failedRun.id)?.quarantineReason).toContain('unresolved graph storage write after failure');
    expect(quarantined.find((run) => run.id === passedRun.id)?.quarantineReason).toContain('unresolved graph storage write after success');
    expect(fs.readFileSync(runFile(waitingRun.id), 'utf8')).toBe(waitingFileBefore);
    expect(fs.readFileSync(runFile(failedRun.id), 'utf8')).toBe(failedFileBefore);
    expect(fs.readFileSync(runFile(passedRun.id), 'utf8')).toBe(passedFileBefore);
    await quit(l);
    appOpen = false;

    l = await launch(box, { HARNESS_TEST_PYTHON: python });
    appOpen = true;
    await openHarness(l.page);
    startButton = l.page.getByRole('button', { name: 'Запустить', exact: true });
    const failedChoice = l.page.locator('.harness-run-choice').filter({ hasText: 'Quarantine failed program' });
    const waitingChoice = l.page.locator('.harness-run-choice').filter({ hasText: 'Quarantine waiting report' });
    await expect(failedChoice).toContainText('Карантин');
    await expect(failedChoice).toContainText('последний сохранённый статус: Ошибка (не подтверждён)');

    await l.page.getByLabel('Задача для этого запуска').fill('Нельзя запускать из выбранного карантинного снимка');
    await failedChoice.click();
    const detail = l.page.getByRole('region', { name: 'Детали прогона' });
    const quarantine = detail.getByRole('status', { name: 'Прогон в карантине' });
    await expect(quarantine).toContainText('unresolved graph storage write after failure');
    await expect(quarantine).toContainText('Последний сохранённый статус: Ошибка');
    await expect(quarantine).toContainText('не подтверждает, какие эффекты уже произошли');
    await expect(quarantine).toContainText(result(failedRun, 'failure').executionId!);
    await expect(quarantine).toContainText(python);
    await expect(quarantine).toContainText(jsonPath(failureCount));
    await expect(detail.locator('.harness-status.is-quarantined')).toHaveText('Карантин');
    await expect(detail.getByRole('button', { name: 'Новый цикл' })).toBeDisabled();
    await expect(startButton).toBeDisabled();
    await capture('failed-quarantine.png');

    const passedChoiceAfterRestart = l.page.locator('.harness-run-choice').filter({ hasText: 'Quarantine passed program' });
    await passedChoiceAfterRestart.click();
    await expect(quarantine).toContainText('unresolved graph storage write after success');
    await expect(quarantine).toContainText('Последний сохранённый статус: Пройдено');
    await expect(quarantine).toContainText(result(passedRun, 'passed').executionId!);
    await expect(detail.locator('.harness-status.is-quarantined')).toHaveText('Карантин');
    await expect(startButton).toBeDisabled();
    await expect(l.page.getByRole('button', { name: 'Новый цикл' })).toHaveCount(0);
    expect(fs.readFileSync(passCount, 'utf8')).toBe('x');
    await capture('passed-quarantine-restarted.png');

    await waitingChoice.click();
    await expect(quarantine).toContainText('unresolved graph storage write after receipt');
    await expect(quarantine).toContainText(result(waitingRun, 'receipt').executionId!);
    await expect(quarantine).toContainText(result(waitingRun, 'effect').executionId!);
    await expect(quarantine).toContainText(jsonPath(holdBackEffect));
    await expect(detail.getByRole('button', { name: 'Передать отчёт', exact: true })).toBeDisabled();
    await expect(detail.getByLabel('Отчёт · JSON')).toBeDisabled();
    await expect(startButton).toBeDisabled();
    expect(fs.existsSync(holdBackEffect)).toBe(false);
    expect(fs.readFileSync(failureCount, 'utf8')).toBe('x');
    expect(fs.readFileSync(passCount, 'utf8')).toBe('x');
    expect(fs.readFileSync(runFile(waitingRun.id), 'utf8')).toBe(waitingFileBefore);
    expect(fs.readFileSync(runFile(failedRun.id), 'utf8')).toBe(failedFileBefore);
    expect(fs.readFileSync(runFile(passedRun.id), 'utf8')).toBe(passedFileBefore);
    expect(l.errors).toEqual([]);
  } finally {
    if (appOpen) await quit(l);
    box.cleanup();
  }
});

test('Harness P2a UI: late healthy list and poll replies keep quarantine until a fresh selected read', async () => {
  const box = makeSandbox();
  const l = await launch(box, { HARNESS_TEST_PYTHON: python });
  const fence = (id: string) => path.join(box.profile, 'data', 'harness', 'runs', `${id}.json.dirty`);
  const counter = path.join(box.root, 'quarantine-authority-count.txt');
  const installGate = async (method: 'listHarnessRuns' | 'getHarnessRun') =>
    l.app.evaluate(({ ipcMain }, methodName) => {
      type ReplyGate = { held: boolean; holdNext: boolean; release: () => void };
      type IpcHandler = (event: unknown, method: string, args: unknown[]) => Promise<unknown>;
      const ipc = ipcMain as unknown as {
        _invokeHandlers: Map<string, IpcHandler>;
        removeHandler: (channel: string) => void;
        handle: (channel: string, listener: IpcHandler) => void;
      };
      const original = ipc._invokeHandlers.get('core:call');
      if (!original) throw new Error('Missing core:call IPC handler');
      const gate: ReplyGate = { held: false, holdNext: true, release: () => {} };
      (globalThis as typeof globalThis & { __harnessReplyGate?: ReplyGate }).__harnessReplyGate = gate;
      ipc.removeHandler('core:call');
      ipc.handle('core:call', async (event, name, args) => {
        const reply = await original(event, name, args);
        if (name !== methodName || !gate.holdNext) return reply;
        gate.holdNext = false;
        gate.held = true;
        return new Promise((resolve) => {
          gate.release = () => resolve(reply);
        });
      });
    }, method);
  const waitHeld = () =>
    expect
      .poll(() =>
        l.app.evaluate(() => (globalThis as typeof globalThis & { __harnessReplyGate: { held: boolean } }).__harnessReplyGate.held),
      )
      .toBe(true);
  const release = () =>
    l.app.evaluate(() => (globalThis as typeof globalThis & { __harnessReplyGate: { release: () => void } }).__harnessReplyGate.release());

  try {
    await openHarness(l.page);
    const workflow = graph(
      'Карантин и запоздалые ответы',
      [
        program(
          'count',
          'Счётчик Python',
          `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text()+'x' if p.exists() else 'x')`,
          [counter],
        ),
      ],
      [],
    );
    const run = await startOnProject(l, box.repo, workflow, 'Проверить авторитет карантина');
    await waitForRun(l.page, run.id, (value) => value.status === 'passed', 'Python effect should complete once');
    const refresh = l.page.getByRole('button', { name: 'Обновить', exact: true });
    const choice = l.page.locator('.harness-run-choice').filter({ hasText: 'Проверить авторитет карантина' });
    await refresh.click();
    await expect(choice).toContainText('Пройдено');
    await choice.click();
    await l.page.getByLabel('Задача для этого запуска').fill('Нельзя повторять эффект при quarantine');
    const detail = l.page.getByRole('region', { name: 'Детали прогона' });
    const start = l.page.getByRole('button', { name: 'Запустить', exact: true });
    await expect(detail.locator('.harness-status.is-passed').first()).toHaveText('Пройдено');
    await expect(start).toBeEnabled();

    // A real, already-computed healthy list reply is delivered after a quarantine poll.
    await installGate('listHarnessRuns');
    await refresh.click();
    await waitHeld();
    fs.writeFileSync(fence(run.id), 'test fixture: unresolved graph storage write\n');
    await expect(detail.locator('.harness-status.is-quarantined')).toHaveText('Карантин');
    await expect(start).toBeDisabled();
    await release();
    await expect(choice).toContainText('Карантин');
    await choice.click();
    await expect(detail.getByRole('status', { name: 'Прогон в карантине' })).toBeVisible();
    await expect(start).toBeDisabled();
    expect(fs.readFileSync(counter, 'utf8')).toBe('x');

    // Removing only this fixture permits a fresh post-observation selected get to reconcile.
    fs.rmSync(fence(run.id));
    await choice.click();
    await expect(detail.locator('.harness-status.is-passed').first()).toHaveText('Пройдено');
    await expect(choice).toContainText('Пройдено');
    await expect(start).toBeEnabled();

    // A healthy poll already in flight cannot override the next quarantine observation.
    await installGate('getHarnessRun');
    await waitHeld();
    fs.writeFileSync(fence(run.id), 'test fixture: second unresolved graph storage write\n');
    await refresh.click();
    await expect(choice).toContainText('Карантин');
    await expect(detail.locator('.harness-status.is-quarantined')).toHaveText('Карантин');
    await release();
    await expect(detail.getByRole('status', { name: 'Прогон в карантине' })).toBeVisible();
    await expect(start).toBeDisabled();
    expect(fs.readFileSync(counter, 'utf8')).toBe('x');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness P2a UI: repeat selection revokes Start and project switch ignores a late quarantine read', async () => {
  const box = makeSandbox();
  const l = await launch(box, { HARNESS_TEST_PYTHON: python });
  const fence = (id: string) => path.join(box.profile, 'data', 'harness', 'runs', `${id}.json.dirty`);
  const runFile = (id: string) => path.join(box.profile, 'data', 'harness', 'runs', `${id}.json`);
  const counter = path.join(box.root, 'pending-selection-count.txt');

  try {
    await openHarness(l.page);
    const workflow = graph(
      'Повторный выбор карантинного прогона',
      [
        program(
          'count',
          'Счётчик Python',
          `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text()+'x' if p.exists() else 'x')`,
          [counter],
        ),
      ],
      [],
    );
    const run = await startOnProject(l, box.repo, workflow, 'Проверить ожидание адресного чтения');
    await waitForRun(l.page, run.id, (value) => value.status === 'passed', 'Python effect should complete once');
    const jsonBefore = fs.readFileSync(runFile(run.id), 'utf8');
    const refresh = l.page.getByRole('button', { name: 'Обновить', exact: true });
    const choice = l.page.locator('.harness-run-choice').filter({ hasText: 'Проверить ожидание адресного чтения' });
    await refresh.click();
    await expect(l.page.getByText('Загрузка истории…', { exact: true })).toHaveCount(0);
    await expect(choice).toContainText('Пройдено');
    await choice.click();
    await l.page.getByLabel('Задача для этого запуска').fill('Нельзя запускать до свежей проверки');
    const start = l.page.getByRole('button', { name: 'Запустить', exact: true });
    const detail = l.page.getByRole('region', { name: 'Детали прогона' });
    await expect(detail.locator('.harness-status.is-passed').first()).toHaveText('Пройдено');
    await expect(start).toBeEnabled();

    await holdCoreReply(l, 'getHarnessRun', run.id);
    fs.writeFileSync(fence(run.id), 'test fixture: pending selection quarantine\n');
    await choice.click();
    await waitForHeldReply(l);
    await expect(l.page.getByRole('status')).toContainText('Проверяется выбранный прогон');
    await expect(start).toBeDisabled();
    await expect(detail.locator('.harness-status.is-passed').first()).toHaveText('Пройдено');
    expect(fs.readFileSync(counter, 'utf8')).toBe('x');

    const secondRepo = path.join(box.root, 'second-project');
    fs.cpSync(box.repo, secondRepo, { recursive: true });
    await l.app.evaluate(({ dialog }, project) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [project] })) as typeof dialog.showOpenDialog;
    }, secondRepo);
    await l.page.getByRole('button', { name: 'Открыть проект', exact: true }).click();
    await expect(l.page.locator('.harness-meta.mono.harness-wrap').filter({ hasText: secondRepo })).toBeVisible();
    await expect(l.page.getByText('Прогонов пока нет. Настройте этапы и запустите задачу')).toBeVisible();
    await releaseHeldReply(l);
    await expect(l.page.getByRole('region', { name: 'Детали прогона' })).toHaveCount(0);
    await expect(l.page.locator('.harness-run-choice')).toHaveCount(0);
    expect(fs.readFileSync(runFile(run.id), 'utf8')).toBe(jsonBefore);
    const runs = await l.page.evaluate(
      (project) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.listHarnessRuns(project),
      box.repo,
    );
    expect(runs.map((item) => item.id)).toEqual([run.id]);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness P2a UI: pending selection keeps waiting forms and failed retries disabled', async () => {
  const box = makeSandbox();
  const l = await launch(box, { HARNESS_TEST_PYTHON: python });
  const fence = (id: string) => path.join(box.profile, 'data', 'harness', 'runs', `${id}.json.dirty`);
  const runFile = (id: string) => path.join(box.profile, 'data', 'harness', 'runs', `${id}.json`);
  const failureCount = path.join(box.root, 'selection-failure-count.txt');

  try {
    const waitingWorkflow = graph('Ожидание внешнего отчёта', [external('receipt', 'Подтверждение ревизии')], []);
    let waitingRun = await startOnProject(l, box.repo, waitingWorkflow, 'Нужен внешний отчёт');
    waitingRun = await waitForRun(l.page, waitingRun.id, (value) => value.status === 'waiting', 'External stage should wait');
    const waitingJson = fs.readFileSync(runFile(waitingRun.id), 'utf8');

    const failedWorkflow = graph(
      'Известная ошибка команды',
      [
        program(
          'failure',
          'Команда возвращает ошибку',
          `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text()+'x' if p.exists() else 'x'); raise SystemExit(9)`,
          [failureCount],
        ),
      ],
      [],
    );
    let failedRun = await startOnProject(l, box.repo, failedWorkflow, 'Ошибка с сохранённым результатом');
    failedRun = await waitForRun(l.page, failedRun.id, (value) => value.status === 'failed', 'Program should fail');
    const failedJson = fs.readFileSync(runFile(failedRun.id), 'utf8');

    await openHarness(l.page);
    const refresh = l.page.getByRole('button', { name: 'Обновить', exact: true });
    await refresh.click();
    await expect(l.page.getByText('Загрузка истории…', { exact: true })).toHaveCount(0);
    const waitingChoice = l.page.locator('.harness-run-choice').filter({ hasText: 'Нужен внешний отчёт' });
    const failedChoice = l.page.locator('.harness-run-choice').filter({ hasText: 'Ошибка с сохранённым результатом' });
    await waitingChoice.click();
    const detail = l.page.getByRole('region', { name: 'Детали прогона' });
    const evidence = detail.getByRole('region', { name: /Форма отчёта/ });
    const evidenceInput = evidence.getByLabel('Отчёт · JSON');
    const evidenceButton = evidence.getByRole('button', { name: 'Передать отчёт', exact: true });
    const start = l.page.getByRole('button', { name: 'Запустить', exact: true });
    await expect(evidenceInput).toBeEnabled();
    await expect(evidenceButton).toBeEnabled();

    await holdCoreReply(l, 'getHarnessRun', waitingRun.id);
    fs.writeFileSync(fence(waitingRun.id), 'test fixture: pending waiting selection fence\n');
    await waitingChoice.click();
    await waitForHeldReply(l);
    await expect(evidenceInput).toBeDisabled();
    await expect(evidenceButton).toBeDisabled();
    await expect(start).toBeDisabled();
    await releaseHeldReply(l);
    await expect(detail.getByRole('status', { name: 'Прогон в карантине' })).toBeVisible();
    await expect(evidenceInput).toBeDisabled();
    expect(fs.readFileSync(runFile(waitingRun.id), 'utf8')).toBe(waitingJson);

    fs.rmSync(fence(waitingRun.id));
    await waitingChoice.click();
    await expect(evidenceInput).toBeEnabled();
    await failedChoice.click();
    await expect(detail.locator('.harness-status.is-failed').first()).toHaveText('Ошибка');
    const retry = detail.getByRole('button', { name: 'Новый цикл', exact: true });
    await expect(retry).toBeEnabled();

    await holdCoreReply(l, 'getHarnessRun', failedRun.id);
    fs.writeFileSync(fence(failedRun.id), 'test fixture: pending failed selection fence\n');
    await failedChoice.click();
    await waitForHeldReply(l);
    await expect(retry).toBeDisabled();
    await expect(start).toBeDisabled();
    await releaseHeldReply(l);
    await expect(detail.getByRole('status', { name: 'Прогон в карантине' })).toBeVisible();
    await expect(retry).toBeDisabled();
    expect(fs.readFileSync(runFile(failedRun.id), 'utf8')).toBe(failedJson);
    expect(fs.readFileSync(failureCount, 'utf8')).toBe('x');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness P2a UI: delayed waiting history cannot roll back a passed action snapshot', async () => {
  const box = makeSandbox();
  const l = await launch(box, { HARNESS_TEST_PYTHON: python });
  const counter = path.join(box.root, 'stale-history-effect-count.txt');

  try {
    const workflow = graph(
      'Внешняя проверка перед командой',
      [
        external('receipt', 'Подтверждение ревизии'),
        program(
          'effect',
          'Команда после отчёта',
          `import pathlib,sys; p=pathlib.Path(sys.argv[1]); p.write_text(p.read_text()+'x' if p.exists() else 'x')`,
          [counter],
        ),
      ],
      [{ from: 'receipt', to: 'effect', on: 'pass' }],
    );
    const run = await startOnProject(l, box.repo, workflow, 'Сверить старый ответ истории');
    const waitingRun = await waitForRun(l.page, run.id, (value) => value.status === 'waiting', 'External stage should wait');
    await openHarness(l.page);
    const refresh = l.page.getByRole('button', { name: 'Обновить', exact: true });
    await refresh.click();
    await expect(l.page.getByText('Загрузка истории…', { exact: true })).toHaveCount(0);
    const choice = l.page.locator('.harness-run-choice').filter({ hasText: 'Сверить старый ответ истории' });
    await expect(choice).toContainText('Ждёт внешний отчёт');
    await choice.click();
    const detail = l.page.getByRole('region', { name: 'Детали прогона' });
    const evidence = detail.getByRole('region', { name: /Форма отчёта/ });
    const evidenceInput = evidence.getByLabel('Отчёт · JSON');
    const evidenceButton = evidence.getByRole('button', { name: 'Передать отчёт', exact: true });
    await expect(evidenceButton).toBeEnabled();

    await holdCoreReply(l, 'listHarnessRuns', box.repo);
    await refresh.click();
    await waitForHeldReply(l);
    const report = receipt(waitingRun, 'receipt', 'synthetic-ui-reviewer', waitingRun.baseSha!);
    await evidenceInput.fill(JSON.stringify(report, null, 2));
    await evidenceButton.click();
    await expect(detail.locator('.harness-status.is-passed').first()).toHaveText('Пройдено');
    await expect(choice).toContainText('Пройдено');
    await expect(evidence).toHaveCount(0);
    expect(fs.readFileSync(counter, 'utf8')).toBe('x');

    await releaseHeldReply(l);
    await expect(l.page.getByText('Загрузка истории…', { exact: true })).toHaveCount(0);
    await expect(choice).toContainText('Пройдено');
    await expect(detail.locator('.harness-status.is-passed').first()).toHaveText('Пройдено');
    await choice.click();
    await expect(detail.locator('.harness-status.is-passed').first()).toHaveText('Пройдено');
    await expect(choice).toContainText('Пройдено');
    expect(fs.readFileSync(counter, 'utf8')).toBe('x');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});
