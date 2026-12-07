import { expect, test } from '@playwright/test';
import type { PurpleFlowBridge } from '../src/shared/ipc';
import { launch, makeSandbox, quit } from './harness';

// Explicit opt-in: this test sends one real read-only request using the owner's existing CLI login.
test('live Codex connection uses discovered runtime and shows the selected model reply', async () => {
  test.skip(process.env.PURPLEFLOW_LIVE_CODEX !== '1', 'requires explicit consent to a live model request');
  const model = process.env.PURPLEFLOW_LIVE_MODEL || 'gpt-6.2-astra';
  const box = makeSandbox({
    settings: {
      enabledAgents: ['codex'],
      agents: { planner: 'codex', executor: 'codex', reviewer: 'codex' },
      models: { planner: model, executor: model, reviewer: model },
      proxy: { enabled: false },
      userConfig: true,
    },
  });
  const l = await launch(box);
  try {
    const tools = await l.page.evaluate(() => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.core.detectTools());
    expect(tools.codex.path).toBeTruthy();
    expect(tools.codex.error).toBeFalsy();
    await l.page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await l.page.getByRole('button', { name: 'Проверить подключение', exact: true }).click();
    const result = l.page.locator('.checks .check');
    await expect(result).toHaveCount(1, { timeout: 115_000 });
    await expect(result).toHaveClass(/is-ok/);
    await expect(result).toContainText(model);
    await expect(result).toContainText(/готово/i);
    await l.page.screenshot({ path: test.info().outputPath('live-codex-connection.png'), animations: 'disabled' });
    await test.info().attach('codex-runtime.json', {
      body: JSON.stringify(tools.codex, null, 2),
      contentType: 'application/json',
    });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});
