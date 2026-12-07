# Общая интеграция P6 Task 2B A/B

> Исполнение по AGENTS.md и development-process. При наличии использовать superpowers:subagent-driven-development или superpowers:executing-plans с принятыми ролями.

**Цель.** Включить в общую ревизию проверенные A/B API привязки расписания к снимку и записи страниц локального графа. Заключения Sol и Astra относятся к исходнику S и ограничены A/B. Новому общему кандидату нужны собственные результаты проверок, ревью и аудита.

**Архитектура.** SqliteBackgroundJournal хранит привязки, курсоры и квитанции данных в схеме 4. HarnessService понимает opt-in конфигурацию pageImport и возвращает `OWNER_UNAVAILABLE` до запуска. Состояние всей Task 2B — **IN PROGRESS, 3/6** до реализации и приёмки C/D. Task 1 принята на 5/6, Task 2A — на 3/6.

**Стек.** Node 22.23.5, node:sqlite, TypeScript, React/Electron, Python для локальной проверки MCP. [BG3.4](../../specs/background-runtime.md), [план A–D и условия Windows](2026-12-03-background-local-runtime.md), [P2](../../specs/workflow-graph.md), [память](../../specs/memory-runtime.md), [процесс и роли](../../specs/development-process.md).

## Ревизии

| Обозначение | Коммит                                     | Дерево и назначение                                                                       |
| ----------- | ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| B           | `41616851dce8759ca1a915ed4a3b3c7598f8aabf` | `e35a2989d09d22680c6e44ddfd94d357bb650a43`, общий предок R и S                            |
| S           | `ca77829476d56bd89c5bc38bb0d175651c5cec60` | `1d9002139659ec1b17e05c6ca5e5869b97fcb033`, исходный PASS A/B в цикле 3                   |
| R           | `42f9ac661125499e45178227ccafc7dc5f650cf3` | `981a29b11914d9776ec29b3aafa9787013f62455`, состояние общей ветки во время подготовки     |
| C           | `0e7df3d98e2981977b1c1e158c121e2684c8a436` | `3e8ef8b32bd9754306e23f5f3e38b2c87f02c09d`, отдельный кандидат CI от R, приёмка ожидается |

Цепочка от B до S содержит `66aaca1` (привязка снимка), `5762321` (страницы и квитанции), `55744c0` (L1), `0d7b491` (L2) и `ca77829` (L3). Сверены независимые отчёты Sol и Astra, SHA-256 соответственно `c2cda5a4684e41881286508bd261d5c1ec5cb52af3e8c84bd08019f46e22aaed` и `740e2075c090d747463f9175885a997e85050ad6b1875111f10c26018f95425e`. На S проверены 615 PASS, 176 SKIP и build exit 0. Исходный запуск с ошибкой окружения завершился 407 PASS, 28 FAIL, 176 SKIP. Добавление Git bin устранило `sh ENOENT` на том же SHA. Оба результата сохраняются в истории. [Ревью Sol](C:/Users/radio/.codex/harness-full-delivery/reviews/background-local-cycle3-sol.md), [аудит Astra](C:/Users/radio/.codex/harness-full-delivery/reviews/background-local-cycle3-astra.md), [диагностика PATH](C:/Users/radio/.codex/harness-full-delivery/reviews/background-local-cycle3-diagnosis/report.md).

### Полный набор A/B

Все итоговые файлы имеют режим `100644`. На R исходный столбец совпадает с B для каждого пути. Изменения B → R ограничены документами. На C также подтверждены те же исходные файлы A/B.

