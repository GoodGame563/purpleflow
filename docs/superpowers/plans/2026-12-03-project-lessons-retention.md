# Project lessons retention Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal.** Сохранить каждый явно не удалённый урок и передавать в оба модельных контекста последние 40 записей в порядке хранения.

**Architecture.** Существующий ProjectKnowledge остаётся единственным источником истины. Окно вычисляется при построении промпта. learn читает полный список для дедупликации, использует существующую проверку поколения после await и добавляет урок к актуальному состоянию внутри updateKnowledge.

**Tech stack.** TypeScript, Node.js, node:test, tsx, существующие JSON-файлы RunStore.

**Spec.** [BG4](../../specs/background-runtime.md#bg4-снимок-и-восстановление), [Task 5](2026-12-02-background-runtime.md), [готовность всей Task 5](../../reports/background-task5-readiness.md).

## Global constraints

Способ исполнения уже выбран владельцем: отдельные рабочие копии, Luna 6 пишет код, Sol 6.1 рецензирует, отдельная Astra 6.2 аудирует. Если дополнительные superpowers-навыки отсутствуют, действует процесс проекта; установка и повторный выбор способа исполнения не требуются.

Самостоятельный пункт «Task 5 / хранение уроков». На T = 75d25e1c8182f7cc937f20b0cfaf0741f865c673 полная Task 5 не готова. Начальный source 1/6 только после GO. Не изменять счётчики других частей. Владелец назначил Luna 6 для кода, Sol 6.1 для ревью и отдельную Astra 6.2 для аудита. Применяется [процесс проекта](../../specs/development-process.md). ACCEPT-16, архив, интерфейс, действие внешнего агента и изменения ACL вне этого пункта. Реальные профили для проверки не нужны.

## Один коммит с реализацией и регрессионным тестом

Меняются только core/src/services/projects.ts и core/src/services.test.ts. Публичные сигнатуры learn(k: Kernel, run: RunFile), knowledgeBlock(k: Kernel, run: RunFile): string, getKnowledge(k: Kernel, repo: string): ProjectKnowledge, removeKnowledgeLesson(k: Kernel, repo: string, lesson: ProjectLesson): ProjectKnowledge сохраняются. Миграция JSON не требуется: имеющиеся записи уже содержат text, at и необязательный runId, ранее потерянные данные отсутствуют в источнике.

- [ ] **Зафиксировать фактическую базу.** После окончания CI freeze взять принятый общий SHA от оркестратора и открыть независимую source-ветку. Проверить git diff от T для двух файлов, core/src/kernel.ts, core/src/services/agents.ts и core/prompts/lessons.md. При изменении сигнатур, механизма выбора агента или границы фиксации заново подтвердить тестовый путь до source. Промежуточный CI F = 77e23eba не был принятой базой подготовки.

- [ ] **Написать тест в services.test.ts.** Расширить существующий import из projects.js именами learn и knowledgeBlock. Использовать шаблон инъекции Kernel.opts.runners.claude из теста detectCommandsAI и сохранение настоящего прогона через RunStore.save из previewRun. Сам previewRun создаёт другое ядро и для этого теста не требуется. Чтобы исключить реальные процессы на Windows и других ОС, подменить только обнаружение инструментов на экземпляре, как в коде ниже. Производственные learn, service, render, RunStore, backgroundCurrent и updateKnowledge остаются в цепочке.

~~~ts
test('Knowledge: learn retains history and bounds both prompts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-lesson-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'project');
  const settings = { toolPaths: {}, models: {}, proxy: { baseUrl: '', apiKey: '' } } as unknown as CoreSettings;
  const prompts: string[] = [];
  let duringReply = () => {};
  let reply: string[] = [];
  const open = () => new Kernel({
    dataDir: root,
    promptsDir: path.dirname(fileURLToPath(new URL('../prompts/lessons.md', import.meta.url))),
    env: {},
    getSettings: () => settings,
    runners: { claude: async ({ prompt }) => {
      prompts.push(prompt);
      duringReply();
      return { ok: true, text: JSON.stringify({ lessons: reply }), usage: emptyUsage() };
    } },
  });
  const k = open();
  t.mock.method(k, 'hasTool', async (name: string) => name === 'claude');
  t.mock.method(k, 'tools', async () => ({ git: '', claude: 'fixture-only', codex: '', opencode: '', agy: '', openspec: '' }));
  const run = {
    id: 'lesson-run', changeId: 'c', projectPath: repo, worktreePath: repo, worktreeRemoved: true,
    createdAt: '2026-01-01', attempts: [], reviews: [], tests: [],
    gates: [{ at: '2026-01-02', decision: 'reject', gate: 'gate1', comment: 'fixture feedback' }],
  } as unknown as RunFile;
  k.store.save(run);
  assert.equal(k.backgroundCurrent(run.id, k.backgroundToken(run.id)), true);
  const old = Array.from({ length: 41 }, (_, i) => ({
    text: 'fixture-rule-' + String(i).padStart(3, '0'), at: '2026-01-01', runId: 'source-' + i,
  }));
  updateKnowledge(k, repo, () => ({ profile: 'fixture profile', profileAt: '2026-01-03', lessons: old }));
  const projected = (text: string) => text.split(/\r?\n/).filter(line => line.startsWith('- fixture-rule-'));
  const expected = old.slice(-40).map(row => '- ' + row.text);
  const initialBlock = knowledgeBlock(k, run);
  reply = [old[0].text.toUpperCase(), 'fixture-rule-fresh'];
  duringReply = () => { removeKnowledgeLesson(k, repo, old[3]); };
  await learn(k, run);
  assert.equal(prompts.length, 1);
  const saved = getKnowledge(open(), repo);
  const retained = old.filter((_, i) => i !== 3);
  assert.equal(saved.lessons?.length, 41);
  assert.deepEqual(saved.lessons?.slice(0, -1), retained);
  const last = saved.lessons!.at(-1)!;
  assert.equal(last.text, 'fixture-rule-fresh');
  assert.equal(last.runId, run.id);
  assert.equal(new Date(last.at).toISOString(), last.at);
  assert.deepEqual(saved, { profile: 'fixture profile', profileAt: '2026-01-03', lessons: [...retained, last] });
  assert.deepEqual(projected(initialBlock), expected);
  assert.deepEqual(projected(prompts[0]), expected);
  assert.ok(prompts[0].includes('fixture feedback'));
  assert.ok(initialBlock.includes('fixture profile'));

  duringReply = () => { k.cancelBackground(run.id); };
  reply = ['fixture-rule-stale'];
  await learn(k, run);
  assert.equal(prompts.length, 2);
  assert.deepEqual(getKnowledge(open(), repo), saved);
});
~~~

