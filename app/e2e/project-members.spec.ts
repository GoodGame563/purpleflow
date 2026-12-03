import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launch, makeSandbox, quit } from './harness';

test('registry distinguishes create, attach and add-member; rights are explicit and durable', async () => {
  const box = makeSandbox();
  const isolated = Object.fromEntries(
    Object.entries({
      HOME: 'home',
      USERPROFILE: 'user-profile',
      APPDATA: 'appdata',
      LOCALAPPDATA: 'local-appdata',
      TMP: 'tmp',
      TEMP: 'temp',
      CODEX_HOME: 'codex-home',
      XDG_CONFIG_HOME: 'xdg-config',
      XDG_DATA_HOME: 'xdg-data',
      XDG_CACHE_HOME: 'xdg-cache',
      XDG_STATE_HOME: 'xdg-state',
    }).map(([key, folder]) => {
      const location = path.join(box.root, `isolated-${folder}`);
      fs.mkdirSync(location, { recursive: true });
      return [key, location];
    }),
  );
  const gitconfig = path.join(box.root, 'isolated-gitconfig');
  fs.writeFileSync(gitconfig, '[user]\n\tname = Synthetic Owner\n\temail = synthetic@example.invalid\n');
  const l = await launch(box, { ...isolated, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1' });
  const { page } = l;
  try {
    const makeRepo = (root: string, label: string) => {
      fs.mkdirSync(root, { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
      fs.writeFileSync(path.join(root, 'README.md'), `${label}\n`);
      execFileSync('git', ['-c', 'user.name=Synthetic Owner', '-c', 'user.email=synthetic@example.invalid', 'add', '--', 'README.md'], {
        cwd: root,
      });
      execFileSync(
        'git',
        ['-c', 'user.name=Synthetic Owner', '-c', 'user.email=synthetic@example.invalid', 'commit', '-q', '-m', 'fixture'],
        { cwd: root },
      );
    };
    const secondRepo = path.join(box.root, 'very-long-company-integration-service-adapter-directory', 'service');
    const thirdRepo = path.join(box.root, 'very-long-company-integration-worker-runtime-directory', 'service');
    makeRepo(secondRepo, 'synthetic api');
    makeRepo(thirdRepo, 'synthetic worker');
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
    await l.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog;
    }, thirdRepo);
    await registry.getByRole('button', { name: 'Добавить репозиторий' }).click();
    await expect(registry).toContainText('Участник добавлен');
    await expect(registry.locator('.project-registry-member')).toHaveCount(3);

    for (const root of [child, secondRepo, thirdRepo]) {
      const removeButton = registry.getByRole('button', { name: `Удалить участника ${root}` });
      await expect(removeButton).toBeVisible();
      await expect(removeButton).toHaveText('Удалить участника');
      await expect(registry.getByRole('columnheader', { name: root })).toHaveAttribute('title', root);
      await expect(registry.locator('.project-registry-member code').filter({ hasText: root })).toHaveAttribute('title', root);
    }
    const controls = registry.locator('.project-access-row:not(.is-head) select');
    await expect(controls).toHaveCount(18);
    const stages = ['Подготовка', 'Исполнитель', 'Проверки', 'Ревью', 'Визуальная приёмка', 'Аудит'];
    for (const stage of stages) {
      for (const root of [child, secondRepo, thirdRepo])
        await expect(registry.getByRole('combobox', { name: `${stage}, ${root}` })).toHaveCount(1);
    }

    const contrastAtCurrentSize = async () =>
      registry.locator('[role="columnheader"]').evaluateAll((headers) => {
        const parse = (value: string) => {
          const parts = value.match(/[\d.]+/g)?.map(Number) ?? [];
          return parts.length >= 3 ? [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1] : null;
        };
        const composite = (front: number[], back: number[]) => {
          const alpha = front[3];
          return [0, 1, 2, 3].map((i) => (i === 3 ? alpha + back[3] * (1 - alpha) : front[i] * alpha + back[i] * (1 - alpha)));
        };
        const luminance = (color: number[]) => {
          const linear = color.slice(0, 3).map((part) => {
            const value = part / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
        };
        return headers.map((header) => {
          const foreground = parse(getComputedStyle(header).color)!;
          let background = [0, 0, 0, 1];
          const ancestors: Element[] = [];
          for (let node = header.parentElement; node; node = node.parentElement) ancestors.push(node);
          for (const ancestor of ancestors.reverse()) {
            const color = parse(getComputedStyle(ancestor).backgroundColor);
            if (color && color[3] > 0) background = composite(color, background);
          }
          const front = luminance(composite(foreground, background));
          const back = luminance(background);
          return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
        });
      });
    await page.setViewportSize({ width: 900, height: 900 });
    await expect.poll(async () => Math.min(...(await contrastAtCurrentSize()))).toBeGreaterThanOrEqual(4.5);
    const scroller = registry.getByRole('region', { name: 'Права участников проекта по этапам, прокручиваемая таблица' });
    await expect(scroller).toBeVisible();
    await expect(registry.locator('.project-access-scroll-hint')).toContainText('Прокрутите таблицу по горизонтали');
    expect(await registry.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const probeRoleLabels = async (end: boolean) => {
      const expectedLabels = ['Этап', ...stages];
      const headers = [
        registry.getByRole('columnheader', { name: 'Этап', exact: true }),
        ...stages.map((name) => registry.getByRole('rowheader', { name, exact: true })),
      ];
      for (const [index, header] of headers.entries()) {
        await expect(header).toHaveText(expectedLabels[index]);
        const probe = await header.evaluate((el, right) => {
          const port = el.closest<HTMLElement>('.project-access-scroll')!;
          el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          port.scrollLeft = right ? port.scrollWidth - port.clientWidth : 0;
          const left = port.getBoundingClientRect().left + port.clientLeft;
          const limit = left + port.clientWidth;
          const range = document.createRange();
          range.selectNodeContents(el);
          const fragments = Array.from(range.getClientRects(), (rect) => {
            const y = (rect.top + rect.bottom) / 2;
            return {
              x: rect.left,
              end: rect.right,
              visible: rect.width > 0 && [rect.left + 1, rect.right - 1].every((x) => el.contains(document.elementFromPoint(x, y))),
            };
          });
          const node = el.firstChild!;
          const wordLines = Array.from((node.textContent ?? '').matchAll(/\S+/gu), (match) => {
            const part = document.createRange();
            part.setStart(node, match.index!);
            part.setEnd(node, match.index! + match[0].length);
            return { word: match[0], tops: [...new Set(Array.from(part.getClientRects(), (rect) => Math.round(rect.top)))] };
          });
          return {
            left,
            limit,
            offset: port.scrollLeft,
            max: port.scrollWidth - port.clientWidth,
            fragments,
            wordLines,
          };
        }, end);
        expect(probe.offset).toBe(end ? probe.max : 0);
        expect(probe.fragments.length).toBeGreaterThan(0);
        expect(probe.wordLines.map((word) => word.word)).toEqual(expectedLabels[index].split(/\s+/u));
        for (const word of probe.wordLines) expect(word.tops, JSON.stringify({ label: expectedLabels[index], end, word })).toHaveLength(1);
        for (const fragment of probe.fragments)
          expect(
            fragment.x >= probe.left - 0.5 && fragment.end <= probe.limit + 0.5 && fragment.visible,
            JSON.stringify({ label: expectedLabels[index], end, probe }),
          ).toBe(true);
      }
    };
    const probeControls = async (end: boolean, checkActionability: boolean) => {
      const roots = end ? [child, secondRepo, thirdRepo] : [child, secondRepo];
      for (const stage of stages) {
        for (const root of roots) {
          const field = registry.getByRole('combobox', { name: `${stage}, ${root}`, exact: true });
          const access = await field.evaluate((el, right) => {
            const port = el.closest<HTMLElement>('.project-access-scroll')!;
            el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
            port.scrollLeft = right ? port.scrollWidth - port.clientWidth : 0;
            const rect = el.getBoundingClientRect();
            const portRect = port.getBoundingClientRect();
            const y = (rect.top + rect.bottom) / 2;
            return {
              visible: rect.left >= portRect.left + port.clientLeft && rect.right <= portRect.left + port.clientLeft + port.clientWidth,
              hit: [rect.left + 1, (rect.left + rect.right) / 2, rect.right - 1].every((x) => document.elementFromPoint(x, y) === el),
            };
          }, end);
          expect(access.visible && access.hit, JSON.stringify({ stage, root, end, access })).toBe(true);
          if (checkActionability && (!end || root === thirdRepo)) await field.click({ trial: true, timeout: 5000 });
        }
      }
    };
    const originalTheme = await page.locator('html').getAttribute('data-theme');
    try {
      for (const theme of ['graphite', 'black']) {
        await page.evaluate((id) => (document.documentElement.dataset.theme = id), theme);
        for (const [width, height] of [
          [900, 900],
          [1440, 1000],
        ]) {
          await page.setViewportSize({ width, height });
          await expect.poll(async () => Math.min(...(await contrastAtCurrentSize()))).toBeGreaterThanOrEqual(4.5);
          const scrollMetrics = await scroller.evaluate((el) => ({ width: el.clientWidth, total: el.scrollWidth }));
          if (width === 900) {
            expect(scrollMetrics.total).toBeGreaterThan(scrollMetrics.width);
            await expect(registry.locator('.project-access-scroll-hint')).toContainText('Прокрутите таблицу по горизонтали');
          } else {
            expect(scrollMetrics.total).toBe(scrollMetrics.width);
            await expect(registry.locator('.project-access-scroll-hint')).toHaveCount(0);
          }
          expect(await registry.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
          await probeRoleLabels(false);
          await probeRoleLabels(true);
          const checkActionability = theme === 'graphite' && width === 900;
          await probeControls(false, checkActionability);
          await probeControls(true, checkActionability);
        }
      }
    } finally {
      await page.evaluate((id) => {
        if (id === null) delete document.documentElement.dataset.theme;
        else document.documentElement.dataset.theme = id;
      }, originalTheme);
    }
    await page.setViewportSize({ width: 900, height: 900 });
    await expect.poll(async () => Math.min(...(await contrastAtCurrentSize()))).toBeGreaterThanOrEqual(4.5);
    const controlHeights = await controls.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(Math.min(...controlHeights)).toBeGreaterThanOrEqual(32);
    const currentTheme = await page.locator('html').getAttribute('data-theme');
    try {
      for (const theme of ['graphite', 'black']) {
        await page.evaluate((id) => (document.documentElement.dataset.theme = id), theme);
        const nativeFieldStyles = await controls.first().evaluate((el) => {
          const style = getComputedStyle(el);
          const option = el.querySelector('option')!;
          const optionStyle = getComputedStyle(option);
          const alpha = (color: string) => {
            const parts = color.match(/[\d.]+/g) ?? [];
            return parts.length === 4 ? Number(parts[3]) : 1;
          };
          const dropdown = document.createElement('button');
          dropdown.className = 'dd';
          dropdown.style.position = 'fixed';
          dropdown.style.visibility = 'hidden';
          el.parentElement?.append(dropdown);
          const dropdownStyle = getComputedStyle(dropdown);
          const result = {
            appearance: style.appearance,
            colorScheme: style.colorScheme,
            height: el.getBoundingClientRect().height,
            background: style.backgroundColor,
            borderRadius: style.borderRadius,
            color: style.color,
            dropdownBackground: dropdownStyle.backgroundColor,
            dropdownBorderRadius: dropdownStyle.borderRadius,
            dropdownColor: dropdownStyle.color,
            backgroundImage: style.backgroundImage,
            optionBackground: optionStyle.backgroundColor,
            optionBackgroundAlpha: alpha(optionStyle.backgroundColor),
            optionColor: optionStyle.color,
          };
          dropdown.remove();
          return result;
        });
        expect(nativeFieldStyles.appearance).toBe('none');
        expect(nativeFieldStyles.colorScheme).toBe('dark');
        expect(nativeFieldStyles.height).toBeGreaterThanOrEqual(32);
        expect(nativeFieldStyles.background).toBe(nativeFieldStyles.dropdownBackground);
        expect(nativeFieldStyles.borderRadius).toBe(nativeFieldStyles.dropdownBorderRadius);
        expect(nativeFieldStyles.color).toBe(nativeFieldStyles.dropdownColor);
        expect(nativeFieldStyles.backgroundImage).toContain('data:image/svg+xml');
        expect(nativeFieldStyles.optionBackgroundAlpha).toBe(1);
        expect(nativeFieldStyles.optionBackground).not.toBe('rgba(0, 0, 0, 0)');
        expect(nativeFieldStyles.optionColor).not.toBe('rgba(0, 0, 0, 0)');
      }
    } finally {
      await page.evaluate((id) => {
        if (id === null) delete document.documentElement.dataset.theme;
        else document.documentElement.dataset.theme = id;
      }, currentTheme);
    }
    const removeLast = registry.getByRole('button', { name: `Удалить участника ${thirdRepo}` });
    await removeLast.focus();
    await page.keyboard.press('Tab');
    await expect(scroller).toBeFocused();
    await page.keyboard.press('ArrowRight');
    expect(await scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await page.keyboard.press('Tab');
    await expect(controls.first()).toBeFocused();
    const focusedFieldStyles = await controls.first().evaluate((el) => {
      const style = getComputedStyle(el);
      return { outlineStyle: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth) };
    });
    expect(focusedFieldStyles.outlineStyle).toBe('solid');
    expect(focusedFieldStyles.outlineWidth).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < 18; index++) await page.keyboard.press('Tab');
    await expect(controls.last()).toBeFocused();
    const horizontallyVisible = (locator: ReturnType<typeof registry.getByRole>) =>
      locator.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= window.innerWidth;
      });
    await expect(registry.getByText('Права по этапам', { exact: true })).toBeVisible();
    await expect(registry.getByRole('button', { name: 'Сохранить права' })).toBeVisible();
    expect(await horizontallyVisible(registry.getByText('Права по этапам', { exact: true }))).toBe(true);
    expect(await horizontallyVisible(registry.getByRole('button', { name: 'Сохранить права' }))).toBe(true);
    const lastControlBounds = await controls.last().boundingBox(),
      scrollerBounds = await scroller.boundingBox();
    expect(lastControlBounds).not.toBeNull();
    expect(scrollerBounds).not.toBeNull();
    expect(lastControlBounds!.x).toBeGreaterThanOrEqual(scrollerBounds!.x);
    expect(lastControlBounds!.x + lastControlBounds!.width).toBeLessThanOrEqual(scrollerBounds!.x + scrollerBounds!.width);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await expect.poll(async () => Math.min(...(await contrastAtCurrentSize()))).toBeGreaterThanOrEqual(4.5);
    await expect(registry.locator('.project-access-scroll-hint')).toHaveCount(0);
    expect(await registry.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    const permissionValues = ['none', 'read', 'write'] as const;
    const stageIds = ['planner', 'executor', 'checks', 'reviewer', 'visual', 'auditor'];
    const expectedPermissions: Record<string, (typeof permissionValues)[number]> = {};
    for (const [stageIndex, stage] of stages.entries()) {
      for (const [repoIndex, root] of [child, secondRepo, thirdRepo].entries()) {
        const key = `${stage}, ${root}`;
        const value = permissionValues[(stageIndex + repoIndex) % permissionValues.length];
        expectedPermissions[key] = value;
        await registry.getByRole('combobox', { name: key, exact: true }).selectOption(value);
      }
    }

    if (process.platform === 'win32') {
      const picker = registry.getByRole('combobox', { name: `${stages[0]}, ${secondRepo}`, exact: true });
      const persistedPath = path.join(box.profile, 'data', 'project-members.json');
      const persistedBeforePicker = fs.readFileSync(persistedPath, 'utf8');
      await l.app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        window.show();
        window.focus();
      });
      const pickerOpen = () => picker.evaluate((el) => el.matches(':open'));

      // Closed keyboard navigation is a commit, and a later closed Escape must not
      // roll it back using a stale opening snapshot.
      await picker.selectOption('none');
      await picker.focus();
      await page.keyboard.press('ArrowDown');
      await expect(picker).toHaveValue('read');
      await page.keyboard.press('Escape');
      await expect(picker).toHaveValue('read');

      // A real pointer-opened native picker must keep its own opening value too.
      await picker.click();
      await expect.poll(pickerOpen).toBe(true);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Escape');
      await expect.poll(pickerOpen).toBe(false);
      await expect(picker).toHaveValue('read');
      await expect(picker).toBeFocused();

      // Enter commits write. A subsequent closed Escape is unrelated and must not
      // restore the value captured by the prior opening gesture.
      await page.keyboard.press('Alt+ArrowDown');
      await expect.poll(pickerOpen).toBe(true);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await expect.poll(pickerOpen).toBe(false);
      await expect(picker).toHaveValue('write');
      await page.keyboard.press('Escape');
      await expect(picker).toHaveValue('write');

      // Moving up inside an open picker and cancelling a write start restores write.
      await page.keyboard.press('Alt+ArrowDown');
      await expect.poll(pickerOpen).toBe(true);
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Escape');
      await expect.poll(pickerOpen).toBe(false);
      await expect(picker).toHaveValue('write');

      // Start the primary regression from none, then commit read before cancelling
      // an attempted write. This returns the draft to its fixture value.
      await picker.selectOption('none');
      await page.keyboard.press('Alt+ArrowDown');
      await expect.poll(pickerOpen).toBe(true);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await expect.poll(pickerOpen).toBe(false);
      await expect(picker).toHaveValue('read');
      await page.keyboard.press('Alt+ArrowDown');
      await expect.poll(pickerOpen).toBe(true);
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Escape');
      await expect.poll(pickerOpen).toBe(false);
      expect(fs.readFileSync(persistedPath, 'utf8')).toBe(persistedBeforePicker);
      await expect(picker).toHaveValue('read');
      await expect(picker).toBeFocused();
    }

    await registry.getByRole('button', { name: 'Сохранить права' }).click();
    await expect(registry).toContainText('Права этапов сохранены');
    const saved = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as {
      projects: { members: { root: string; repoId: string }[]; access: Record<string, Record<string, string>> }[];
    };
    const savedChild = saved.projects.find((p) => p.members.some((m) => m.root === child));
    expect(savedChild).toBeDefined();
    expect(savedChild?.members).toHaveLength(3);
    for (const [key, value] of Object.entries(expectedPermissions)) {
      const [stage, root] = key.split(', ');
      const member = savedChild!.members.find((entry) => entry.root === root)!;
      expect(savedChild!.access[stageIds[stages.indexOf(stage)]]?.[member.repoId] ?? 'none', key).toBe(value);
    }

    const projectSelector = registry.getByLabel('Зарегистрированный проект');
    const currentProjectId = await projectSelector.inputValue();
    const otherProjectId = await projectSelector
      .locator('option')
      .evaluateAll(
        (options, current) => (options as HTMLOptionElement[]).find((option) => option.value && option.value !== current)?.value,
        currentProjectId,
      );
    expect(otherProjectId).toBeDefined();
    await projectSelector.selectOption(otherProjectId!);
    await projectSelector.selectOption(currentProjectId);
    await expect(registry.locator('.project-registry-member')).toHaveCount(3);
    for (const [key, value] of Object.entries(expectedPermissions))
      await expect(registry.getByRole('combobox', { name: key, exact: true })).toHaveValue(value);

    await registry.getByRole('button', { name: `Удалить участника ${thirdRepo}` }).click();
    await expect(registry).toContainText('Состав проекта обновлён');
    await expect(registry.locator('.project-registry-member')).toHaveCount(2);
    await page.getByRole('button', { name: 'Проекты', exact: true }).click();
    const firstMenu = page.getByRole('menu', { name: 'Последние проекты' });
    await firstMenu.getByRole('menuitem', { name: 'Все проекты' }).click();
    const firstGrid = page.locator('.project-grid');
    await expect(firstGrid).toBeVisible();
    await firstGrid.evaluate(async (el) =>
      Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined))),
    );
    const visibleTwoMemberTags = page.getByText('Harness · участников: 2', { exact: true });
    await expect(visibleTwoMemberTags).toHaveCount(2);
    await expect(visibleTwoMemberTags.first()).toBeVisible();
    await expect(page.getByText('Harness · участников: 3', { exact: true })).toHaveCount(0);
    const childCard = page.locator('.project-card:not(.is-add)').filter({ hasText: 'harness-child' });
    await expect(childCard).toBeVisible();
    await childCard.click();
    await expect(page.getByRole('tab', { name: /Обзор/ })).toBeVisible();
    const reopenedRegistry = page.locator('.project-registry');
    const updated = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'project-members.json'), 'utf8')) as {
      projects: {
        projectId: string;
        version: number;
        accessVersion: number;
        members: { root: string }[];
        access: Record<string, Record<string, string>>;
      }[];
    };
    const liveProject = updated.projects.find((p) => p.members.some((m) => m.root === child))!;
    await reopenedRegistry.getByLabel('Зарегистрированный проект').selectOption(liveProject.projectId);
    await expect(reopenedRegistry.locator('.project-registry-member')).toHaveCount(2);
    await page.evaluate(
      async ({ projectId, version, accessVersion, access }) =>
        (
          window as unknown as {
            purpleflow: {
              core: {
                saveProjectAccess: (
                  id: string,
                  memberVersion: number,
                  currentAccessVersion: number,
                  stages: Record<string, Record<string, string>>,
                ) => Promise<unknown>;
              };
            };
          }
        ).purpleflow.core.saveProjectAccess(projectId, version, accessVersion, access),
      {
        projectId: liveProject.projectId,
        version: liveProject.version,
        accessVersion: liveProject.accessVersion,
        access: liveProject.access,
      },
    );
    await reopenedRegistry.getByRole('button', { name: 'Сохранить права' }).click();
    await expect(reopenedRegistry.getByRole('alert')).toContainText('Права проекта уже изменились; обновите список');

    await page.getByRole('button', { name: 'Проекты', exact: true }).click();
    const menu = page.getByRole('menu', { name: 'Последние проекты' });
    await menu.getByRole('menuitem', { name: 'Все проекты' }).click();
    const grid = page.locator('.project-grid');
    await expect(grid).toBeVisible();
    await grid.evaluate(async (el) =>
      Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined))),
    );
    const oneMemberTags = page.getByText('Harness · участников: 1', { exact: true });
    await expect(oneMemberTags).toHaveCount(1);
    await expect(oneMemberTags.first()).toBeVisible();
    const twoMemberTags = page.getByText('Harness · участников: 2', { exact: true });
    await expect(twoMemberTags).toHaveCount(2);
    await expect(twoMemberTags.first()).toBeVisible();
    await expect(page.getByText('Harness · участников: 3', { exact: true })).toHaveCount(0);
    const visibleCards = page.locator('.project-card:not(.is-add)');
    await expect(visibleCards.filter({ hasText: 'Harness · участников: 1' }).first()).toBeVisible();

    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});
