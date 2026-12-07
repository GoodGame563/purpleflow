# Полная локальная интеграция P2a Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** добавить проверенный редактор и выполнение графа в общий кандидат с Memory, сохранив линейные сценарии и историю.

**Architecture:** один исходный P2a, один общий кандидат. Только Orchestrator объединяет изменения обеих сторон. Новых методов исполнения и прав этот перенос не создаёт.

**Tech Stack:** Git, PowerShell, Node 22.23.5, TypeScript, Electron, Playwright, Python, SQLite.

**Spec:** [граф](../../specs/workflow-graph.md), [первоначальный план и остановка неполного переноса](2026-12-02-workflow-graph.md), [допуск P6 Task 2B](2026-12-03-background-local-runtime.md).

## Global Constraints

- Решение `bd5c530` об остановке переноса трёх файлов остаётся в силе. Этот план относится ко всем 19 файлам принятого исходника. Код в подготовительной ветке не изменён.
- Исходник S принят локально по G1–G8 после Sol, Terra и Astra. Вердикты привязаны к S. У интерфейса и серверной части израсходовано по шесть циклов. Дефект принятого контракта передать владельцу. Седьмой цикл и скрытые исправления исключены.
- На момент подготовки известен Sol PASS для Memory M. До подтверждения Astra, принятия M оркестратором и фиксации общей базы B исполнителя не назначать. Подготовительная ветка на M не свидетельствует о его приёмке.
- Luna 6 интегрирует в отдельной ветке и worktree. Sol 6.1, Terra 6.1 и независимая Astra 6.2 проверяют один итоговый SHA C. Владелец не должен заново согласовывать уже делегированную техническую сборку.
- Все проверки используют собственные временные профили и Git-проекты. Ноль вызовов реальных агентных CLI, внешних операций и обращений к пользовательской памяти. Разрешены локальные Python, Git, Electron и тестовые адаптеры. Не менять зависимости, глобальные настройки или остальные проекты.

## Task 1. Зафиксировать базу и список изменений

- [ ] Оркестратор записывает точный SHA B после принятия Memory и обновления документов. В чистой выделенной копии на B проверить команды ниже. Любой ненулевой код или несовпадение останавливает перенос. Если между M и B менялся код, заново проверить состав, зависимости, ожидаемый результат и приёмку изменённых частей.

```powershell
$S = 'dd19a23dd1d8d0c14bc7bfa227ead90890f0c16f'
$M = '36261cd508db6e4cdfa4f7c5cb3f77af6c118fbf'
$A = '240c8a7062fde7e3dabd5bcdf31e3c802d047853'
$D = 'd978766f4afbfb268a45599a228142a9def605a0'
$B = git rev-parse HEAD
git status --short
git merge-base --is-ancestor $M $B
git diff --exit-code $M $B -- . ':(exclude)docs/**'
git merge-base --all $S $B
git diff --name-status $A $S
git diff --name-only ce931a0 $M
git diff --exit-code $D $S -- core/src/harness.ts core/src/harness-graph.ts core/src/model/harness.ts core/src/harness.test.ts
```

- [ ] Требуется один общий предок A, пустой status, совпадение B с записью оркестратора и отсутствие изменений за пределами docs относительно M. Проверить также статус приёмки по отчётам. Сравнить вывод A → S с полным списком ниже.

```text
app/e2e/harness-graph.spec.ts
app/e2e/harness-workflow.spec.ts
app/src/renderer/src/screens/harness/GraphEditor.tsx
app/src/renderer/src/screens/harness/HarnessScreen.tsx
app/src/renderer/src/screens/harness/RunDetails.tsx
app/src/renderer/src/screens/harness/StageEditor.tsx
app/src/renderer/src/screens/harness/draft.test.ts
app/src/renderer/src/screens/harness/draft.ts
app/src/renderer/src/screens/harness/operations.test.ts
app/src/renderer/src/screens/harness/operations.ts
app/src/renderer/src/styles/harness.css
app/src/shared/ipc.ts
core/src/harness-graph.ts
core/src/harness.test.ts
core/src/harness.ts
core/src/model/api.ts
core/src/model/harness.ts
core/src/orchestrator.ts
scripts/harness-run.ts
```

- [ ] Пересечение списков A → B и A → S должно состоять только из `core/src/orchestrator.ts`. В ce931a0 → M ровно 12 файлов Memory. Из них 11 сохраняются побайтно вместе со всеми файлами B вне списка. Это включает Kernel, index, инструкции, модели, сервисы и тесты Memory. Не менять P6 schema 3, Site, адаптер MCP и его тесты.

## Task 2. Собрать один проверяемый кандидат

- [ ] После допуска в выделенной ветке на B выполнить `git merge --no-ff --no-commit $S`. Родителями будущего коммита должны быть B и S. При конфликте остановиться и обсудить расхождение состава с оркестратором. Не переносить целиком чужой Orchestrator.
- [ ] В Orchestrator должны остаться вызов `chat.answerChatPermission(this.kernel, id, requestId, answer)` из M и импорты с методом `previewHarnessWorkflow(workflow: HarnessWorkflow): Promise<string[]>` из S. Метод проверяет вход и возвращает order графа либо ID стадий v1. В CoreApi и списке IPC добавляется только preview. CLI ожидает завершения программ после start, evidence и retry. Сохранить прежний ранний ID desktop.
- [ ] Сверить дерево индекса до коммита. Ожидаемый blob Orchestrator рассчитан из S заменой единственного вызова прав чата на принятый вызов M. Для остальных путей требуется точное совпадение с S, включая режимы файлов.

