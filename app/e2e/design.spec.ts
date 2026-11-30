import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { launch, makeSandbox, openRepoProject, quit } from './harness';

/** Открыть панель слева вкладкой над ней (повторное нажатие закрыло бы её). */
async function panel(page: Page, name: 'Слои' | 'Чат' | 'Система') {
  const b = page.getByRole('tablist', { name: 'Панели макета' }).getByRole('tab', { name, exact: true });
  if ((await b.getAttribute('aria-selected')) !== 'true') await b.click();
  await expect(b).toHaveAttribute('aria-selected', 'true');
}
/** Поле ввода чата — одной строкой внизу холста. */
const composer = (page: Page) => page.locator('.design-compose .chat-compose textarea');

// Сессия «Дизайн»: макет .pen из проекта, холст и слои, чат с агентом справа, вкладка «Макеты» и фильтр истории.
const PEN = {
  version: '2.25',
  variables: {},
  children: [
    {
      id: 'home1',
      type: 'frame',
      name: 'Главная',
      x: 0,
      y: 0,
      width: 800,
      height: 500,
      fill: '#FFFFFF',
      layout: 'none',
      children: [
        { id: 'ttl01', type: 'text', name: 'Заголовок', x: 40, y: 40, content: 'Привет', fontSize: 32, fill: '#111111' },
        { id: 'btn01', type: 'rectangle', name: 'Кнопка', x: 40, y: 120, width: 200, height: 48, fill: '#8A74EE' },
      ],
    },
  ],
};

