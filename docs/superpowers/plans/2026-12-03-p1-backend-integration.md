# Локальная интеграция серверной части P1 Tasks 1–2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** включить в общий код проверенные реестр проектов, контроль прав и внутренний учёт рабочих копий для дальнейшего P7.

**Architecture:** Orchestrator сохраняет общий Kernel и предоставляет семь методов реестра из источника. SnapshotsService остаётся внутренним. Выборочная поставка не добавляет панель или запуск агентов.

**Tech Stack:** TypeScript, Git, Node 22.23.5, Electron.

**Spec:** [проектные интеграции](../../specs/project-integrations.md), [план задач 1–2](2026-12-02-project-integrations.md), [общий P2a](2026-12-03-p2a-integration.md).

## Global Constraints

- Общий корень B при подготовке — `8a0a3faea854a662d39bf9c44102bc55e383e4b7`, с принятым P2a `41616851`. S — `fa90c7b92a808cb0c96b5db5bd6a8a4f431ba903`, локальные Sol/Astra PASS 5/6. Один общий предок A — `4c3fee4f0845f622675f53be9da5a70b45023d12`.
- UI `a98e485` остановлен после Terra FAIL 6/6. Даже панель из S исключена. Никаких исправлений UI, нового цикла или объявления ACCEPT-01. Интеграционный коммит не должен иметь S родителем, поскольку часть изменений S намеренно отсутствует.
- Сохранить публичный контракт реестра из S. В CoreApi и Record<keyof CoreApi,true> разрешены ровно семь новых методов: createProject, attachProject, changeMembers, getMembers, listProjectMembers, getProjectAccess, saveProjectAccess. Они доступны существующему доверенному desktop-клиенту через IPC. Они могут менять локальный реестр и явно выбранный Git-каталог. Не добавлять публичные bind/allocate/seal или методы запуска.
- Существующий listProjects может показать зарегистрированные корни, а при пустом реестре возвращает прежний список. Никакая строка старого UI не даёт прав этапам, не заменяет проверку версий и не создаёт рабочую копию агента. Здесь нет удостоверения сессии, процесса P4, исполняемого P7, сетевых операций или общей приёмки продукта.
- Оркестратор назначает Luna 6 только после фиксации базы и в отдельной ветке/worktree. Тестовые Git-каталоги, профиль и настройки должны быть временными. Запрещены реальные агентные CLI, внешние сервисы и использование пользовательского Git для экспериментов. Локальный Git нужен для проверки истории и worktree.

## Task 1. Зафиксировать базу и разрешённые пути

- [ ] Перед назначением исполнителя подтвердить общий SHA B. Если корень сдвинулся только на документы, записать новый B. При любом изменении кода повторить сравнение, расчёт blob и согласование объёма. По указанной базе проверить `git merge-base --all $S $B`, `git diff --name-status $A $S` и чистоту рабочей копии. Список A → S содержит 16 путей.
- [ ] Исключить все изменения в `app/e2e/project-members.spec.ts`, `app/src/renderer/src/screens/projects/Overview.tsx`, `ProjectRegistryPanel.tsx` и `ProjectsScreen.tsx` из того же каталога и `app/src/renderer/src/styles/projects.css`. Эти пять путей должны совпасть с B, включая отсутствие файлов.
- [ ] Принятый набор для интеграции состоит из следующих 11 путей. Переменные PowerShell используются во всех шагах.

```powershell
$S = 'fa90c7b92a808cb0c96b5db5bd6a8a4f431ba903'
$A = '4c3fee4f0845f622675f53be9da5a70b45023d12'
$B = git rev-parse HEAD
$blobs = @{
 'app/src/shared/ipc.ts' = '95288de00de232758565e6035243137c3448f110'
 'core/src/git.ts' = '28f86d1a38f4853435c98f406134a5a29984d2ee'
 'core/src/model/api.ts' = '23abc43ee55d77b2d3fb7d8faab3bc181c0df795'
 'core/src/model/project.ts' = '9f3c7d7c8c914cd2b84e751e130f65a3f8420dd7'
 'core/src/model/snapshot.ts' = '23edb295bf9d0e490a0161cd1a5653a0bb350948'
 'core/src/orchestrator.ts' = 'c7f70a262b51c1e9cc4e7321faaaca9191c9622f'
 'core/src/project-members.test.ts' = '7cb9d8161b829c5b8709a60afa1ccbeb2e8302e3'
 'core/src/services/project-members.ts' = '4b0e2093c2f6c9e1d96b8c232232d6f46cfa54b0'
 'core/src/services/projects.ts' = '72fbcc444c4df41e6154f533fd45633f006c344d'
 'core/src/services/snapshots.ts' = '25955f5fa49c4c68641beaa33c87060a7a434818'
 'core/src/snapshots.test.ts' = 'c075e4e1cf9ca1ee4e8951b7e765b5c92d620b20'
}
$paths = @($blobs.Keys | Sort-Object)
```

