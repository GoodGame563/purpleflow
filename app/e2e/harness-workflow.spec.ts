import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { launch, makeSandbox, quit } from './harness';
import type { PurpleFlowBridge } from '../src/shared/ipc';
import { installLegacyRun } from './legacy-run';

async function openHarness(page: Page) {
  await page.getByRole('button', { name: 'Сценарии', exact: true }).click();
  await page.getByRole('button', { name: 'Открыть проект', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Настройка этапов' })).toBeVisible();
}

async function oneStage(page: Page) {
  const remove = page.getByRole('button', { name: 'Удалить этап', exact: true });
  while (await remove.count()) await remove.click();
  await page.getByRole('button', { name: 'Добавить этап' }).click();
}

async function program(page: Page, args: string[]) {
  await page.getByLabel('Исполнение этапа', { exact: true }).click();
  await page.getByRole('option', { name: 'Программа', exact: true }).click();
  await page.getByLabel('Исполняемый файл').fill(process.execPath);
  await page.getByLabel('Аргументы · JSON-массив строк').fill(JSON.stringify(args));
  await page.getByLabel('Доступ программы', { exact: true }).click();
  await page.getByRole('option', { name: 'Доверенный хост · права вашей учётной записи' }).click();
}

test('Harness: saved template, one-off run, real program output, failure and blocked isolation', async () => {
  const info = test.info();
  const box = makeSandbox();
  const l = await launch(box);
  const { page } = l;
  try {
    await openHarness(page);
    await oneStage(page);
    await page.getByLabel('Название сценария', { exact: true }).fill('Проверка Node');
    await page.getByLabel('Название этапа', { exact: true }).fill('Сохранённый этап');
    await program(page, ['-e', 'process.stdout.write("harness-ok")']);
    await page.getByRole('button', { name: 'Сохранить и разрешить команды' }).click();
    await expect(page.locator('.harness-notice')).toContainText('Сценарий сохранён');
    await page.getByLabel('Название этапа', { exact: true }).fill('Разовый этап');
    await page.getByLabel('Задача для этого запуска').fill('Проверить запуск программы');
    await page.getByRole('button', { name: 'Запустить', exact: true }).click();
    const detail = page.getByRole('region', { name: 'Детали прогона' });
    await expect(detail.locator('.harness-section-head').first()).toContainText('Пройдено');
    await expect(detail.getByRole('heading', { name: 'Разовый этап' })).toBeVisible();
    await expect(detail.locator('.harness-output-group')).toContainText('harness-ok');
    await expect(detail).toContainText('Код выхода: 0');
    const saved = await page.evaluate(
      (project) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.getHarnessWorkflow(project),
      box.repo,
    );
    expect(saved.stages[0].title).toBe('Сохранённый этап');
    // Refreshing history must preserve the one-off draft.
    await page.getByRole('button', { name: 'Обновить', exact: true }).click();
    await expect(page.getByLabel('Название этапа', { exact: true })).toHaveValue('Разовый этап');
    await detail.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('harness-program.png') });

    await page
      .getByLabel('Аргументы · JSON-массив строк')
      .fill(JSON.stringify(['-e', 'process.stderr.write("expected failure"); process.exit(7)']));
    await page.getByRole('button', { name: 'Сохранить и разрешить команды' }).click();
    await page.getByRole('button', { name: 'Запустить', exact: true }).click();
    await expect(detail.locator('.harness-section-head').first()).toContainText('Ошибка');
    await expect(detail).toContainText('Код выхода: 7');
    await expect(detail.locator('.harness-output-group')).toContainText('expected failure');

    const forbidden = path.join(box.repo, 'must-not-exist.txt');
    await page
      .getByLabel('Аргументы · JSON-массив строк')
      .fill(JSON.stringify(['-e', `require('node:fs').writeFileSync(${JSON.stringify(forbidden)}, 'unexpected')`]));
    await page.getByLabel('Доступ программы', { exact: true }).click();
    await page.getByRole('option', { name: 'Только проект · блокируется без изоляции ОС' }).click();
    await page.getByRole('button', { name: 'Сохранить и разрешить команды' }).click();
    await page.getByRole('button', { name: 'Запустить', exact: true }).click();
    await expect(detail.locator('.harness-section-head').first()).toContainText('Заблокировано');
    expect(fs.existsSync(forbidden)).toBe(false);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness P2a: graph draft edits accessible edges and saves after preview validation', async () => {
  const box = makeSandbox();
  const l = await launch(box);
  try {
    await openHarness(l.page);
    await l.page.getByLabel('Роль этапа', { exact: true }).click();
    await expect(l.page.getByRole('option', { name: 'Исполнитель', exact: true })).toBeVisible();
    await l.page.keyboard.press('Escape');
    await l.page.getByLabel('Исполнение этапа', { exact: true }).click();
    await expect(l.page.getByRole('option', { name: 'Локальный агент', exact: true })).toBeVisible();
    await l.page.keyboard.press('Escape');
    await l.page.getByRole('button', { name: 'Новый граф проверок' }).click();
    await expect(l.page.getByRole('region', { name: 'Граф этапов' })).toBeVisible();
    const graphRole = l.page.getByLabel('Роль этапа', { exact: true });
    await graphRole.scrollIntoViewIfNeeded();
    await graphRole.click();
    await expect(l.page.getByRole('option')).toHaveCount(1);
    await expect(l.page.getByRole('option', { name: 'Проверки', exact: true })).toBeVisible();
    await l.page.keyboard.press('Escape');
    await l.page.getByLabel('Исполнение этапа', { exact: true }).click();
    await expect(l.page.getByRole('option', { name: 'Локальный агент', exact: true })).toHaveCount(0);
    await expect(l.page.getByRole('option', { name: 'Внешний агент / отчёт', exact: true })).toBeVisible();
    await l.page.keyboard.press('Escape');
    await expect(l.page.getByRole('note', { name: 'Предупреждения об эффектах графа' })).toContainText('могут менять проект одновременно');
    await expect(l.page.getByRole('note', { name: 'Предупреждения об эффектах графа' })).toContainText(
      'автоматических повторов после отказа нет',
    );
    await l.page.getByRole('button', { name: 'Добавить этап' }).click();
    await l.page.getByLabel('Название этапа', { exact: true }).fill('Сборка');
    await l.page.getByRole('button', { name: 'Добавить этап' }).click();
    await l.page.getByLabel('Название этапа', { exact: true }).fill('Итог');
    const graph = l.page.getByRole('region', { name: 'Граф этапов' });
    await expect(graph.locator('.harness-graph-node')).toHaveCount(3);
    const addEdge = graph.getByRole('button', { name: 'Добавить связь' });
    await addEdge.click();
    await expect(graph.locator('.harness-edge-row')).toHaveCount(1);
    await graph.getByLabel('Связь 1: из этапа').focus();
    await l.page.keyboard.press('Tab');
    await expect(graph.getByLabel('Связь 1: в этап')).toBeFocused();
    await l.page.keyboard.press('Space');
    await l.page.keyboard.press('ArrowDown');
    await l.page.keyboard.press('Enter');
    await expect(graph.getByLabel('Связь 1: в этап')).toBeFocused();
    await graph.getByLabel('Новая связь: из этапа').click();
    await l.page.getByRole('option', { name: 'Сборка', exact: true }).click();
    await graph.getByLabel('Новая связь: в этап').click();
    await l.page.getByRole('option', { name: 'Сборка', exact: true }).click();
    await graph.getByLabel('Новая связь: условие').click();
    await l.page.getByRole('option', { name: 'Возврат после отказа', exact: true }).click();
    await graph.getByLabel('Новый предел возвратов').fill('2');
    await graph.getByRole('button', { name: 'Добавить связь' }).click();
    await expect(graph.locator('.harness-graph-node').filter({ hasText: 'Сборка' })).toContainText('До 8 запусков за прогон');
    await expect(l.page.getByRole('note', { name: 'Предупреждения об эффектах графа' })).toContainText('до 2 возвратов за весь прогон');
    await expect(l.page.getByRole('button', { name: 'Сохранить сценарий' })).toBeEnabled();
    await l.page.getByRole('button', { name: 'Сохранить сценарий' }).click();
    await expect(l.page.locator('.harness-notice')).toContainText('Сценарий сохранён');
    const saved = await l.page.evaluate(
      (project) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.getHarnessWorkflow(project),
      box.repo,
    );
    expect(saved.version).toBe(2);
    if (saved.version !== 2) throw new Error('Expected graph workflow');
    expect(saved.edges).toEqual([
      { from: saved.stages[0].id, to: saved.stages[1].id, on: 'pass' },
      { from: saved.stages[1].id, to: saved.stages[1].id, on: 'fail', maxReturns: 2 },
    ]);
    const previewOrder = await l.page.evaluate(
      (workflowJson) =>
        (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.previewHarnessWorkflow(JSON.parse(workflowJson)),
      JSON.stringify(saved),
    );
    expect([...previewOrder].sort()).toEqual(saved.stages.map((stage) => stage.id).sort());
    const cycleRejected = await l.page.evaluate(
      async (workflowJson) => {
        const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
        try {
          await core.previewHarnessWorkflow(JSON.parse(workflowJson));
          return false;
        } catch {
          return true;
        }
      },
      JSON.stringify({ ...saved, edges: [...saved.edges, { from: saved.stages[1].id, to: saved.stages[0].id, on: 'pass' as const }] }),
    );
    expect(cycleRejected).toBe(true);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness: external stage waits after reopen and rejects a stale report before accepting evidence', async () => {
  const info = test.info();
  const box = makeSandbox();
  let l = await launch(box);
  try {
    await openHarness(l.page);
    await oneStage(l.page);
    await l.page.getByLabel('Название сценария', { exact: true }).fill('Внешний отчёт');
    await l.page.getByLabel('Название этапа', { exact: true }).fill('Внешняя проверка');
    await l.page.getByRole('button', { name: 'Сохранить сценарий' }).click();
    await expect(l.page.locator('.harness-notice')).toContainText('Сценарий сохранён');
    await l.page.getByLabel('Задача для этого запуска').fill('Сквозной тест внешнего отчёта');
    await l.page.getByRole('button', { name: 'Запустить', exact: true }).click();
    await expect(l.page.getByRole('heading', { name: 'Передать внешний отчёт' })).toBeVisible();
    expect(l.errors).toEqual([]);
    await quit(l);
    l = await launch(box);
    const { page } = l;
    await openHarness(page);
    await page.locator('.harness-run-choice').filter({ hasText: 'Сквозной тест внешнего отчёта' }).click();
    await expect(page.getByRole('heading', { name: 'Передать внешний отчёт' })).toBeVisible();
    const detail = page.getByRole('region', { name: 'Детали прогона' });
    const history = page.getByRole('region', { name: 'История прогонов', exact: true });
    const duration = detail
      .locator('.harness-facts > div')
      .filter({ has: page.locator('dt', { hasText: 'Длительность' }) })
      .locator('dd');
    const unsent = '{\n  "summary": "Ещё не отправлен",\n  "artifacts": []\n}\n';
    await page.getByLabel('Отчёт · JSON').fill(unsent);
    const beforeRefresh = await duration.innerText();
    await history.getByRole('button', { name: 'Обновить', exact: true }).click();
    await expect(duration).not.toHaveText(beforeRefresh);
    await expect(page.getByLabel('Отчёт · JSON')).toHaveValue(unsent);
    // A corrupt different run must stay visible as a list error after the selected run polls successfully.
    const corrupt = path.join(box.profile, 'data', 'harness', 'runs', 'corrupt-history.json');
    fs.writeFileSync(corrupt, '{');
    await history.getByRole('button', { name: 'Обновить', exact: true }).click();
    const listError = history.locator(':scope > .harness-error');
    await expect(listError).toBeVisible();
    const message = await listError.innerText();
    const beforePoll = await duration.innerText();
    await expect(duration).not.toHaveText(beforePoll);
    await expect(listError).toHaveText(message);
    await expect(history.locator('.harness-run-choice')).toHaveCount(1);
    await expect(page.getByLabel('Отчёт · JSON')).toHaveValue(unsent);
    fs.unlinkSync(corrupt);
    await history.getByRole('button', { name: 'Обновить', exact: true }).click();
    await expect(listError).toHaveCount(0);
    await expect(page.getByLabel('Отчёт · JSON')).toHaveValue(unsent);
    const report = {
      cycle: 2,
      actor: 'e2e-external-session',
      model: 'gpt-6.1-sol',
      effort: 'high',
      sha: box.git('rev-parse', 'HEAD'),
      verdict: 'pass',
      summary: 'Контрольный отчёт сквозного теста',
      artifacts: ['e2e-fixture'],
    };
    await page.getByLabel('Отчёт · JSON').fill(JSON.stringify(report));
    await page.getByRole('button', { name: 'Передать отчёт', exact: true }).click();
    await expect(page.locator('.harness-evidence').getByRole('alert')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Передать внешний отчёт' })).toBeVisible();
    await page.getByLabel('Отчёт · JSON').fill(JSON.stringify({ ...report, cycle: 1 }));
    await page.getByRole('button', { name: 'Передать отчёт', exact: true }).click();
    await expect(detail.locator('.harness-section-head').first()).toContainText('Пройдено');
    await expect(page.getByRole('heading', { name: 'Передать внешний отчёт' })).toHaveCount(0);
    await detail.locator('.harness-receipt summary').click();
    await expect(detail).toContainText('e2e-external-session');
    await expect(detail).toContainText(report.sha);
    await detail.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('harness-external.png') });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness F1: two reordered stage profiles survive reopen; one-off instruction belongs only to its run', async () => {
  const box = makeSandbox();
  let l = await launch(box);
  try {
    await openHarness(l.page);
    await oneStage(l.page);
    await l.page.getByLabel('Название сценария', { exact: true }).fill('Два профиля');
    await l.page.getByLabel('Название этапа', { exact: true }).fill('Исполнение');
    await l.page.getByLabel('Лимит времени, секунды').fill('2.007');
    await l.page.getByLabel('Reasoning / effort').fill('medium');
    await l.page.getByLabel('Инструкции этапа').fill('Сохранённая инструкция исполнителя');
    await l.page.getByLabel('Навыки', { exact: false }).fill('implementation\ntests');
    await l.page.getByLabel('Инструменты', { exact: false }).fill('read\nwrite');
    await l.page.getByRole('button', { name: 'Добавить этап' }).click();
    await l.page.getByLabel('Название этапа', { exact: true }).fill('Планирование');
    await l.page.getByLabel('Роль этапа', { exact: true }).click();
    await l.page.getByRole('option', { name: 'Планировщик', exact: true }).click();
    await l.page.getByLabel('Лимит времени, секунды').fill('1.001');
    await l.page.getByLabel('Модель', { exact: true }).fill('gpt-6.2-astra');
    await l.page.getByLabel('Инструкции этапа').fill('Сохранённая инструкция планировщика');
    await l.page.getByLabel('Навыки', { exact: false }).fill('planning');
    await l.page.getByLabel('Инструменты', { exact: false }).fill('read\ngit diff');
    await l.page.getByRole('button', { name: 'Переместить этап выше' }).click();
    await l.page.getByRole('button', { name: 'Сохранить сценарий' }).click();
    await expect(l.page.locator('.harness-notice')).toContainText('Сценарий сохранён');
    const saved = await l.page.evaluate(
      (project) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.getHarnessWorkflow(project),
      box.repo,
    );
    expect(saved.stages.map((stage) => stage.title)).toEqual(['Планирование', 'Исполнение']);
    expect(saved.stages.map((stage) => stage.timeoutMs)).toEqual([1001, 2007]);
    expect(l.errors).toEqual([]);
    await quit(l);
    l = await launch(box);
    const { page } = l;
    await openHarness(page);
    await expect(page.getByLabel('Название сценария', { exact: true })).toHaveValue('Два профиля');
    await expect(page.locator('.harness-stage-choice strong')).toHaveText(['Планирование', 'Исполнение']);
    for (let index = 0; index < saved.stages.length; index += 1) {
      const stage = saved.stages[index];
      if (stage.kind !== 'external') throw new Error('Expected external stage in F1 fixture');
      await page.locator('.harness-stage-choice').nth(index).click();
      await expect(page.getByLabel('Название этапа', { exact: true })).toHaveValue(stage.title);
      await expect(page.getByLabel('Лимит времени, секунды')).toHaveValue(String(stage.timeoutMs / 1000));
      await expect(page.getByLabel('Роль этапа', { exact: true })).toHaveText(index === 0 ? 'Планировщик' : 'Исполнитель');
      await expect(page.getByLabel('Исполнение этапа', { exact: true })).toHaveText('Внешний агент / отчёт');
      await expect(page.getByLabel('Модель', { exact: true })).toHaveValue(stage.profile.model);
      await expect(page.getByLabel('Reasoning / effort')).toHaveValue(stage.profile.effort);
      await expect(page.getByLabel('Инструкции этапа')).toHaveValue(stage.profile.instructions);
      await expect(page.getByLabel('Навыки', { exact: false })).toHaveValue(stage.profile.skills.join('\n'));
      await expect(page.getByLabel('Инструменты', { exact: false })).toHaveValue(stage.profile.tools.join('\n'));
    }
    await page.locator('.harness-stage-choice').first().click();
    const instruction = 'Разовая инструкция: проверить границы и вернуть план';
    await page.getByLabel('Инструкции этапа').fill(instruction);
    await page.getByLabel('Задача для этого запуска').fill('F1 разовая инструкция');
    await page.getByRole('button', { name: 'Запустить', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Передать внешний отчёт' })).toBeVisible();
    const result = await page.evaluate(async (project) => {
      const core = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core;
      return { template: await core.getHarnessWorkflow(project), runs: await core.listHarnessRuns(project) };
    }, box.repo);
    expect(result.template).toEqual(saved);
    const run = result.runs.find((item) => item.request === 'F1 разовая инструкция');
    expect(run).toBeDefined();
    const expected = structuredClone(saved);
    if (expected.stages[0].kind !== 'external') throw new Error('Expected external stage in F1 fixture');
    expected.stages[0].profile.instructions = instruction;
    expect(run?.workflow).toEqual(expected);
    await page.locator('.harness-snapshot summary').click();
    await expect(page.locator('.harness-snapshot .harness-output')).toContainText(instruction);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness F7: a slow first program exposes its running ID and command before completion', async () => {
  const box = makeSandbox();
  const l = await launch(box);
  const { page } = l;
  try {
    await openHarness(page);
    await oneStage(page);
    await page.getByLabel('Название сценария', { exact: true }).fill('Наблюдение программы');
    await page.getByLabel('Название этапа', { exact: true }).fill('Медленная программа');
    await program(page, ['-e', 'process.stdout.write("started\\n"); setTimeout(() => process.stdout.write("done\\n"), 3000)']);
    await page.getByRole('button', { name: 'Сохранить и разрешить команды' }).click();
    await expect(page.locator('.harness-notice')).toContainText('Сценарий сохранён');
    await page.getByLabel('Задача для этого запуска').fill('Наблюдать первый запуск до его завершения');
    await page.getByRole('button', { name: 'Запустить', exact: true }).click();
    const detail = page.getByRole('region', { name: 'Детали прогона' });
    await expect(detail.locator('.harness-section-head').first()).toContainText('Выполняется', { timeout: 5000 });
    await expect(detail.locator('.harness-result.is-running')).toBeVisible();
    const identity = detail.locator('.harness-section-head').first().locator('.harness-meta');
    const runId = (await identity.innerText()).split(' · ')[0];
    expect(runId).toMatch(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
    await expect(detail.locator('.harness-command')).toContainText(process.execPath);
    await expect(detail.locator('.harness-command')).toContainText('3000');
    await expect(page.getByRole('button', { name: 'Запустить', exact: true })).toBeEnabled();
    await detail.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath('harness-running-program.png') });
    await expect(detail.locator('.harness-section-head').first()).toContainText('Пройдено');
    await expect(identity).toContainText(runId);
    await expect(detail.locator('.harness-output-group')).toContainText('started');
    await expect(detail.locator('.harness-output-group')).toContainText('done');
    await expect(detail).toContainText('Код выхода: 0');
    await detail.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath('harness-completed-program.png') });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('Harness F1: an existing RunFile v1 opens on the stock PurpleFlow screen after visiting scenarios', async () => {
  const box = makeSandbox();
  const legacy = installLegacyRun(box);
  const l = await launch(box);
  const { page } = l;
  try {
    // The existing run and project predate the new workflow editor.
    const history = page.getByRole('navigation', { name: 'История', exact: true });
    await expect(history.locator('.side-run').filter({ hasText: legacy.title })).toBeVisible();
    await openHarness(page);
    await expect(page.getByRole('heading', { name: 'Настройка этапов' })).toBeVisible();
    await history.locator('.side-run').filter({ hasText: legacy.title }).click();
    await expect(page.locator('.run-head').getByRole('heading', { name: legacy.title, exact: true })).toBeVisible();
    await expect(page.locator('.run-head .mode-chip')).toContainText('Задача');
    await expect(page.locator('.run-head .pill')).toContainText('Готов');
    await expect(page.locator('.run-head .path')).toHaveAttribute('title', box.repo);
    await expect(page.getByRole('tab', { name: 'Таймлайн', exact: true })).toBeVisible();
    await expect(page.getByLabel('Время по стадиям')).toBeVisible();
    await expect(page.locator('.harness-run-detail')).toHaveCount(0);
    const restored = await page.evaluate(
      (id) => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.getRun(id),
      legacy.id,
    );
    expect(restored).toMatchObject({
      version: 2,
      id: legacy.id,
      mode: 'task',
      workspace: 'worktree',
      projectPath: box.repo,
      status: 'finished',
      tests: legacy.tests,
      reviews: legacy.reviews,
      gates: legacy.gates,
      attempts: legacy.attempts,
    });
    expect(box.calls()).toEqual([]);
    await page.screenshot({ path: test.info().outputPath('harness-legacy-run.png') });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});
