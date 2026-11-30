import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { launch, makeSandbox, quit } from './harness';
import type { PurpleFlowBridge } from '../src/shared/ipc';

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
    await expect(page.getByRole('status')).toContainText('Сценарий сохранён');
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
    await expect(l.page.getByRole('status')).toContainText('Сценарий сохранён');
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
    const detail = page.getByRole('region', { name: 'Детали прогона' });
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