## Task 2. Объединить серверные файлы и проверить контракты

- [ ] Подтвердить, что общая рабочая ветка не изменяется. Только в выделенной worktree выполнить выборочное применение дельты. После каждого git проверять exit code. Конфликт или несоответствие — основание остановить перенос и сверить базу.

```powershell
$patch = Join-Path ([IO.Path]::GetTempPath()) ("p1-" + [guid]::NewGuid() + ".patch")
git diff --binary --full-index "--output=$patch" $A $S -- @paths
git apply --index --3way $patch
$tree = git write-tree
if (Compare-Object $paths @(git diff --name-only $B $tree)) { throw 'Unexpected integration paths' }
foreach ($p in $paths) {
  if ((git rev-parse "${tree}:$p") -ne $blobs[$p]) { throw "Unexpected blob $p" }
}
git diff --cached --check
git diff --cached
```

- [ ] Для восьми файлов вне пересечения с базой ожидаются байты S. Для ipc.ts, model/api.ts и orchestrator.ts контрольные суммы получены трёхсторонним объединением B, A и S. Проверить previewHarnessWorkflow и все маршруты P2a, передачу Kernel в chat.answerChatPermission и семь методов реестра. Старый renderer, CLI P2a, proc, Kernel, index, Memory, P6 schema 3, Site и MCP должны совпадать с B. Проверить также режимы файлов через `git diff --cached --summary`.
- [ ] В синтетическом окружении выполнить `node --import tsx --test core/src/project-members.test.ts core/src/snapshots.test.ts core/src/workspace.test.ts core/src/git.test.ts` и `npm run typecheck`. Затем собрать core и app, выполнить `npm test -w @purpleflow/app`. Перед коммитом сохранить результаты, diff и версию Git. После успешных проверок зафиксировать `git commit -m "feat(projects): integrate accepted local registry and lease services"`. Записать SHA C, его родителя B и совпадение дерева с проверенным индексом.

## Task 3. Проверить и принять общий кандидат

| Проверка на C | Условие приёмки |
| --- | --- |
| Публичные методы | В одном временном профиле Orchestrator создать дочерний проект, подключить второй, изменить состав и права, открыть новый экземпляр и прочитать версии и список. Устаревший save отклоняется. Пустой и заполненный listProjects не вмешиваются в прежние прогоны. Проверить совпадение имён CORE_METHODS и наличие прежнего preview; методов аренды в IPC нет. |
| Обычный Git и права | Начальный коммит содержит ровно два файла, коллизии и вложения отклоняются. Два проекта SHA-1/SHA-256 с разными ID получают разные аренды. Совпадающий ID, включая конкурентную регистрацию и старый неоднозначный журнал, блокирует выдачу; права не переходят к другому проекту. |
| Повтор и seal | Доверенная тестовая привязка. Частичная выдача, точный полный снимок, повтор активной аренды с чистым потомком, запрет подмены каталога/ref и запрет записи вне grants. Seal фиксирует кандидата один раз. После рестарта он не открывает запись; отзыв прав блокирует дальнейшее использование. |
| Соседние контракты | На общем Orchestrator остаются preview v1/v2, строгий отказ Memory без доступного sandbox и обычный ранний ID графа. Синтетический граф с настоящим Python проходит условную ветвь; никакие agent CLI и внешние Git не вызываются. |

- [ ] Согласовать один полный `npm run check` на C, выполнить `npm run build` и регрессионные `harness-graph.spec.ts` / `harness-workflow.spec.ts`. Изолировать HOME, USERPROFILE, APPDATA/LOCALAPPDATA, XDG, CODEX_HOME, временные файлы и Git config на уровне процессов. Записать stdout, stderr, число пропусков и причину каждого ограничения.
- [ ] Отдельно выполнить существующий `multirepo.spec.ts` на фактической базе B и C в одинаковых условиях, если он ещё не проверен на B. Старый сбой cfg.testCommand на строке 47 был подтверждён только на `4c3fee4`. Если на C та же проблема, честно сопоставить результаты. Если на B PASS, на C FAIL — это блокирующая регрессия. E2E отсутствующей панели не использовать как критерий серверного переноса.
- [ ] Sol 6.1 и независимая Astra 6.2 проверяют C, область публичного IPC, манифест, сценарии и сохранение остального дерева. Оба отчёта должны указывать тот же C. При отказе передать владельцу SHA и наблюдение, разделив ошибку объединения и ошибку исходника. Счётчик серверной части 5/6 не обнуляется. UI STOP остаётся независимо от результата.
- [ ] Только после принятия и проверки неизменности общей ветки на B выполнить FF на C. При сдвиге базы снова проверить общий кандидат. Результат — локальные сервисы P1 на общей базе. Визуальная приёмка, продуктовые ACCEPT и наличие реального P4/P7 этим не подтверждаются.
