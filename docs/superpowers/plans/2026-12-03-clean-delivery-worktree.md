# Продолжение интеграции Harness в чистой рабочей копии — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** После принятия изменения хранения уроков продолжить общую поставку в новой ветке codex/harness-delivery-recovery, сохранив владельцу возможность отдельно решить судьбу исходной рабочей папки.

**Architecture:** Новая worktree имеет отдельные файлы, HEAD и index, но использует общую базу объектов и пространство refs. Создание новой ветки добавит её собственный ref и запись в реестр worktree. Ни один шаг не обновляет main, codex/harness-development или index исходной копии. В CI-кандидат войдут три blob из S3 поверх принятой базы.

**Tech Stack:** Git worktree, PowerShell, штатные Node/npm проекта.

**Spec:** [Процесс разработки](../../specs/development-process.md), [план хранения уроков](2026-12-03-project-lessons-retention.md), [состояние частей](../../reports/full-delivery-progress.md).

## Global Constraints

При отсутствии указанных superpowers применяется действующий [процесс проекта](../../specs/development-process.md) с уже назначенными ролями. Установка навыков и дополнительный выбор способа выполнения не требуются.

По сообщению оркестратора при подготовке в исходной копии было 494 незастейдженных удаления при HEAD b3bb1f2dfbfaa8e0626b9657fa9ded25e535cfe5. Причина и желательное действие остаются вопросом владельцу. На исходной копии не выполнять checkout, reset, restore, clean, stash, switch, установку зависимостей или запись index. Число удалений может измениться по действиям владельца. Отдельная линия интеграции не отменяет этот вопрос. Настоящий документ находится в собственной docs-ветке. Он не должен создавать четвёртое отличие в проверяемом дереве CI.

## 1. Принять точную базу

- [ ] Получить отчёты полного check/build и независимые Sol 6.1 и Astra 6.2 PASS для retention S = 2952a6919a88dbde6efc2ebbfdff8f471e00de7f, source 1/6. Сверить SHA у каждого отчёта, факт открытия сохранённой истории и результат scoped-тестов. Отчёт о наличии зависимостей или scoped PASS не заменяет полную приёмку. До этих условий ветку поставки не создавать. При отказе дальнейшие действия определяются обычным процессом retention.
- [ ] Из собственной чистой docs-worktree проверить git rev-list --parents -n 1 и git diff-tree --no-commit-id --name-status -r для S. Ожидается единственный родитель b3bb1f2dfbfaa8e0626b9657fa9ded25e535cfe5 и изменения только core/src/services.test.ts и core/src/services/projects.ts. Если принятая ревизия отличается, повторно измерить основание и зависимости, привязать проверки к фактическому SHA. Команды ниже относятся к указанному S.

## 2. Создать рабочую копию поставки

- [ ] Выполнять команды из чистой собственной worktree. Проверить git worktree list --porcelain и отсутствие выбранной ветки и каталога. При коллизии выяснить принадлежность существующей копии, не использовать force, -B или удаление каталога. Далее один штатный вызов создаёт ветку и привязанную worktree.

~~~powershell
$acceptedRetention = '2952a6919a88dbde6efc2ebbfdff8f471e00de7f'
$deliveryBranch = 'codex/harness-delivery-recovery'
$deliveryTree = 'C:/Users/radio/.codex/worktrees/harness-delivery-recovery'
if (Test-Path -LiteralPath $deliveryTree) { throw 'Каталог уже существует' }
git show-ref --verify --quiet "refs/heads/$deliveryBranch"
if ($LASTEXITCODE -ne 1) { throw 'Ветка существует или Git не смог её проверить' }
git worktree add -b $deliveryBranch $deliveryTree $acceptedRetention
if ($LASTEXITCODE -ne 0) { throw 'Не удалось создать worktree' }
git -C $deliveryTree status --short --branch
git -C $deliveryTree rev-parse HEAD
~~~

- [ ] Подтвердить точное совпадение HEAD с S и пустой status --porcelain. Это новый clean T для CI. Все изменяющие команды далее адресуются через git -C либо запускаются из отдельной копии. Исходную папку оставить замороженной. При переносе зависимостей применять согласованный порядок Luna: сверить версии, resolved и integrity с target lock, обосновать отсутствующие optional OS/CPU записи, исключить исходные workspace links, создать ссылки на пакеты **данной** копии и проверить реальные пути. Если для работы нужны зависимости, использовать этот порядок в проверяемой копии с её собственными links. Не наследовать пути уничтоженного checkout; проверку не считать выполненной при отсутствующем модуле.

## 3. Собрать CI-кандидат и доказать точное дерево

- [ ] После принятия S общая delivery-worktree остаётся чистой на T = S. Luna 6 в собственной сессии проверяет отсутствие целевых имени ветки и каталога, затем создаёт отдельную common3-worktree от точного T. При коллизии остановить создание и проверить владельца. Никаких -B или force.

~~~powershell
$acceptedRetention = '2952a6919a88dbde6efc2ebbfdff8f471e00de7f'
$candidateTree = 'C:/Users/radio/.codex/worktrees/harness-ci-common3-luna'
git worktree add -b codex/harness-ci-common3-luna $candidateTree $acceptedRetention
if ($LASTEXITCODE -ne 0) { throw 'Не удалось создать worktree Luna' }
~~~