| Путь                                        | B, R и C                                   | Итоговый Git blob из S                     |
| ------------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| `core/src/background-bindings.test.ts`      | отсутствует                                | `119e1b4765dc20cc1af9728d9f9960e90073ddd5` |
| `core/src/background-pages.test.ts`         | отсутствует                                | `c2976dd910ac7498719a6913eda08e2ed21780b7` |
| `core/src/background-participation.test.ts` | `13ce4475d5b1e9648f9dbc9de53bf9fd042a1ac0` | `398b23cdcd34cbcd6e996b1eed471f9a485a1089` |
| `core/src/background/bindings.ts`           | отсутствует                                | `8e10439f6db06bc84909bdba43fb417a08f20882` |
| `core/src/background/pages.ts`              | отсутствует                                | `ea753f8614ffb6698c01b8e319ff8b28df94c4a0` |
| `core/src/background/store.ts`              | `6a2c5e735c1f71e49fa19e616b49675865029f2b` | `d47972f1d8cbf4647c5a33b12bebd74da8630327` |
| `core/src/harness.test.ts`                  | `3fed8210d7285025bbd592631f8dec184148ec1e` | `c693382e67c7c2cf3021c90b8ecd7395dde02ed0` |
| `core/src/harness.ts`                       | `c0f8ca580521727bfb7b7011cff844e2aef9d05a` | `3d6cddafcc50b3097e4b07931e63b28135ff98da` |
| `core/src/model/background.ts`              | `1f53263b5b613c3ca1734b71cf17355c758c5f9a` | `321cafeffc3f9e964ceb9e6679e9bd3e1b6da022` |
| `core/src/model/harness.ts`                 | `e3f0a7f8db4946c08d6ddce3ff19028cc1cc3cb2` | `ae4a2aef82a74ab2fb341dc35ae224ae71cdc737` |
| `core/src/store.test.ts`                    | `feea7961234d0af0a3dd669c5b850408eaec2bf8` | `636b58c93b9de2fccf9c58a47758ebce5fd53d4d` |
| `core/src/store.ts`                         | `ab0dc3ac6b725aca3e309f2e351a11b9e50dc9ec` | `f68455f7e7d8f64baa9006574af407d08a3bde18` |

В C относительно R добавлены только `core/src/github-actions.ts` (`e95e5d81f82f89b0b0212f9e1ba0daf87e24e3b1`), `core/src/github-actions.test.ts` (`1cf7f2c0739b12824d36a654a37363024b53bfea`) и `core/src/model/ci.ts` (`1cba68dd7783b3c1b4489e4fbf4c346efbc51067`). После решения по CI оркестратор заново фиксирует чистый общий HEAD T, его дерево и вердикты. Если принято последующее исправление C, записать действительные три blobs и состав принятой дельты. Если CI отклонён, T может оставаться R. Обе ветви проходят одну и ту же проверку полного дерева кандидата.

## Шаг 1. Установить итоговую базу и совместимость

- [ ] Дождаться снятия заморозки общей ветки оркестратором. Записать полный SHA T вне root worktree. Проверить `git merge-base T S`, `git diff --name-status R T` и все 12 строк таблицы на T. Для измеренных R/C общий предок с S равен B. Если T включает только принятые документы и/или отдельную CI-поставку, продолжить на T. При новых пересечениях по 12 путям или изменениям перечисленных ниже интерфейсов сначала описать конкретный конфликт на фактическом T. Любой исключительный перенос с адаптацией требует явного перечня отличающихся строк и обновлённого контракта перед реализацией.
- [ ] Сверить общие места подключения на T. `background/store.ts` сохраняет существующие методы расписания и участия и использует `assertStoredParticipationBlocker` и `createParticipationStore` из `background/participation.ts`. Расчёт времени и ключ потока по-прежнему принадлежат `background/schedule.ts` и `background/import.ts`. Новые `bindings.ts` и `pages.ts` импортируют type-only DTO из `model/background.ts`, последний импортирует `HarnessGraph` как тип. `pages.ts` использует существующий `canonicalStreamKey`. Все новые относительные зависимости входят в 12 путей либо уже присутствуют на T.
- [ ] `harness.ts` использует существующие `compileGraph/frontier/returnPath`, `killGroup/runProc`, `redactDiagnostics` и `writeAtomic`. `model/harness.ts` расширяет program DTO. Сохранить общие `core/src/model/api.ts`, `index.ts`, `orchestrator.ts`, `kernel.ts`, `proc.ts`, `engine.ts`, CLI, preload, core-host, shared IPC и renderer из T. Новые внутренние типы страниц доступны в своей модели. Публичный facade, перечень IPC и экспорт пакета совпадают с T. В T действует strict chat preflight с проверкой memoryRoute до записи, broker и lifecycle памяти остаются у Kernel.
- [ ] `core/src/store.ts` используется также чатами, памятью, проектами и историей PurpleFlow. У `writeAtomic(file,data,options={})` режим flush включается явно. Для двух аргументов сохраняются прежние запись временного файла и rename. Для flush проверить fsync, закрытие fd и сохранение предыдущей версии при отказе. Основание переносить глобальный helper — принятые исходные изменения и тест `store.test.ts`. Интерфейс процесса и записи других хранилищ сохраняет T.
- [ ] Сверить сохранение моделей Site и локальной MCP-поставки. На R `core/src/model/site-script.ts` — `3ac772fe846c6b7a9c7f604ec4f54ea260e3dfd8`, `core/src/sites/script.ts` — `013f87d358d1ff42856446b97888a207af89f1d9`, `adapters/tinvest/mcp.py` — `a2170456a0c87652083aa7e402875f303769075b`, `tests/invest/server.py` — `730ac3a055b19feb5631bf963bac74849299380d`, `tests/invest/test_mcp.py` — `ccbc1dde45cbbc816fae83801d21f2553cf33231`. Общие `core/src/index.ts`, `core/src/model/api.ts` и `app/src/shared/ipc.ts` имеют blobs `c3c8e9fd838d16d4adac61a5f4696fbf80ab200c`, `c7895f7a867125cdd96103cd55121bf3ebdaf658`, `bb834b5625d5bff9e8ee4f04ca11b03b0df8c0bf`. В кандидате исходной истиной для всех этих путей служит фактический T.