test('дизайн: «Создать → Дизайн», макет из проекта, холст, слои и инспектор, чат, «Макеты» и фильтр истории', async () => {
  const box = makeSandbox();
  fs.mkdirSync(path.join(box.repo, 'design'));
  const file = path.join(box.repo, 'design', 'landing.pen');
  fs.writeFileSync(file, JSON.stringify(PEN, null, 2));
  const l = await launch(box);
  const { page } = l;
  try {
    // Проект подключён — его макеты видны при выборе файла.
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await expect(page.getByRole('heading', { name: 'Новый дизайн' })).toBeVisible();
    const inProject = page.getByRole('list', { name: 'Макеты в проекте' });
    await inProject.getByRole('button', { name: /landing\.pen/ }).click();

    // Экран сессии: файл в шапке, фрейм в списке, слои и инспектор по клику.
    await expect(page.getByLabel('Название сессии')).toHaveValue('landing');
    await expect(page.locator('.design-file-chip')).toContainText('landing.pen');
    // Название правится прямо в шапке.
    await page.getByLabel('Название сессии').fill('Лендинг v2');
    await page.getByLabel('Название сессии').press('Enter');
    await expect(page.getByRole('navigation', { name: 'История' })).toContainText('Лендинг v2');
    await page.getByLabel('Название сессии').fill('landing');
    await page.getByLabel('Название сессии').press('Enter');
    await expect(page.getByRole('img', { name: 'Холст макета' }).or(page.locator('canvas.design-canvas'))).toBeVisible();
    // Дерево тянется за правый край.
    const aside = page.locator('aside.design-layers');
    const w0 = (await aside.boundingBox())!.width;
    const grip = (await page.getByRole('separator', { name: 'Ширина дерева' }).boundingBox())!;
    await page.mouse.move(grip.x + 3, grip.y + 100);
    await page.mouse.down();
    await page.mouse.move(grip.x + 83, grip.y + 100, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await aside.boundingBox())!.width).toBeGreaterThan(w0 + 60);
    // Панель закрывается и возвращается вкладкой над ней.
    await page.getByRole('button', { name: 'Закрыть панель' }).click();
    await expect(page.getByRole('list', { name: 'Слои' })).toBeHidden();
    await panel(page, 'Слои');
    await expect.poll(async () => (await aside.boundingBox())!.width).toBeGreaterThan(w0 + 60);
    // Дерево: фрейм раскрывается стрелкой без выделения и сворачивается обратно.
    const tree = page.getByRole('list', { name: 'Слои' });
    await tree.getByRole('button', { name: 'Раскрыть' }).first().click();
    await expect(tree).toContainText('Заголовок');
    await tree.getByRole('button', { name: 'Свернуть' }).first().click();
    await expect(tree).not.toContainText('Заголовок');
    await page
      .locator('.design-frames')
      .getByRole('button', { name: /Главная/ })
      .click();
    const layers = page.getByRole('list', { name: 'Слои' });
    await expect(layers).toContainText('Заголовок');
    await layers.getByRole('button', { name: /Кнопка/ }).click();
    const inspector = page.getByRole('complementary', { name: 'Свойства' });
    await expect(inspector.getByLabel('Имя')).toHaveValue('Кнопка');
    await expect(inspector.getByLabel('Ширина', { exact: true })).toHaveValue('200');
    await expect(inspector.getByLabel('Высота', { exact: true })).toHaveValue('48');
    // Панель свойств сворачивается и возвращается кнопкой на холсте.
    await inspector.getByRole('button', { name: 'Свернуть панель свойств' }).click();
    await page.getByRole('button', { name: 'Показать панель свойств' }).click();
    await expect(inspector.getByLabel('Ширина', { exact: true })).toHaveValue('200');

    // Экспорт PNG выбранного — в файл, который выбрал человек.
    const png = path.join(box.root, 'btn.png');
    await l.app.evaluate(({ dialog }, f) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f })) as typeof dialog.showSaveDialog;
    }, png);
    // Экспорт по умолчанию — PNG в 2×.
    await page.getByRole('button', { name: 'Экспортировать' }).click();
    await expect.poll(() => (fs.existsSync(png) ? fs.statSync(png).size : 0)).toBeGreaterThan(100);
    expect(fs.readFileSync(png).subarray(1, 4).toString()).toBe('PNG');

    // Поле чата — внизу холста. ⌘C на выделенном блоке, ⌘V в поле — ссылка на блок чипом;
    // агенту уходит адрес узла. Backspace стирает чип целиком.
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${mod}+c`);
    const input = composer(page);
    await input.click();
    await page.keyboard.press(`${mod}+v`);
    await expect(input).toHaveValue('⌖Прямоугольник «Кнопка» ');
    await input.press('ArrowLeft');
    await input.press('Backspace');
    await expect(input).toHaveValue('');
    await input.press('End');
    await page.keyboard.press(`${mod}+v`);
    await expect(input).toHaveValue('⌖Прямоугольник «Кнопка» ');
    await expect(page.locator('.design-compose .compose-chip.is-pick')).toHaveText('⌖Прямоугольник «Кнопка»');
    await input.pressSequentially('Что на макете?');
    await input.press('Enter');
    await expect.poll(() => box.calls().some((c) => c.prompt.includes('адрес узла `btn01`'))).toBe(true);
    // Чат не на виду — ответ всплывает над полем; «Открыть чат» открывает ленту слева.
    await expect(page.getByRole('status', { name: 'Ответ агента' })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Открыть чат' }).click();
    await expect(page.locator('.design-side-chat .chat-msg.is-assistant')).toBeVisible();
    await expect(page.locator('.design-side-chat .chat-compose')).toBeHidden();
    await expect(page.getByRole('status', { name: 'Ответ агента' })).toBeHidden();
    // Ход чата (не генерация названия): системный промпт говорит о макете.
    await expect
      .poll(() => box.calls().some((c) => c.args.join(' ').includes('Сессия дизайна') && c.args.join(' ').includes(file)))
      .toBe(true);

    // История: строка «Дизайн», фильтр «Дизайн» — только сессии дизайна.
    const history = page.getByRole('navigation', { name: 'История' });
    await expect(history.locator('.side-chat-row.is-design')).toContainText('landing');
    await page
      .locator('.side-filter')
      .getByRole('tab', { name: /Дизайн/ })
      .click();
    await expect(history.locator('.side-run')).toHaveCount(1);

    // Вкладка «Макеты» проекта: файл, «Продолжить» — в ту же сессию.
    await page.getByRole('button', { name: 'Проекты' }).click();
    await page.getByRole('menuitem', { name: 'Все проекты' }).click();
    await page.locator('.project-card', { hasText: 'demo' }).first().click();
    await page.getByRole('tab', { name: /Макеты/ }).click();
    const designs = page.getByRole('region', { name: 'Макеты проекта' });
    await expect(designs).toContainText('landing.pen');
    // Превью макета — картинкой (первый фрейм), а не значком.
    await expect(designs.locator('.design-thumb img')).toHaveCount(1, { timeout: 20_000 });
    expect(await designs.locator('.design-thumb img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(100);
    await designs.getByRole('button', { name: 'Продолжить' }).click();
    await expect(page.getByLabel('Название сессии')).toHaveValue('landing');

    // Файл пропал — сессия честно говорит об этом.
    fs.rmSync(file);
    await page.getByRole('button', { name: 'Перечитать файл' }).click();
    await expect(page.getByText('Файл макета не найден')).toBeVisible();
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('дизайн: «Новый макет…» создаёт файл в выбранной папке и сразу открывает его', async () => {
  const box = makeSandbox();
  const l = await launch(box);
  const { page } = l;
  try {
    const target = path.join(box.root, 'макеты', 'Лендинг.pen');
    await l.app.evaluate(({ dialog }, f) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f })) as typeof dialog.showSaveDialog;
    }, target);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await page.getByRole('button', { name: 'Новый макет…' }).click();
    await expect(page.getByLabel('Название сессии')).toHaveValue('Лендинг');
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).children[0].type).toBe('frame');
    await expect(page.locator('.design-frames')).toContainText('Desktop');
    // Без проекта — в шапке «Без проекта».
    await page.getByRole('button', { name: 'Ещё' }).click();
    await expect(page.getByRole('menu', { name: 'Сессия' })).toContainText('Без проекта');
    await page.keyboard.press('Escape');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('дизайн: агент правит макет через MCP — файл, холст, отмена хода, правка снаружи и SVG', async () => {
  const box = makeSandbox();
  fs.mkdirSync(path.join(box.repo, 'design'));
  const file = path.join(box.repo, 'design', 'landing.pen');
  fs.writeFileSync(file, JSON.stringify(PEN, null, 2));
  const l = await launch(box);
  const { page } = l;
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await page
      .getByRole('list', { name: 'Макеты в проекте' })
      .getByRole('button', { name: /landing\.pen/ })
      .click();
    await expect(page.getByLabel('Название сессии')).toHaveValue('landing');

    // Ход агента: инструменты MCP дизайна — правка, вставка, скриншот; ошибочная правка не ломает документ.
    await panel(page, 'Чат');
    const input = composer(page);
    await input.fill('Поправь заголовок ДИЗАЙН_ПРАВКА');
    await input.press('Enter');
    // Пока агент работает — его курсор и перелив у блока, за который он взялся, — слоем над рисунком холста.
    await expect(page.locator('canvas.design-agent-layer[data-agent="Claude"]')).toBeAttached({ timeout: 30_000 });
    const answer = page.locator('.design-side-chat .chat-msg.is-assistant').last();
    await expect(answer).toContainText('Фреймов: 1', { timeout: 30_000 });
    await expect(answer).toContainText('Скриншот: image');
    // Дерево — строкой на узел, а не JSON: так дешевле в токенах.
    await expect(answer).toContainText('Дерево: text ttl01 «Заголовок» @40,40 "Привет"');
    await expect(answer).toContainText('Ошибка: Нет узла');
    // На диске — правка агента в формате исходного файла (отступ 2).
    await expect.poll(() => fs.readFileSync(file, 'utf8')).toContain('"content": "Агент был здесь"');
    expect(fs.readFileSync(file, 'utf8')).toContain('Плашка агента');
    // В окне — тоже: слои фрейма с новой плашкой.
    await panel(page, 'Слои');
    await page
      .locator('.design-frames')
      .getByRole('button', { name: /Главная/ })
      .click();
    await expect(page.getByRole('list', { name: 'Слои' })).toContainText('Плашка агента');

    // «Отменить правки макета» под ответом — весь ход агента назад.
    await panel(page, 'Чат');
    await page.getByRole('button', { name: 'Отменить правки макета' }).click();
    await expect.poll(() => fs.readFileSync(file, 'utf8')).not.toContain('Агент был здесь');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('Плашка агента');
    await panel(page, 'Слои');
    await expect(page.getByRole('list', { name: 'Слои' })).not.toContainText('Плашка агента');

    // Файл поменяли снаружи (git pull, редактор) — окно подхватывает.
    const changed = structuredClone(PEN);
    changed.children[0].children.push({
      id: 'ext01',
      type: 'rectangle',
      name: 'Снаружи',
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      fill: '#000000',
    } as never);
    fs.writeFileSync(file, JSON.stringify(changed, null, 2));
    await expect(page.getByRole('list', { name: 'Слои' })).toContainText('Снаружи');

    // SVG выбранного фрейма — векторный файл.
    const svg = path.join(box.root, 'frame.svg');
    await l.app.evaluate(({ dialog }, f) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f })) as typeof dialog.showSaveDialog;
    }, svg);
    await page.getByRole('radio', { name: 'SVG' }).click();
    await page.getByRole('button', { name: 'Экспортировать' }).click();
    await expect.poll(() => (fs.existsSync(svg) ? fs.readFileSync(svg, 'utf8') : '')).toContain('<svg');
    const text = fs.readFileSync(svg, 'utf8');
    expect(text).toContain('Привет');
    expect(text).toMatch(/<path d="M/);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('дизайн: «Система» — токены, тёмная тема, привязка полей к токенам, переименование, стиль текста', async () => {
  const box = makeSandbox();
  const file = path.join(box.repo, 'ds.pen');
  const pen = {
    version: '2.25',
    variables: { brand: { type: 'color', value: '#8A74EE' } },
    children: [
      {
        id: 'card1',
        type: 'frame',
        name: 'Карточка',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        fill: '$brand',
        layout: 'vertical',
        gap: 12,
        children: [{ id: 'ttl01', type: 'text', name: 'Заголовок', content: 'Привет', fontSize: 32, fontWeight: '700' }],
      },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(pen, null, 2));
  const l = await launch(box);
  const { page } = l;
  type Disk = { variables: Record<string, { type: string; value: unknown }>; themes?: unknown; children: Record<string, unknown>[] };
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Disk;
  const card = () => disk().children[0];
  const title = () => (card().children as Record<string, unknown>[])[0];
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await page
      .getByRole('list', { name: 'Макеты в проекте' })
      .getByRole('button', { name: /ds\.pen/ })
      .click();
    await expect(page.getByLabel('Название сессии')).toHaveValue('ds');

    // Токен в «Системе»: используется 1 раз; новое значение — в файле.
    await panel(page, 'Система');
    const colors = page.getByRole('list', { name: 'Цвета' });
    await expect(colors.locator('.ds-row')).toHaveCount(1);
    await expect(colors.locator('.ds-uses')).toHaveText('1');
    await colors.getByLabel('$brand', { exact: true }).fill('#112233');
    await colors.getByLabel('$brand', { exact: true }).press('Enter');
    await expect.poll(() => disk().variables.brand.value).toBe('#112233');

    // Тёмная тема: у цвета — второе значение; разошлись — в файле варианты по темам.
    await page.getByRole('button', { name: 'Добавить тёмную тему' }).click();
    await expect.poll(() => disk().themes).toEqual({ mode: ['light', 'dark'] });
    await colors.getByLabel('$brand (Тёмная)', { exact: true }).fill('#000000');
    await colors.getByLabel('$brand (Тёмная)', { exact: true }).press('Enter');
    await expect
      .poll(() => disk().variables.brand.value)
      .toEqual([
        { value: '#112233', theme: { mode: 'light' } },
        { value: '#000000', theme: { mode: 'dark' } },
      ]);

    // Свойства фрейма: заливка — чип токена; тема фрейма — тёмная.
    await panel(page, 'Слои');
    await page
      .locator('.design-frames')
      .getByRole('button', { name: /Карточка/ })
      .click();
    const inspector = page.getByRole('complementary', { name: 'Свойства' });
    await expect(inspector.locator('.insp-token-chip')).toHaveText('brand');
    await inspector.getByRole('button', { name: 'Тема' }).click();
    await page.getByRole('option', { name: 'Тема: тёмная' }).click();
    await expect.poll(() => card().theme).toEqual({ mode: 'dark' });

    // Отступ — в новый токен из его значения; переименовать токен — ссылки следом.
    await inspector.getByRole('button', { name: 'Токен: gap' }).click();
    await page.getByRole('button', { name: 'Токен из этого значения' }).click();
    await page.getByLabel('Имя нового токена').fill('space-m');
    await page.getByLabel('Имя нового токена').press('Enter');
    await expect.poll(() => card().gap).toBe('$space-m');
    expect(disk().variables['space-m']).toEqual({ type: 'number', value: 12 });
    await panel(page, 'Система');
    await page.getByRole('list', { name: 'Числа' }).getByRole('button', { name: '$space-m', exact: true }).click();
    await page.getByLabel('Имя токена').fill('gap-m');
    await page.getByLabel('Имя токена').press('Enter');
    await expect.poll(() => card().gap).toBe('$gap-m');
    expect(disk().variables['space-m']).toBeUndefined();

    // Отвязать заливку — в файле снова цвет (тёмной темы фрейма).
    await panel(page, 'Слои');
    await inspector.locator('.insp-token').first().hover();
    await inspector.getByRole('button', { name: 'Отвязать от $brand' }).click();
    await expect.poll(() => card().fill).toBe('#000000');

    // Стиль текста из выделенного текста: токены «text-h1-…» и привязка.
    await page
      .locator('.design-tree')
      .getByRole('button', { name: /Заголовок/ })
      .click();
    await panel(page, 'Система');
    await page.getByRole('button', { name: 'Стиль из выделенного текста' }).click();
    await page.getByLabel('Имя стиля').fill('h1');
    await page.getByLabel('Имя стиля').press('Enter');
    await expect.poll(() => title().fontSize).toBe('$text-h1-size');
    expect(disk().variables['text-h1-weight']).toEqual({ type: 'string', value: '700' });
    await expect(page.getByRole('list', { name: 'Стили текста' })).toContainText('h1');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('дизайн: общая система — создать из токенов макета, правка и ⌘Z в её файле, подключить в другом макете', async () => {
  const box = makeSandbox();
  const dir = path.join(box.repo, 'design');
  fs.mkdirSync(dir);
  const one = path.join(dir, 'one.pen');
  const two = path.join(dir, 'two.pen');
  const libFile = path.join(dir, 'design-system.lib.pen');
  fs.writeFileSync(
    one,
    JSON.stringify({
      version: '2.25',
      variables: { brand: { type: 'color', value: '#8A74EE' } },
      children: [{ id: 'f1', type: 'frame', name: 'Первый', x: 0, y: 0, width: 300, height: 200, fill: '$brand' }],
    }),
  );
  fs.writeFileSync(
    two,
    JSON.stringify({
      version: '2.25',
      children: [{ id: 'f2', type: 'frame', name: 'Второй', x: 0, y: 0, width: 300, height: 200, fill: '#FFFFFF' }],
    }),
  );
  type Doc = { variables?: Record<string, { value: unknown }>; imports?: Record<string, string>; children: { fill?: unknown }[] };
  const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8')) as Doc;
  const l = await launch(box);
  const { page } = l;
  const open = async (name: RegExp) => {
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await page.getByRole('list', { name: 'Макеты в проекте' }).getByRole('button', { name }).click();
  };
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await open(/one\.pen/);
    await expect(page.getByLabel('Название сессии')).toHaveValue('one');

    // Общая система из токенов макета: файл рядом, макет ссылается на «$ds:…», своих токенов не осталось.
    await panel(page, 'Система');
    await page.getByRole('button', { name: 'Создать из токенов этого макета' }).click();
    await expect.poll(() => fs.existsSync(libFile)).toBe(true);
    await expect.poll(() => read(one).imports).toEqual({ ds: 'design-system.lib.pen' });
    expect(read(libFile).variables!.brand).toEqual({ type: 'color', value: '#8A74EE' });
    expect(read(one).children[0].fill).toBe('$ds:brand');
    expect(read(one).variables ?? {}).toEqual({});
    await expect(page.locator('.ds-lib')).toContainText('design-system.lib.pen');

    // Правка токена системы — в её файле; ⌘Z отменяет её там же.
    const colors = page.getByRole('list', { name: 'Цвета' });
    await colors.getByLabel('$brand', { exact: true }).fill('#112233');
    await colors.getByLabel('$brand', { exact: true }).press('Enter');
    await expect.poll(() => read(libFile).variables!.brand.value).toBe('#112233');
    await page.locator('.ds-group-head h4').first().click();
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${mod}+z`);
    await expect.poll(() => read(libFile).variables!.brand.value).toBe('#8A74EE');

    // Второй макет: система в папке есть — подключить; её токены — в выборе токена у свойства.
    await open(/two\.pen/);
    await expect(page.getByLabel('Название сессии')).toHaveValue('two');
    await panel(page, 'Система');
    await page.getByRole('button', { name: 'Подключить design-system.lib.pen' }).click();
    await expect.poll(() => read(two).imports).toEqual({ ds: 'design-system.lib.pen' });
    await panel(page, 'Слои');
    await page
      .locator('.design-frames')
      .getByRole('button', { name: /Второй/ })
      .click();
    const inspector = page.getByRole('complementary', { name: 'Свойства' });
    await inspector.getByRole('button', { name: 'Токен: fill' }).click();
    await page.getByRole('option', { name: /ds:brand/ }).click();
    await expect.poll(() => read(two).children[0].fill).toBe('$ds:brand');
    await expect(inspector.locator('.insp-token-chip')).toHaveText('ds:brand');

    // Агент видит общую систему в обзоре; токен «ds:…» он заводит в её файле, а не в макете.
    const input = composer(page);
    await input.fill('ДИЗАЙН_СИСТЕМА');
    await input.press('Enter');
    await expect
      .poll(() => (read(libFile).variables as Record<string, unknown>).accent, { timeout: 30_000 })
      .toEqual({
        type: 'color',
        value: '#FF8800',
      });
    expect(read(two).variables ?? {}).toEqual({});
    await panel(page, 'Чат');
    const answer = page.locator('.design-side-chat .chat-msg.is-assistant').last();
    await expect(answer).toContainText('Общая система «ds» — design-system.lib.pen');
    await expect(answer).toContainText('$ds:brand = #8A74EE');
    await expect(answer).toContainText('Готово, общая система design-system.lib.pen');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('дизайн: проверка согласованности — привязать к токенам, почти совпавшие, значение в токен, свободный фрейм, агент', async () => {
  const box = makeSandbox();
  const file = path.join(box.repo, 'lint.pen');
  const pen = () => ({
    version: '2.25',
    variables: { brand: { type: 'color', value: '#8A74EE' }, 'space-m': { type: 'number', value: 16 } },
    children: [
      {
        id: 'page',
        type: 'frame',
        name: 'Страница',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        layout: 'vertical',
        gap: 16,
        fill: '#8A74EE',
        children: [
          { id: 'card', type: 'rectangle', name: 'Карточка', width: 100, height: 40, fill: '#8A75EE' },
          { id: 'tag', type: 'rectangle', name: 'Метка', width: 40, height: 20, fill: '#123456' },
          { id: 'tag2', type: 'rectangle', name: 'Метка 2', width: 40, height: 20, fill: '#123456' },
        ],
      },
      { id: 'cover', type: 'frame', name: 'Обложка', x: 500, y: 0, width: 200, height: 200, fill: '#8A74EE' },
    ],
  });
  fs.writeFileSync(file, JSON.stringify(pen()));
  type N = Record<string, unknown> & { children?: N[] };
  type Doc = { variables: Record<string, unknown>; children: N[] };
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Doc;
  const node = (id: string) => {
    const walk = (l: N[]): N | undefined => {
      for (const n of l) {
        if (n.id === id) return n;
        const r = n.children && walk(n.children);
        if (r) return r;
      }
    };
    return walk(read().children);
  };
  const l = await launch(box);
  const { page } = l;
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await page
      .getByRole('list', { name: 'Макеты в проекте' })
      .getByRole('button', { name: /lint\.pen/ })
      .click();
    await expect(page.getByLabel('Название сессии')).toHaveValue('lint');

    // Обложка — свободный фрейм: проверка его не трогает.
    await page
      .locator('.design-frames')
      .getByRole('button', { name: /Обложка/ })
      .click();
    await panel(page, 'Система');
    await page.getByRole('button', { name: 'Проверить согласованность' }).click();
    await page.getByLabel('Фрейм свободный — не проверять').click();
    await expect.poll(() => node('cover')?.metadata).toEqual({ type: 'purpleflow', lint: 'free' });

    // Совпавшие с токеном — привязать все: заливка и отступ страницы; обложка — нет.
    const check = page.getByRole('region', { name: 'Проверка' });
    await expect(check.getByRole('list', { name: 'Совпадают с токеном' })).toContainText('brand');
    await check.getByRole('button', { name: 'Привязать все' }).click();
    await expect.poll(() => node('page')?.fill).toBe('$brand');
    expect(node('page')?.gap).toBe('$space-m');
    expect(node('cover')?.fill).toBe('#8A74EE');

    // Почти совпавший цвет — к ближайшему токену.
    await check.getByRole('button', { name: 'Привязать к ближайшим' }).click();
    await expect.poll(() => node('card')?.fill).toBe('$brand');

    // Частое значение без токена — в новый токен, оба места привязаны.
    const raws = check.getByRole('list', { name: 'Без токена' });
    await expect(raws).toContainText('заливка · 2');
    await raws.getByRole('button', { name: 'В токен' }).click();
    await check.getByLabel('Имя нового токена').fill('accent');
    await check.getByLabel('Имя нового токена').press('Enter');
    await expect.poll(() => node('tag')?.fill).toBe('$accent');
    expect(node('tag2')?.fill).toBe('$accent');
    expect(read().variables.accent).toEqual({ type: 'color', value: '#123456' });
    await expect(check).toContainText('Всё по системе');

    // Агент: design_lint видит и привязывает сам.
    // Файл переписан снаружи — ждём, пока редактор его перечитает: проверка снова находит совпадения.
    fs.writeFileSync(file, JSON.stringify(pen()));
    await expect(check.getByRole('list', { name: 'Совпадают с токеном' })).toBeVisible({ timeout: 15_000 });
    const input = composer(page);
    await input.fill('ДИЗАЙН_ПРОВЕРКА');
    await input.press('Enter');
    await expect.poll(() => node('page')?.fill, { timeout: 30_000 }).toBe('$brand');
    expect(node('card')?.fill).toBe('$brand');
    await panel(page, 'Чат');
    await expect(page.locator('.design-side-chat .chat-msg.is-assistant').last()).toContainText('Привязано к токенам: 4 мест');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('дизайн: свойства — растянуть и по содержимому, выровнять в родителе, углы, обрезка, слои заливки, тени и размытие, экспорт 3×', async () => {
  const box = makeSandbox();
  const file = path.join(box.repo, 'props.pen');
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: '2.25',
      children: [
        {
          id: 'col',
          type: 'frame',
          name: 'Колонка',
          x: 0,
          y: 0,
          width: 300,
          height: 400,
          layout: 'vertical',
          fill: '#FFFFFF',
          children: [{ id: 'bar', type: 'rectangle', name: 'Полоса', width: 100, height: 40, fill: '#8A74EE' }],
        },
        {
          id: 'free',
          type: 'frame',
          name: 'Свободный',
          x: 400,
          y: 0,
          width: 300,
          height: 200,
          layout: 'none',
          fill: '#EEEEEE',
          children: [{ id: 'dot', type: 'rectangle', name: 'Точка', x: 10, y: 10, width: 50, height: 50, fill: '#000000' }],
        },
      ],
    }),
  );
  type N = Record<string, unknown> & { children?: N[] };
  const node = (id: string) => {
    const walk = (l: N[]): N | undefined => {
      for (const n of l) {
        if (n.id === id) return n;
        const r = n.children && walk(n.children);
        if (r) return r;
      }
    };
    return walk((JSON.parse(fs.readFileSync(file, 'utf8')) as { children: N[] }).children);
  };
  const l = await launch(box);
  const { page } = l;
  const pick = async (frame: RegExp, child?: RegExp) => {
    await panel(page, 'Слои');
    await page.locator('.design-frames').getByRole('button', { name: frame }).first().click();
    if (child) await page.locator('.design-tree').getByRole('button', { name: child }).click();
  };
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await page
      .getByRole('list', { name: 'Макеты в проекте' })
      .getByRole('button', { name: /props\.pen/ })
      .click();
    await expect(page.getByLabel('Название сессии')).toHaveValue('props');
    const inspector = page.getByRole('complementary', { name: 'Свойства' });

    // Растянуть по ширине — в раскладке родителя; фрейм — по содержимому по высоте.
    await pick(/Колонка/, /Полоса/);
    await inspector.getByRole('radio', { name: 'Растянуть по ширине' }).click();
    await expect.poll(() => node('bar')?.width).toBe('fill_container');
    await pick(/Колонка/);
    await inspector.getByRole('radio', { name: 'Высота по содержимому' }).click();
    await expect.poll(() => node('col')?.height).toBe('fit_content');

    // Свободная раскладка: выровнять по правому краю и по низу родителя.
    await pick(/Свободный/, /Точка/);
    await inspector.getByRole('button', { name: 'По правому краю' }).click();
    await expect.poll(() => node('dot')?.x).toBe(250);
    await inspector.getByRole('button', { name: 'По низу' }).click();
    await expect.poll(() => node('dot')?.y).toBe(150);

    // Скругление по углам: четыре поля, правим один угол.
    await inspector.getByRole('button', { name: 'Скругление по углам' }).click();
    await expect.poll(() => node('dot')?.cornerRadius).toEqual([0, 0, 0, 0]);
    await inspector.getByLabel('Скругление: правый нижний').fill('12');
    await inspector.getByLabel('Скругление: правый нижний').press('Enter');
    await expect.poll(() => node('dot')?.cornerRadius).toEqual([0, 0, 12, 0]);

    // Слои заливки: второй поверх, его можно скрыть.
    await inspector.getByRole('button', { name: 'Ещё заливка' }).click();
    await page.getByRole('menuitem', { name: 'Цвет', exact: true }).click();
    await expect
      .poll(() => node('dot')?.fill)
      .toEqual([
        { type: 'color', color: '#000000' },
        { type: 'color', color: '#FFFFFF80' },
      ]);
    await inspector.getByRole('button', { name: 'Скрыть заливку 2' }).click();
    await expect.poll(() => (node('dot')?.fill as { enabled?: boolean }[] | undefined)?.[1]?.enabled).toBe(false);

    // Эффекты: тень и размытие фона.
    await inspector.getByRole('button', { name: 'Добавить эффект' }).click();
    await page.getByRole('menuitem', { name: 'Тень', exact: true }).click();
    await expect.poll(() => (node('dot')?.effect as { type?: string } | undefined)?.type).toBe('shadow');
    await inspector.getByRole('button', { name: 'Добавить эффект' }).click();
    await page.getByRole('menuitem', { name: 'Размытие фона' }).click();
    await expect
      .poll(() => ((node('dot')?.effect ?? []) as { type: string }[]).map?.((e) => e.type))
      .toEqual(['shadow', 'background_blur']);
    await inspector.getByLabel('Размытие фона: радиус').fill('24');
    await inspector.getByLabel('Размытие фона: радиус').press('Enter');
    await expect.poll(() => (node('dot')?.effect as { radius?: number }[] | undefined)?.[1]?.radius).toBe(24);

    // Отразить и повернуть на 90° по часовой (в .pen поворот — против часовой).
    await inspector.getByRole('button', { name: 'Отразить по горизонтали' }).click();
    await expect.poll(() => node('dot')?.flipX).toBe(true);
    await inspector.getByRole('button', { name: 'Повернуть на 90° по часовой' }).click();
    await expect.poll(() => node('dot')?.rotation).toBe(270);

    // Внутренняя тень и слой градиента с углом.
    await inspector.getByRole('button', { name: 'Добавить эффект' }).click();
    await page.getByRole('menuitem', { name: 'Внутренняя тень' }).click();
    await expect
      .poll(() => ((node('dot')?.effect ?? []) as { shadowType?: string }[]).map?.((e) => e.shadowType))
      .toEqual(['outer', undefined, 'inner']);
    await inspector.getByRole('button', { name: 'Ещё заливка' }).click();
    await page.getByRole('menuitem', { name: 'Линейный градиент' }).click();
    await expect.poll(() => (node('dot')?.fill as { type?: string }[] | undefined)?.[2]?.type).toBe('gradient');
    await inspector.getByRole('button', { name: 'Градиент: заливку 3' }).click();
    await inspector.getByLabel('Угол градиента: заливку 3').fill('90');
    await inspector.getByLabel('Угол градиента: заливку 3').press('Enter');
    await expect.poll(() => (node('dot')?.fill as { rotation?: number }[] | undefined)?.[2]?.rotation).toBe(90);

    // Обводка — слоями: добавить и ещё один.
    await inspector
      .getByRole('region', { name: 'Обводка' })
      .or(inspector.locator('.insp-section', { hasText: 'Обводка' }))
      .getByRole('button', { name: 'Добавить' })
      .first()
      .click();
    await expect.poll(() => node('dot')?.stroke).toBe('#000000');
    await inspector.getByRole('button', { name: 'Ещё обводка' }).click();
    await page.getByRole('menuitem', { name: 'Цвет', exact: true }).click();
    await expect.poll(() => (node('dot')?.stroke as unknown[] | undefined)?.length).toBe(2);

    // В раскладке: блок вне раскладки — своё место; поля фрейма — по сторонам.
    await pick(/Колонка/, /Полоса/);
    await inspector.getByLabel('Вне раскладки (своё место)').click();
    await expect.poll(() => node('bar')?.layoutPosition).toBe('absolute');
    expect(typeof node('bar')?.x).toBe('number');
    await pick(/Колонка/);
    await inspector.getByRole('button', { name: 'Поля по сторонам' }).click();
    await expect.poll(() => node('col')?.padding).toEqual([0, 0, 0, 0]);
    await inspector.getByLabel('Поля слева').fill('24');
    await inspector.getByLabel('Поля слева').press('Enter');
    await expect.poll(() => node('col')?.padding).toEqual([0, 0, 0, 24]);

    // Обрезка содержимого — у фрейма.
    await pick(/Свободный/);
    await inspector.getByLabel('Обрезать содержимое по рамке').click();
    await expect.poll(() => node('free')?.clip).toBe(true);

    // Экспорт PNG в 3×: имя файла с масштабом.
    const out = path.join(box.root, 'free@3x.png');
    await l.app.evaluate(({ dialog }, f) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f })) as typeof dialog.showSaveDialog;
    }, out);
    await inspector.getByRole('radio', { name: '3×' }).click();
    await inspector.getByRole('button', { name: 'Экспортировать' }).click();
    await expect.poll(() => (fs.existsSync(out) ? fs.statSync(out).size : 0)).toBeGreaterThan(100);
    expect(fs.readFileSync(out).subarray(1, 4).toString()).toBe('PNG');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('вёрстка по макету: в новом чате с проектом панель справа сразу — «Макет» заводит чат, макет проекта подключается', async () => {
  const box = makeSandbox();
  fs.mkdirSync(path.join(box.repo, 'design'));
  fs.writeFileSync(path.join(box.repo, 'design', 'landing.pen'), JSON.stringify(PEN, null, 2));
  const l = await launch(box);
  const { page } = l;
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Чат/ }).click();
    // Черновик: проект выбран — полоса инструментов уже справа.
    await page.getByRole('button', { name: 'Проект', exact: true }).click();
    await page.getByRole('option', { name: new RegExp(path.basename(box.repo)) }).click();
    const rail = page.getByRole('complementary', { name: 'Панель чата' });
    await expect(rail).toBeVisible();
    await rail.getByRole('button', { name: 'Макет' }).click();
    // Чат заведён и открыт на «Макете»: макеты проекта — на выбор.
    await expect(page.getByRole('list', { name: 'Макеты проекта' })).toBeVisible();
    await page
      .getByRole('list', { name: 'Макеты проекта' })
      .getByRole('button', { name: /landing\.pen/ })
      .click();
    await expect(page.locator('.chat-design canvas.design-canvas')).toBeVisible();
    await expect(page.locator('.chat-file.is-mockup')).toContainText('landing.pen');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('вёрстка по макету: @макет в обычном чате — только чтение, каркас кода, токены и ассеты в проект, сверка', async () => {
  const box = makeSandbox();
  fs.mkdirSync(path.join(box.repo, 'design'));
  const file = path.join(box.repo, 'design', 'landing.pen');
  fs.writeFileSync(file, JSON.stringify({ ...PEN, variables: { brand: { type: 'color', value: '#8A74EE' } } }, null, 2));
  const before = fs.readFileSync(file, 'utf8');
  const l = await launch(box);
  const { page } = l;
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Чат/ }).click();
    const input = page.locator('.chat-compose textarea');
    await input.fill(`ВЕРСТКА по макету @${file}`);
    await input.press('Enter');

    // Макет — у чата: чип над полем ввода, агент получил MCP дизайна только на чтение.
    await expect(page.locator('.chat-file.is-mockup')).toContainText('landing.pen');
    const answer = page.locator('.chat-msg.is-assistant').last();
    await expect(answer).toContainText('Сверка:', { timeout: 30_000 });
    await expect(answer).toContainText('Инструменты: только чтение, code=true');
    await expect(answer).toContainText('Код: каркас есть');
    await expect(answer).toContainText('Правка: Макет здесь только для чтения');
    await expect(answer).toContainText('Сверка: Отличается 0% пикселей');
    await expect(answer).toContainText('картинка=true');
    // Токены и ассеты — в проекте; макет не тронут.
    expect(fs.readFileSync(path.join(box.repo, 'src', 'tokens.css'), 'utf8')).toContain('--brand: #8A74EE;');
    expect(fs.readdirSync(path.join(box.repo, 'assets'))).toEqual(['кнопка.png']);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    // Агенту .pen не надо «открыть и прочитать»: в промпте — блок «Макет», а не список упомянутых файлов.
    const call = box.calls().find((c) => c.prompt.includes('ВЕРСТКА'))!;
    expect(call.prompt).toContain('## Макет');
    expect(call.prompt).not.toContain('Файлы, которые упомянул человек');

    // Вкладка «Макет»: холст макета; фрейм — «В чат» кладёт указатель на него в поле ввода.
    await page.getByRole('button', { name: 'Макет: 1' }).click();
    await expect(page.locator('.chat-design canvas.design-canvas')).toBeVisible();
    await page.getByRole('button', { name: 'Фрейм' }).click();
    await page.getByRole('option', { name: 'Главная' }).click();
    await expect(page.locator('.chat-design-sel')).toContainText('«Главная»');
    await page.getByRole('button', { name: 'В чат' }).click();
    await expect(input).toHaveValue(/⌖Фрейм «Главная» $/);
    await input.fill('');

    // Отключить макет — чип пропадает.
    await page.getByRole('button', { name: 'Отключить макет landing.pen' }).click();
    await expect(page.locator('.chat-file.is-mockup')).toHaveCount(0);
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('дизайн: правка мышью — перетаскивание, размер, текст, инспектор, клавиши, отмена и повтор', async () => {
  const box = makeSandbox();
  const file = path.join(box.repo, 'm.pen');
  fs.writeFileSync(file, JSON.stringify(PEN, null, 2));
  const l = await launch(box);
  const { page } = l;
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8')) as typeof PEN;
  const btn = () =>
    disk().children[0].children.find((c) => c.id === 'btn01') as
      { x: number; y: number; width: number; height: number; fill: string } | undefined;
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await page
      .getByRole('list', { name: 'Макеты в проекте' })
      .getByRole('button', { name: /m\.pen/ })
      .click();
    await page
      .locator('.design-frames')
      .getByRole('button', { name: /Главная/ })
      .click();
    const canvas = page.locator('canvas.design-canvas');
    // Экранная точка мировой координаты — по камере холста.
    const at = async (wx: number, wy: number) => {
      const cam = JSON.parse((await canvas.getAttribute('data-cam'))!) as { x: number; y: number; zoom: number };
      const b = (await canvas.boundingBox())!;
      return { x: b.x + (wx - cam.x) * cam.zoom, y: b.y + (wy - cam.y) * cam.zoom, zoom: cam.zoom };
    };

    // Перетащить кнопку (свободная раскладка) на +100 по X.
    const p = await at(40 + 100, 120 + 24);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(p.x + 50 * p.zoom, p.y, { steps: 4 });
    await page.mouse.move(p.x + 100 * p.zoom, p.y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => btn()?.x).toBe(140);
    const inspector = page.getByRole('complementary', { name: 'Свойства' });
    await expect(inspector.getByLabel('Имя')).toHaveValue('Кнопка');

    // Потянуть за правый нижний угол — размер.
    const se = await at(140 + 200, 120 + 48);
    await page.mouse.move(se.x, se.y);
    await page.mouse.down();
    await page.mouse.move(se.x + 40 * se.zoom, se.y + 12 * se.zoom, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => [btn()?.width, btn()?.height]).toEqual([240, 60]);

    // Стрелки: Shift — по 10.
    await page
      .locator('.design-tree')
      .getByRole('button', { name: /Кнопка/ })
      .click();
    await page.keyboard.press('Shift+ArrowDown');
    await expect.poll(() => btn()?.y).toBe(130);

    // Инспектор: заливка и ширина — по Enter.
    await inspector.getByLabel('Цвет заливки', { exact: true }).fill('#FF0000');
    await inspector.getByLabel('Цвет заливки', { exact: true }).press('Enter');
    await expect.poll(() => btn()?.fill).toBe('#FF0000');
    await inspector.getByLabel('Ширина', { exact: true }).fill('300');
    await inspector.getByLabel('Ширина', { exact: true }).press('Enter');
    await expect.poll(() => btn()?.width).toBe(300);

    // ⌘Z — назад ширину, ⇧⌘Z — снова.
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.locator('aside.design-layers').click({ position: { x: 60, y: 5 } });
    await page.keyboard.press(`${mod}+z`);
    await expect.poll(() => btn()?.width).toBe(240);
    await page.keyboard.press(`${mod}+Shift+z`);
    await expect.poll(() => btn()?.width).toBe(300);

    // Текст — двойным кликом по нему на холсте.
    const t = await at(40 + 20, 40 + 16);
    await page.mouse.dblclick(t.x, t.y);
    const edit = page.getByRole('textbox', { name: 'Текст блока' });
    await edit.fill('Здравствуйте');
    await edit.press(`${mod}+Enter`);
    await expect.poll(() => disk().children[0].children.find((c) => c.id === 'ttl01')?.content).toBe('Здравствуйте');

    // ⌘D — копия кнопки со сдвигом; Delete — удалить копию; скрыть — в инспекторе.
    await page
      .locator('.design-tree')
      .getByRole('button', { name: /Кнопка/ })
      .first()
      .click();
    await page.locator('aside.design-layers').click({ position: { x: 60, y: 5 } });
    await page.keyboard.press(`${mod}+d`);
    await expect.poll(() => disk().children[0].children.length).toBe(3);
    const copy = disk().children[0].children[2] as { id: string; x: number; name: string };
    expect(copy.name).toBe('Кнопка');
    expect(copy.x).toBe(160);
    await page
      .locator('.design-tree')
      .getByRole('button', { name: /Кнопка/ })
      .last()
      .click();
    await page.locator('aside.design-layers').click({ position: { x: 60, y: 5 } });
    await page.keyboard.press('Delete');
    await expect.poll(() => disk().children[0].children.length).toBe(2);
    // Удалили — выделение снято: снова фрейм, потом кнопка в слоях.
    await page
      .locator('.design-frames')
      .getByRole('button', { name: /Главная/ })
      .click();
    await page
      .locator('.design-tree')
      .getByRole('button', { name: /Кнопка/ })
      .click();
    await inspector.getByRole('button', { name: 'Скрыть' }).click();
    await expect.poll(() => (btn() as unknown as { enabled?: boolean })?.enabled).toBe(false);

    // Блок, скопированный в Pen (HTML с узлами .pen и переменными), — ⌘V на холст, вместе с переменной.
    const penClip = {
      source: 'other',
      remoteData: {
        nodes: [{ id: 'p1', type: 'rectangle', name: 'Из Pen', x: 900, y: 900, width: 64, height: 32, fill: '$penBrand' }],
        variables: { penBrand: { type: 'color', value: '#22AA66' } },
      },
    };
    const penHtml = `<span data-pen-node-clipboard="${Buffer.from(JSON.stringify(penClip)).toString('base64')}">Node ID: p1</span>`;
    await l.app.evaluate(
      ({ clipboard, ClipboardItem }, html) => clipboard.write([new ClipboardItem({ 'text/html': html, 'text/plain': 'Node ID: p1' })]),
      penHtml,
    );
    await page.keyboard.press('Escape');
    await page.keyboard.press(`${mod}+v`);
    await expect(page.getByRole('status').filter({ hasText: 'Вставлено из Pen' })).toBeVisible();
    await expect.poll(() => disk().children.some((n) => n.name === 'Из Pen')).toBe(true);
    expect((disk() as unknown as { variables: Record<string, unknown> }).variables.penBrand).toEqual({ type: 'color', value: '#22AA66' });
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});