- [ ] Проверить git rev-list --parents -n 1 b2515bfa4261465fd4997c981fc3dca3f50f0885. S3 имеет родителя 77e23eba4763180e4dd4c37e5c00019e9cd71d3a. Его последний коммит изменяет лишь два файла поверх предыдущего источника. Брать **итоговые три blob из S3**; обычный cherry-pick последнего коммита на S не переносит исходный третий файл. На исходном S эти три пути отсутствуют. Если они уже изменены в иной принятой базе, остановить данный перенос и проверить совместимость.

~~~powershell
$ciSource = 'b2515bfa4261465fd4997c981fc3dca3f50f0885'
$ciPaths = @('core/src/github-actions.test.ts', 'core/src/github-actions.ts', 'core/src/model/ci.ts')
git -C $candidateTree restore --source=$ciSource --staged --worktree -- $ciPaths
if ($LASTEXITCODE -ne 0) { throw 'Перенос не завершён' }
$changed = @(git -C $candidateTree diff --cached --name-only $acceptedRetention)
if ($LASTEXITCODE -ne 0 -or (Compare-Object ($ciPaths | Sort-Object) ($changed | Sort-Object))) { throw 'Не совпал набор путей' }
git -C $candidateTree diff --cached --exit-code $ciSource -- $ciPaths
if ($LASTEXITCODE -ne 0) { throw 'Три записи дерева расходятся с S3' }
git -C $candidateTree diff --exit-code
if ($LASTEXITCODE -ne 0) { throw 'Обнаружены незастейдженные изменения' }
git -C $candidateTree diff --cached --check
if ($LASTEXITCODE -ne 0) { throw 'Проверка diff не прошла' }
git -C $candidateTree diff --cached --stat
~~~

- [ ] Прочитать staged diff, проверить отсутствие посторонних untracked-файлов, записать один интеграционный коммит только в ветке Luna и зафиксировать его полный SHA как F3. Проверить git diff --name-status S HEAD (ровно три добавления), git diff --exit-code S3 HEAD -- для трёх указанных путей, единственного parent S и чистую worktree. Здесь S и S3 означают полные SHA выше. Равенство набора изменений трём путям относительно S доказывает тождество **всех остальных tracked paths** базе, включая документацию и два файла retention.
- [ ] Выполнить целевые проверки GitHub Actions с локальными фикстурами на точном F3, затем на этом же F3 штатные npm run check и npm run build с записью Node/npm, команд, кодов завершения и pass/fail/skip. Свежие Sol 6.1 (Sol3) и независимая Astra 6.2 (Astra3) проверяют именно F3 в собственных чистых копиях. Обновлённый кандидат требует перепроверки. Соблюдать текущий счёт CI source 3, не открывать новый source-цикл ради переноса. При отказе продолжать по правилам соответствующей части. Чистый валидатор и тестовые ответы сами по себе не подтверждают внешнее выполнение CI.
- [ ] Только после полного PASS check/build и письменных PASS Sol3/Astra3, каждый с тем же точным F3, root сверяет полный SHA между отчётами и common3. В чистой общей ветке на S выполняет единственный fast-forward на **проверенный SHA**. При отказе любой проверки ветка остаётся на S. Следующие команды выполняются в сессии root, где переменные deliveryTree, deliveryBranch и acceptedRetention заданы в шаге 2.

~~~powershell
$approvedF3 = (git -C $deliveryTree rev-parse refs/heads/codex/harness-ci-common3-luna)
# Сверить полученный SHA с зафиксированным полным значением в каждом из четырёх принятых отчётов до FF.
if ($approvedF3 -notmatch '^[0-9a-f]{40}$') { throw 'Нужен полный SHA' }
if ((git -C $deliveryTree branch --show-current) -ne $deliveryBranch) { throw 'Не та ветка' }
if ((git -C $deliveryTree rev-parse HEAD) -ne $acceptedRetention) { throw 'Общая база изменилась' }
$pending = @(git -C $deliveryTree status --porcelain)
if ($LASTEXITCODE -ne 0 -or $pending.Count) { throw 'Общая копия не подтверждена чистой' }
if ((git -C $deliveryTree show -s --format=%P $approvedF3) -ne $acceptedRetention) { throw 'Ожидался единственный родитель S' }
git -C $deliveryTree merge --ff-only $approvedF3
if ($LASTEXITCODE -ne 0 -or (git -C $deliveryTree rev-parse HEAD) -ne $approvedF3) { throw 'Точный FF не подтверждён' }
git -C $deliveryTree status --porcelain
~~~

Проверить пустой status. Docs-план и журнал допустимо перенести отдельным последующим коммитом после принятия F3. В проверенном F3 ровно три изменения.

- [ ] После приёмки развивать следующие разрешённые части от этой линии по проектному процессу. Юзерская ветка main и прежняя codex/harness-development не являются целями merge, push или обновления refs. При разрешённой публикации только новой ветки использовать явную цель без force: git -C $deliveryTree push origin HEAD:refs/heads/codex/harness-delivery-recovery. Сначала сверить настроенный remote и отсутствие расхождения с одноимённой удалённой веткой; её неизвестное содержимое не перезаписывать.

## Граница результата

Открывается отдельная исправная линия поставки. Состояние исходной папки, ответ владельца, все прежние счётчики, остановки после шести циклов и policy STOP сохраняются. Никаких седьмых попыток или разрешений на внешние операции отсюда не следует. Статусы CI, retention и каждого следующего пункта сообщать по точным проверенным ревизиям. О готовности всего продукта судить по полному набору принятых критериев.