## Шаг 2. Составить кандидат Luna

- [ ] После решения оркестратора выделить Luna 6 отдельный чистый worktree и ветку от T. Перенести 12 файлов из Git-дерева S одним логическим коммитом. Корень, история исходной ветки, документы, P1, Native, отклонённый guard, почта и другие runtime-пакеты не входят в перенос. На измеренных базах исключительных стыков для ручной правки **ноль**. Команды применять только в выделенной worktree после проверки таблицы.

```powershell
$sourceAb = 'ca77829476d56bd89c5bc38bb0d175651c5cec60'
$sourceBase = '41616851dce8759ca1a915ed4a3b3c7598f8aabf'
$commonBase = (git rev-parse HEAD).Trim()
$abPaths = @(git diff --name-only $sourceBase $sourceAb)
if ($LASTEXITCODE -or $abPaths.Count -ne 12 -or (git status --porcelain)) { throw 'Unexpected inventory or worktree' }
git diff --exit-code $sourceBase $commonBase -- $abPaths
if ($LASTEXITCODE) { throw 'Common input differs from measured inventory' }
git restore --source=$sourceAb --staged --worktree -- $abPaths
if ($LASTEXITCODE) { throw 'Restore failed' }
git diff --cached --check
if ($LASTEXITCODE) { throw 'Staged check failed' }
git diff --cached
git commit -m "feat: integrate accepted background schedule bindings and page receipts"
```

- [ ] Перед командами проверить `$commonBase` на точное равенство зафиксированному T. После коммита записать K и полный tree ID. Проверить единственного родителя T, отличие ровно по 12 путям, полное совпадение bytes/modes с S внутри набора и с T снаружи. Следующий контроль читает объекты Git, включая режимы, сырые имена и удаления. Запускать `python - T K` с этой программой через stdin и фактическими SHA.

```python
import subprocess as sp, sys
T, K = sys.argv[1:]
B = "41616851dce8759ca1a915ed4a3b3c7598f8aabf"
S = "ca77829476d56bd89c5bc38bb0d175651c5cec60"
def git(*args):
    return sp.check_output(["git", *args])
def tree(rev):
    raw = git("ls-tree", "-r", "-z", rev)
    return {p: m for m, p in (entry.split(b"\t", 1) for entry in raw.split(b"\0") if entry)}
base, source, target = map(tree, (B, S, T))
paths = {p for p in base.keys() | source.keys() if base.get(p) != source.get(p)}
assert len(paths) == 12 and all(p in source for p in paths)
assert all(target.get(p) == base.get(p) for p in paths)
assert git("show", "-s", "--format=%P", K).decode().strip() == T
assert tree(K) == {**target, **{p: source[p] for p in paths}}
```

## Шаг 3. Проверить K в общей поставке

- [ ] Выделить для каждой роли собственные короткие TEMP, пользовательские каталоги, APPDATA/LOCALAPPDATA/CODEX_HOME и пустой Git config. Среду ребёнка собрать из разрешённых системных переменных. PATH содержит portable Node 22.23.5, Git cmd, **Git bin**, System32 и Windows. Проверить `where.exe sh` и `sh -c 'command -v sleep && sleep 0.01'`. Нужные dev-зависимости из lockfile доступны через проверенный локальный набор. OpenSpec, если вызывается, брать только из `node_modules/@fission-ai/openspec` версии 1.15.0 этого checkout/его проверенного dependency junction. Зафиксировать путь и package identity. Агентские исполняемые файлы в PATH, npm .bin, стандартных extraDirs и desktop bundle исключить файловой проверкой до начала. Версию модели настоящим CLI не запрашивать. Синтетические shebang fixtures и их подменённые runners сохраняют тестовую семантику.
- [ ] На чистом K запустить команды ниже отдельными процессами с проверкой exit code. CI-тест включать, только если его поставка принята в T. Результаты групп считать раздельно, сохранить ошибки, причины SKIP и доступность loopback. Набор Python MCP использует только свой локальный тестовый сервер.

