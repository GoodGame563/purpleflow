# P4m Task 3a–3c Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Включить принятую реализацию Task 3a–3c в интеграционную ветку с сохранением её истории и проверкой конечной ревизии.

**Architecture:** В отдельной рабочей копии Luna объединяет два зафиксированных дерева. До коммита и после него проверяет точное совпадение выбранных файлов с принятым исходником, всех остальных с базой. Новых интерфейсов и изменений поведения не требуется.

**Tech Stack:** Git, PowerShell, Node 22.23.5, npm workspaces, TypeScript, node:test.

**Spec:** [Память и инструкции](../../specs/memory-runtime.md), [план Task 3](2026-12-02-memory-runtime.md), [процесс](../../specs/development-process.md).

## Global Constraints

- Действуют назначения из `AGENTS.md`. Если дополнительные навыки недоступны, следовать процессу проекта без установки. Luna 6 интегрирует в отдельной ветке и worktree. Оркестратор не редактирует код.
- Исходная Task 1 принята на цикле 6, Task 2 на цикле 2, Task 3a–3c на цикле 4. Свидетельства последней — `memory-session-cycle4-sol.md` и `memory-session-cycle4-astra.md`. Первая проверка интеграционного кандидата учитывается отдельно. Дефект исходной Task 3a–3c возвращается в её историю, следующий цикл исправления 5 из 6. Отдельные задачи не обнуляют этот предел.
- Порт P4 в Kernel отсутствует. Ожидается `STRICT_UNAVAILABLE`. Исключить запуск модели и CLI агента, авторизацию, реальные подключения, P4 writer, протокол, домашние каталоги и конфигурационные файлы. Task 3d, файлы реального исполнителя, куратор и GUI в перенос не входят.
- Нужны штатная проверка, сборка, свежее ревью Sol 6.1 и независимый аудит другой Astra 6.2 на одном конечном SHA. Только после них возможен fast-forward оркестратором. Публикация во внешний репозиторий этим планом не разрешается.

## Границы переноса

У исходной Task 2 `1b097289f09891f280810ffabfdd12f5e31aa892` и базы различные истории. Принятые `model/memory.ts`, `services/{memory,memoryLock,instructions}.ts`, `memory.test.ts` и `instructions.test.ts` побайтно совпадают с базой до Task 3. На интеграционной линии изменения Task 2 заканчиваются `3b96e1c`. Диапазон от исходного `1b0972` захватил бы постороннюю историю. Для переноса использовать общий предок двух линий.

| Узел | Изменения относительно общего предка |
| --- | --- |
| `core/src/services/memory.ts`, `model/memory.ts` | Область допуска, выбранные версии, происхождение, отзыв |
| `core/src/services/instructions.ts`, `services/memorySession.ts` | Единая проверка и погашение, частная привязка сессии. Посредник импортирует типы только из этих сервисов и модели памяти |
| `core/src/kernel.ts` | Ленивые реестры, передача `ids` в `readChatTranscript`, посредник, отсутствие строгого порта, закрытие сервисов |
| `core/src/model/chat.ts`, `services/chat.ts`, `orchestrator.ts` | Метки и маршрут, запрет обхода, передача Kernel в `answerChatPermission` |
| `core/src/index.ts` | Добавляются только типы `Labels`, `MemoryLabels` и `ReadWindow`. Все прежние экспорты сохраняются |
| `core/src/{chat,memory,memorySession}.test.ts` | Принятые регрессии, без тестовых портов в рабочем Kernel |

На зафиксированной базе все 12 путей совпадают с общим предком, включая отсутствие двух новых файлов. Ручная композиция Kernel и индекса не требуется. Изменения базы за это время включают фоновые задачи схемы 3, схему сценариев сайтов и `adapters/tinvest/mcp.py`, `tests/invest/server.py`, `tests/invest/test_mcp.py`. Эти файлы, библиотеки, документы, зависимости и все прочие пути сохранить побайтно.

### 1. Проверить исходные деревья

- [ ] Получить от оркестратора чистую worktree Luna на базе ниже. При другой базе остановиться и повторно согласовать сравнение деревьев. План подготовки хранится отдельно от 12 переносимых файлов. Выполнять блоки в одной PowerShell-сессии.

```powershell
$ErrorActionPreference = 'Stop'
function G {
  & git @args
  if ($LASTEXITCODE -ne 0) { throw "git $args failed" }
}
$base = 'ce931a045bf49a7817fe3abb57da0238dd9cc983'
$source = '32056a6ad473f77c34d90bd08e335fc713b580bc'
$common = '4f1e7c605ce154bdbdc02cdd9ce14b93eb413267'
$commits = @(
  'dd82f49ca22490f6768d7b23402a5751de7727b2'
  'a1314cadfb008a35ec73fadd5a96322412cbecf1'
  '1f83d9a3b951b20d8ab711bede2dcbdaa12b69ff'
  '7db63acb3e6f26d45d5040858043c17d8b30149d'
  '49f82502de60c3143fea18d66aa3e248bd97cd8d'
  '2cdce20b05bbd05eb9547ee7213c1dc8458be255'
  $source
)
$paths = @(
  'core/src/chat.test.ts'
  'core/src/index.ts'
  'core/src/kernel.ts'
  'core/src/memory.test.ts'
  'core/src/memorySession.test.ts'
  'core/src/model/chat.ts'
  'core/src/model/memory.ts'
  'core/src/orchestrator.ts'
  'core/src/services/chat.ts'
  'core/src/services/instructions.ts'
  'core/src/services/memory.ts'
  'core/src/services/memorySession.ts'
)
function AssertPaths($actual) {
  if (($actual -join '|') -cne ($paths -join '|')) { throw 'Unexpected changed paths' }
}
if ((G rev-parse HEAD) -ne $base -or (G status --porcelain)) { throw 'Unexpected worktree' }
if ((G merge-base --all $base $source) -ne $common) { throw 'Unexpected ancestry' }
if (((G rev-list --reverse "$base..$source") -join '|') -cne ($commits -join '|')) { throw 'Unexpected commits' }
AssertPaths (G diff --name-only $common $source)
G diff --exit-code $common $base '--' @paths
G diff --check $common $source
```

