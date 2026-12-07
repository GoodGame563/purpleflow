import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { _electron as electron, expect, test } from '@playwright/test';
import type { PurpleFlowBridge } from '../src/shared/ipc';
import { launch, makeSandbox, quit } from './harness';

test('personal build: stale account and environment flags cannot enable removed services', async () => {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url ?? '');
    res.writeHead(500).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const box = makeSandbox({
    settings: {
      account: { email: 'legacy@example.test', token: 'old-token' },
      diagnostics: true,
      media: { enabled: true },
      proxy: { enabled: true, key: 'old-key' },
    },
  });
  const l = await launch(box, {
    PURPLEFLOW_ACCOUNT: 'on',
    PURPLEFLOW_API_URL: url,
    PURPLEFLOW_MEDIA_MCP_URL: `${url}/mcp`,
    PURPLEFLOW_ERROR_REPORTS: 'on',
    PURPLEFLOW_USAGE_EVENTS: 'on',
  });
  try {
    await l.page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await expect(l.page.getByRole('heading', { name: 'Инструменты', exact: true })).toBeVisible();
    await expect(l.page.getByRole('tab', { name: 'Аккаунт', exact: true })).toHaveCount(0);
    await expect(l.page.getByRole('tab', { name: 'Расход', exact: true })).toHaveCount(0);
    const result = await l.page.evaluate(async () => {
      const b = (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow;
      const settings = await b.settings.get();
      return {
        enabled: settings.accountEnabled,
        account: settings.account,
        login: await b.account.login('legacy@example.test', 'unused'),
        models: await b.proxyModels(),
        media: await b.account.mediaModels(),
        reportsErrors: b.reportsErrors,
      };
    });
    expect(result.enabled).toBe(false);
    expect(result.account).toBeNull();
    expect(result.login.ok).toBe(false);
    expect(result.models).toBeNull();
    expect(result.media.ok).toBe(false);
    expect(result.reportsErrors).toBe(false);
    // The attempt above exercises real IPC while an HTTP trap observes any legacy network request.
    expect(calls).toEqual([]);
    await l.page.screenshot({ path: test.info().outputPath('personal-settings.png'), animations: 'disabled' });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test('personal build: fresh profile opens local tool setup without a sign-in gate', async () => {
  const box = makeSandbox({ settings: { onboarded: false, authPrompted: false } });
  const l = await launch(box);
  try {
    await expect(l.page.getByRole('dialog', { name: 'Подготовим окружение' })).toBeVisible();
    await expect(l.page.getByRole('button', { name: /Войти|Зарегистрироваться/ })).toHaveCount(0);
    await l.page.screenshot({ path: test.info().outputPath('personal-onboarding.png'), animations: 'disabled' });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('personal build rejects an external development update feed before using it', async () => {
  const box = makeSandbox();
  const l = await launch(box, { PURPLEFLOW_UPDATE_URL: 'https://example.invalid/untrusted-updates/' });
  try {
    const state = await l.page.evaluate(() => (window as unknown as { purpleflow: PurpleFlowBridge }).purpleflow.update.state());
    expect(state).toEqual({
      kind: 'check-failed',
      message: 'Тестовая лента обновлений допускается только на этом компьютере.',
    });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('personal installer exposes tool selection without account or provider configuration', async () => {
  const box = makeSandbox();
  const app = await electron.launch({
    cwd: path.resolve(__dirname, '../../installer'),
    args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), '.'],
    env: { ...process.env, HARNESS_INSTALLER_USER_DATA: box.profile },
  });
  const page = await app.firstWindow();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((window) => window.hide()));
    await expect(page.getByRole('heading', { name: 'Установщик Harness', exact: true })).toBeVisible();
    await expect(page.locator('input[data-tool]')).toHaveCount(8);
    await expect(page.getByRole('button', { name: 'Проверить снова', exact: true })).toBeEnabled();
    const checkbox = page.locator('input[data-tool="harness"]');
    await checkbox.uncheck();
    await expect(checkbox).not.toBeChecked();
    await checkbox.check();
    const keys = await page.evaluate(() => Object.keys((window as unknown as { installer: object }).installer));
    expect(keys).not.toContain('account');
    expect(keys).not.toContain('connect');
    await expect(page.getByRole('button', { name: /Войти|Зарегистрироваться/ })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('personal-installer.png'), animations: 'disabled' });
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    box.cleanup();
  }
});