```powershell
$paths = @(git diff --name-only $A $S)
$seam = 'core/src/orchestrator.ts'
$exact = @($paths | Where-Object { $_ -ne $seam })
$tree = git write-tree
if ($paths.Count -ne 19 -or (Compare-Object $paths @(git diff --name-only $B $tree))) { throw 'Unexpected files' }
git diff --exit-code $S $tree -- @exact
if ((git rev-parse "${tree}:$seam") -ne 'c9b2d2fa70dca58ec4470510d5cda296b4a1b841') { throw 'Unexpected Orchestrator' }
git diff $S $tree -- $seam
git diff $B $tree -- $seam core/src/model/api.ts app/src/shared/ipc.ts
git diff --cached --check
git diff --cached --stat
git diff --cached
```

- [ ] Перед коммитом в изолированном окружении выполнить целевые тесты ниже. При успехе зафиксировать `git commit -m "merge: integrate accepted P2a graph with memory session controls"`. Записать `$C = git rev-parse HEAD`, проверить родителей `git show -s --format=%P HEAD`, совпадение дерева `git rev-parse 'HEAD^{tree}'` с `$tree` и чистоту worktree.

```powershell
node --import tsx --test core/src/harness.test.ts core/src/memorySession.test.ts core/src/chat.test.ts core/src/instructions.test.ts
node --import tsx --test core/src/background.test.ts core/src/background-participation.test.ts core/src/site-script.test.ts
python -m unittest discover -s tests/invest -p test_mcp.py
```

## Task 3. Проверить и принять C

- [ ] Использовать отдельные HOME, USERPROFILE, APPDATA, LOCALAPPDATA, XDG, CODEX_HOME, временные каталоги, npm cache и пустой global Git config только для процессов проверки. Зафиксировать версии Node, Python и Git, SHA и status до и после. Убедиться, что ссылки рабочих пакетов и сборка разрешаются в C. Не использовать старые dist или запущенный пользовательский Electron.
- [ ] Согласовать время с оркестратором. На C один раз выполнить штатный `npm run check` без изменения скриптов, затем `npm run build` и `node node_modules/@playwright/test/cli.js test -c app/playwright.config.ts harness-workflow harness-graph`. Сохранить stdout, stderr, коды и пропуски. Требуются все 16 штатных Electron-сценариев. Проверяющие используют журнал полной проверки и собственные адресные сценарии.

| Свидетельство на C | Ожидаемый результат |
| --- | --- |
| G1, G8 | Terra в Electron при 900 и 1440 px проверяет редактирование ошибочного цикла с клавиатуры, фокус, формы, предпросмотр, запуск и историю после перезапуска. |
| G2, G3 | Настоящий Python выполняет условную ветвь, пропускает другую. Барьер двух программ подтверждает параллельность. Объединение происходит один раз. Общий лимит возврата N=2 сохраняется во всех шести циклах. Седьмой retry запрещён. |
| G4, G5 | Два отчёта с разными executionId принимаются по одному в обратном порядке. Устаревший ответ, повтор выбора до свежего get и карантин не разрешают повторный эффект. Поздняя история не откатывает статус. Сбой записи и потеря владельца не приводят к повторной выдаче. |
| G6, G7 | Отзыв доверия, неверный SHA и грязная копия исключают продолжение. Прежние v1, CLI, ранний ID, RunFile и история читаются и исполняются в пределах своих контрактов. |
| Общий Orchestrator | В одном временном профиле выполнить preview v1/v2, отклонить прямой цикл, проверить отсутствие эффектов preview. У защищённого чата без StrictPort сохраняется STRICT_UNAVAILABLE, ответ на запрос прав проходит через Kernel. Запуск обычного Python-графа не выдаёт доступ к памяти. P6, Site и MCP проходят локальные проверки. |

- [ ] Sol и независимая Astra сверяют содержимое, G2–G7, проверки общего Orchestrator и результат Terra на C. При несовпадении SHA, неполном отчёте или отказе остановить интеграцию. Отдельно указать, затронуто ли объединение файлов или прежний принятый контракт.
- [ ] Только после всех PASS оркестратор сверяет, что общая ветка всё ещё на B и чиста, затем выполняет `git merge --ff-only $C`. Если база сдвинулась, повторно зафиксировать и проверить общий кандидат. Не считать предыдущие вердикты подтверждением другого SHA.
- [ ] Только после принятия и интеграции C открыть подготовленный P6 Task 2B. Сверить его исходные методы, proc, core-host, CLI, планировщик и журнал на фактической базе перед назначением исполнителя. Эта интеграция не реализует новые фоновые методы. Локальные G1–G8 не закрывают продуктовые ACCEPT, строгую изоляцию P4 или внешние подключения.