```powershell
node --import tsx --test core/src/background-bindings.test.ts core/src/background-pages.test.ts core/src/background.test.ts core/src/background-participation.test.ts core/src/harness.test.ts core/src/store.test.ts
node --import tsx --test core/src/memory.test.ts core/src/memorySession.test.ts core/src/instructions.test.ts core/src/chat.test.ts core/src/site-script.test.ts core/src/mcpstore.test.ts
python -B -m unittest discover -s tests/invest -p test_mcp.py -v
if (Test-Path core/src/github-actions.test.ts) { node --import tsx --test core/src/github-actions.test.ts }
npm.cmd run typecheck -w @purpleflow/core
npm.cmd run build:core
```

- [ ] На отдельных synthetic fixtures повторить независимые группы Sol `probes/extra/history` и аудитора `own`. Адаптировать в копии только пути target, исторических checkout, SHA и каталог вывода. Проверить фактическую загрузку модулей из K. Старые схемы создать принятыми старыми версиями. Проверить 1/2 → 4, валидную 3 → 4 и ошибку повреждённого blocker до первой записи; старую схему 4 с валидной и дублирующей привязкой, неверным индексом или нарушенной FK. При отказах сравнить полный файл, user_version, поколение и строки. Проверить откат промежуточного отказа финальной страницы.
- [ ] Для L1 проверить значение ровно 1 MiB и +1 UTF-8 byte на прямом и parsed путях. При прямом превышении 0 BEGIN IMMEDIATE. Для L2 проверить BUSY, COMMIT/UNIQUE и ROLLBACK/успех на двух соединениях с реальным write-lock. Для L3 создать активный claim с открытым и завершённым проходами, несколько раз передать владение и открыть профиль. Завершить проходы в разных поколениях. Проверить неизменные исторические записи и квитанции; повреждённое историческое owner_generation и несовпадающий активный claim отклоняются с побайтовым сохранением БД.
- [ ] Через существующие begin/start на сохранённом pageImport-графе подтвердить `OWNER_UNAVAILABLE` до создания run, резервирования, pass, helper и эффекта. Сравнить историю, nextDue, курсор и отсутствие marker. Обычный v1/v2 program и исходный graphGrant сохраняют поведение. Проверить доступность истории P2 и режима карантина штатными тестами графа. Проекция страницы содержит данные и хеш. `adoptAfterReview` остаётся внутренним CAS хранилища, его упражняет только синтетический сценарий. Проверить отсутствие новых путей исполнения, IPC для доверия/grant, подставного владельца, инъекции строгой сессии и альтернативного launcher по полному сравнению дерева.
- [ ] В очереди оркестратора провести **один** `npm.cmd run check` на K и после его успеха `npm.cmd run build`. До и после каждого шага записать время UTC, SHA/tree, чистый status, версию Node/npm, команду, PID/exit, stdout/stderr и SHA-256 логов. Итоги source и первого полного FAIL с неправильным PATH остаются исходными свидетельствами. Новые цифры относятся к K, включая тесты принятого CI.

## Шаг 4. Ревью, аудит и fast-forward

- [ ] Sol 6.1 в новой чистой worktree K проверяет таблицу, parent/tree parity, вышеприведённые случаи и артефакты полных команд. После PASS независимая Astra 6.2 проверяет тот же K, валидирует SHA-256/метаданные и самостоятельно воспроизводит критичные пары. При отказе сообщить конкретный SHA, воспроизведение и область влияния. Никакой отчёт с S автоматически не переносится на K.
- [ ] После двух положительных заключений повторно сверить root HEAD = T, чистый status, tree K и SHA отчётов. Оркестратор применяет `git merge --ff-only K` на неизменной базе. Если общий HEAD сдвинулся, вернуться к шагу 1 на новом T со свежими доказательствами. Документы процесса учитываются отдельно от 12-файлового коммита.
- [ ] Результат в реестре пометить как общую приёмку A/B цикла 3. Для включения C/D нужны отдельно принятый Task A, установленный OwnerBinary с проверенным происхождением, рабочая привязка LocalOwnerPort и подтверждение остановки дерева для каждой выдачи. Task A6 остановлена, запрос owner7 ожидает решения. Запуск по расписанию и эксплуатационная приёмка остаются следующей частью работы.
