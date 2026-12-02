import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launch, makeSandbox, quit } from './harness';

test('registry distinguishes create, attach and add-member; rights are explicit and durable', async () => {
  const box = makeSandbox();
  const gitconfig = path.join(box.root, 'isolated-gitconfig');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Synthetic Owner\n\temail = synthetic@example.invalid\n');
  const l = await launch(box, { GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' });
  const { page } = l;
  try {
    const secondRepo = path.join(box.root, 'api');
    fs.mkdirSync(secondRepo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: secondRepo });
    fs.writeFileSync(path.join(secondRepo, 'README.md'), 'synthetic api\n');
    execFileSync('git', ['-c', 'user.name=Synthetic Owner', '-c', 'user.email=synthetic@example.invalid', 'add', '--', 'README.md'], {
      cwd: secondRepo,
    });
    execFileSync(
      'git',
      ['-c', 'user.name=Synthetic Owner', '-c', 'user.email=synthetic@example.invalid', 'commit', '-q', '-m', 'fixture'],
      { cwd: secondRepo },
    );
    await l.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog;
    }, box.repo);
    await page
      .getByRole('button', { name: /Новый проект/ })
      .first()
      .click();
    await page.getByRole('button', { name: 'Выбрать папку…' }).click();
    await page.getByRole('button', { name: 'Настроить вручную' }).click();
    await page.getByRole('tab', { name: /Обзор/ }).click();
    const registry = page.locator('.project-registry');
    await expect(registry).toContainText('Проекты Harness');
    await expect(registry.getByRole('button', { name: 'Подключить текущую папку' })).toBeVisible();
    await expect(registry.getByRole('button', { name: 'Добавить репозиторий' })).toBeDisabled();
    await registry.getByRole('button', { name: 'Подключить текущую папку' }).click();
    await expect(registry).toContainText('Репозиторий подключён как отдельный проект');
    await expect(registry.locator('.project-registry-member')).toHaveCount(1);

    // The test chooses the sandbox parent; the UI still performs a normal native-folder selection call.
    await l.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog;
    }, box.root);
    await registry.getByPlaceholder('Имя папки').fill('harness-child');
    await registry.getByRole('button', { name: 'Создать', exact: true }).click();
    await expect(registry).toContainText('Дочерний Git-проект создан');
    const child = path.join(box.root, 'harness-child');
    await expect(registry.locator('.project-registry-member')).toContainText(child);
    expect(
      execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: child, encoding: 'utf8' }).trim().split(/\r?\n/).sort(),
    ).toEqual(['.gitignore', '.harness/project.json']);

    await l.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog;
    }, secondRepo);
    await registry.getByRole('button', { name: 'Добавить репозиторий' }).click();
    await expect(registry).toContainText('Участник добавлен');
    await expect(registry.locator('.project-registry-member')).toHaveCount(2);
    await registry.getByLabel(`Исполнитель, ${secondRepo}`).selectOption('write');
    await registry.getByRole('button', { name: 'Сохранить права' }).click();
    await expect(registry).toContainText('Права этапов сохранены');
    const saved = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as {
      projects: { members: { root: string; repoId: string }[]; access: Record<string, Record<string, string>> }[];
    };
    const savedChild = saved.projects.find((p) => p.members.some((m) => m.root === child));
    expect(savedChild?.access.executor?.[savedChild.members.find((m) => m.root === secondRepo)!.repoId]).toBe('write');

    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});