test('дизайн: картинки — «Выбрать…» в инспекторе и design_image у агента кладут файл в <макет>.assets', async () => {
  const box = makeSandbox();
  const file = path.join(box.repo, 'm.pen');
  fs.writeFileSync(file, JSON.stringify(PEN, null, 2));
  const png = path.join(box.root, 'photo.png');
  fs.writeFileSync(
    png,
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
  );
  const l = await launch(box);
  const { page } = l;
  const fillOf = (id: string) =>
    (JSON.parse(fs.readFileSync(file, 'utf8')) as typeof PEN).children[0].children.find((c) => c.id === id)?.fill as unknown;
  try {
    await page.getByRole('button', { name: 'Проекты' }).click();
    await openRepoProject(page);
    await page.getByRole('button', { name: 'Создать', exact: true }).first().click();
    await page.getByRole('menuitem', { name: /Дизайн/ }).click();
    await page
      .getByRole('list', { name: 'Макеты в проекте' })
      .getByRole('button', { name: /m\.pen/ })
      .click();
    await page
      .locator('.design-frames')
      .getByRole('button', { name: /Главная/ })
      .click();
    await page
      .locator('.design-tree')
      .getByRole('button', { name: /Кнопка/ })
      .click();
    // «Выбрать…»: файл вне папки макета — копия в m.assets/, в заливке — относительный путь.
    await l.app.evaluate(({ dialog }, f) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [f] })) as typeof dialog.showOpenDialog;
    }, png);
    const inspector = page.getByRole('complementary', { name: 'Свойства' });
    await inspector.getByRole('button', { name: /Картинка вместо цвета/ }).click();
    await expect.poll(() => fillOf('btn01')).toEqual({ type: 'image', url: 'm.assets/photo.png', mode: 'fill' });
    expect(fs.existsSync(path.join(box.repo, 'm.assets', 'photo.png'))).toBe(true);
    await expect(inspector).toContainText('photo.png');

    // Агент: design_image той же картинкой — вторая копия с новым именем, без затирания первой.
    await panel(page, 'Чат');
    const input = composer(page);
    await input.fill(`Поставь фото ДИЗАЙН_КАРТИНКА ${png}`);
    await input.press('Enter');
    await expect(page.locator('.design-side-chat .chat-msg.is-assistant').last()).toContainText('Картинка: m.assets/photo-2.png', {
      timeout: 30_000,
    });
    await expect.poll(() => (fillOf('btn01') as { url: string }).url).toBe('m.assets/photo-2.png');
    expect(l.errors).toEqual([]);
  } finally {
    await quit(l);
    box.cleanup();
  }
});