Добавить import { fileURLToPath } from 'node:url'. Тест использует реальный lessons.md; разделители строк и отбор по точному тестовому префиксу позволяют сравнить порядок и размер обеих выборок. Первый ответ содержит дубликат более старой записи с другим регистром. Удаление выполняется между построением prompt и продолжением после await. Следующий вызов инкрементирует поколение внутри ответа агента, что воспроизводит отмену без таймеров. Создаваемые для чтения ядра не запускают процессы и не открывают ленивые сервисы памяти. Не вводить tombstone для будущих независимых наблюдений.

- [ ] **Красная проверка.** Из корня подготовленной worktree выполнить следующую команду штатным Node проекта с установленными зависимостями. Ожидается вызов одного fake runner, затем ошибка количества сохранённых уроков: actual 40, expected 41. При отдельном сравнении накопленных prompt и блока обе проекции на старом коде содержат 41 строку вместо 40. Нулевое число вызовов или пропуск теста означает ошибку фикстуры.

~~~sh
node --import tsx --test --test-name-pattern="learn retains history" core/src/services.test.ts
~~~

- [ ] **Минимальное изменение.** Рядом с knowledgeBlock объявить одну константу для лимита контекста. В knowledgeBlock заменить kn.lessons?.map на kn.lessons?.slice(-LESSON_CONTEXT_LIMIT).map, в learn при заполнении known в lessons.md заменить known.map на known.slice(-LESSON_CONTEXT_LIMIT).map. Остальные обращения к known оставить полными. Внутри updateKnowledge удалить только окончательное .slice(-40), заменить устаревший комментарий. Три соответствующих выражения после изменения:

~~~ts
const LESSON_CONTEXT_LIMIT = 40;
const lessons = kn.lessons?.slice(-LESSON_CONTEXT_LIMIT).map((l) => `- ${l.text}`).join('\n');
// В learn, при render:
known: known.slice(-LESSON_CONTEXT_LIMIT).map((l) => `- ${l.text}`).join('\n') || '(пока нет)',
// В объекте результата updateKnowledge:
lessons: [...(kn.lessons ?? []), ...fresh.map((text) => ({ text, at, runId: run.id }))],
~~~

- [ ] **Зелёная проверка и коммит.** Повторить красную команду и получить 1 PASS без запуска внешнего приложения. Проверить существующие тесты удаления по точному text/at/runId, сохранения обновлённого профиля и приватного контекста чата. Применить штатное форматирование только к двум изменённым файлам, проверить git diff --check и перечитать diff. Зафиксировать отдельным коммитом «fix: retain complete project lessons and bound prompt history».

~~~sh
node --import tsx --test core/src/services.test.ts core/src/chat.test.ts
~~~

Полные существующие наборы services/chat могут использовать свои тестовые процессы; условие нулевого вызова model/CLI относится к новой изолированной проверке. Для неё обязательна активная проверка на Windows без skip.

- [ ] **Приёмка на точном общем кандидате.** На согласованной базе проверить совпадение source diff или повторить затронутые проверки при переносе. На одном конечном кандидате выполнить npm run check и npm run build, сохранить SHA, команды, версии Node/npm, коды выхода и фактические pass/fail/skip. Sol проверяет ограничение только проекций и актуальность записи, независимая Astra сопоставляет хранение, обе проекции, удаление, дедупликацию и отмену со свидетельствами этого SHA. Изменение дерева после проверок требует повторной оценки. GUI не меняется. Остальные стадии полной Task 5 и её визуальная приёмка остаются в исходном плане.