- [ ] Проверить семь коммитов по порядку. Первые три добавляют допуски, посредник и проверки маршрута. Следующие четыре исправляют привязку входов, передачу ID, погашение действия и неоднозначность ID. Никакие коммиты иных веток не брать.

### 2. Подготовить один проверяемый кандидат

- [ ] Сохранить исходные SHA слиянием без автоматического коммита. При конфликте, изменении базы или дополнительном diff остановиться до фиксации. Изменение состава Kernel требует отдельного явного diff, нового согласованного основания и повторной проверки объединённого поведения.

```powershell
G merge --no-ff --no-commit $source
AssertPaths (G diff --cached --name-only $base)
G diff --cached --exit-code $source '--' @paths
G diff --exit-code
G diff --cached --check
G diff --cached $base
```

- [ ] Просмотреть diff и выполнить целевые проверки ниже до коммита. При успехе зафиксировать слияние и повторить проверку дерева по SHA.

```powershell
G commit -m 'Merge accepted P4m session broker and strict chat preflight'
$candidate = G rev-parse HEAD
if ((G rev-parse 'HEAD^1') -ne $base -or (G rev-parse 'HEAD^2') -ne $source) { throw 'Unexpected parents' }
AssertPaths (G diff --name-only $base $candidate)
G diff --exit-code $source $candidate '--' @paths
G diff --check $base $candidate
if (G status --porcelain) { throw 'Dirty candidate' }
```

### 3. Проверить конечную ревизию

- [ ] На `$candidate` повторить целевые наборы. Перед каждым прогоном и после него записать SHA и статус. Для штатных команд сохранить исходные stdout, stderr, exit и версии среды в каталоге свидетельств вне git. Перед полным запуском согласовать с оркестратором очередь проверок.

```powershell
node --import tsx --test core/src/chat.test.ts core/src/memory.test.ts core/src/memorySession.test.ts core/src/instructions.test.ts core/src/store.test.ts core/src/agents.test.ts core/src/services.test.ts core/src/harness.test.ts
if ($LASTEXITCODE) { throw 'Core regression failed' }
node --import tsx --test core/src/background.test.ts core/src/background-participation.test.ts core/src/site-script.test.ts
if ($LASTEXITCODE) { throw 'Integrated regression failed' }
```

- [ ] Проверить сочетания ниже через реальный Kernel с локальными синтетическими данными. Тестовый порт разрешён только в независимых примерах и модульных тестах. Использовать проверки принятой ветки и отдельные сценарии ревьюера и аудитора в их изолированных копиях.

| Пара | Свидетельство |
| --- | --- |
| Открытие и рестарт | Единственная пара сервисов, сохранённые права, урок и снимок после закрытия и нового Kernel. Старые допуск и объект сессии недействительны |
| A ← B, C и ребёнок | Прочитать выбранную версию B и сохранить зависимость, проверить запрет C, отсутствие обратного доступа и остальных источников у ребёнка. После отзыва поиск, метки, дочерняя выдача и поздняя запись закрыты |
| История на диске | Через `getMemoryServices` выбрать размеченную строку рядом с посторонними null и дублями. Смешанный дубль выбранного ID с pending/queued и разными метками отклонить в обоих порядках, без частичных раскрытий и изменения JSON |
| `guarded` | Изменение исходного аргумента в анализаторе, проверке активности или меток не расходует разрешение. Изменение отдельной копии допускает однократное погашение оригинала. После фиксации нет callback |
| Прежний и строгий пути | Обычный чат работает без неявного `ProjectKnowledge`. Строгий путь закрыт до передачи вложений, `chatToTask`, изменения разрешений и генерации названия. При отсутствии порта ноль запусков, `STRICT_UNAVAILABLE` |
| Соседние компоненты | Точность diff индекса и Kernel, прежние экспорты, сборка потребителей, фоновые задачи и схема сайтов. Для MCP подтвердить идентичность трёх файлов базе без соединения с сервисом |

- [ ] Запустить штатные команды без изменения скриптов и тестов. Зафиксировать отдельно пропуски и любой сбой. Исторические результаты исходника не заменяют результаты кандидата.

```powershell
npm run check
if ($LASTEXITCODE) { throw 'Stock check failed' }
npm run build
if ($LASTEXITCODE) { throw 'Build failed' }
if ((G rev-parse HEAD) -ne $candidate -or (G status --porcelain)) { throw 'Candidate changed' }
```

- [ ] Sol 6.1 проверяет конечный SHA и перенос, другая Astra 6.2 независимо сопоставляет каждый пункт с доказательствами в собственной копии. Отчёты включают SHA базы, исходника и кандидата, ревизию плана, результаты, пропуски и ограничения.
- [ ] Оркестратор сверяет оба положительных вердикта, чистоту целевой ветки и её HEAD с `$base`. Только затем `git merge --ff-only $candidate` и сверка HEAD. При изменении базы или кандидата нужен новый проход на фактически доставляемой ревизии.
