# Проекты и Git-интеграции Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** провести кодовый сценарий на одном или нескольких Git-участниках и доставить проверенные ревизии с отдельным разрешением каждого действия.

**Architecture:** Kernel и Orchestrator предоставляют реестр и сервисы Git. HarnessService использует граф P2a, профили P4 и журнал P5. Forge и адаптеры CI P3 обслуживают один контракт удалённых действий.

**Tech Stack:** TypeScript, Node, Git, Electron, React, node:test, Playwright, gh, glab.

**Spec:** [project-integrations.md](../../specs/project-integrations.md), [workflow-graph.md](../../specs/workflow-graph.md), [development-process.md](../../specs/development-process.md).

## Global Constraints

- Прочитать AGENTS.md и спецификации. Исходная база подготовки `96bdd24` ещё не содержит runtime P2a. Сверить пути с принятой веткой перед работой.
- Текущий процесс проекта определяет исполнителей и контроль даже при отсутствии вспомогательных навыков. Luna 6 пишет в отдельной ветке/worktree, Sol 6.1 рецензирует, Terra 6.1 проверяет интерфейс, Astra 6.2 независимо аудирует тот же SHA. На часть максимум шесть циклов, включая первый.
- Задачи 1–2 дают локальную основу P1. Задача 3 требует принятых P2a, P4, P5. Задача 4 использует P5 также для старых путей. Задачи 5–6 требуют P3. Не подменять отсутствующие зависимости параллельными реализациями.
- В разработке использовать временные каталоги и локальные bare-репозитории, тестовые процессы и обезличенные ответы. Живые операции только в явно разрешённом контуре.
- Все новые типы ниже предложены для будущей реализации. Блоки проверок — тела тестов или самостоятельные векторы. Добавить импорты из соседних модулей с расширением .js и `node:assert/strict`.
- В каждом цикле запускать целевые тесты до изменения и после. До коммита просмотреть diff, проиндексировать только перечисленные изменённые файлы и проверить индекс. Затем передать SHA на независимые проверки.

## Структура и команды

| Ответственность | Файлы |
| --- | --- |
| Данные владельца, члены, снимки, аренды | core/src/model/project.ts, core/src/services/projects.ts, repos.ts и новые модули задач 1–2 |
| Профиль кода и выдача | core/src/model/harness.ts, core/src/harness.ts, core/src/harness-graph.ts |
| Публичные методы каждой задачи | core/src/model/api.ts, core/src/types.ts, core/src/orchestrator.ts, app/src/shared/ipc.ts |
| Единственная точка внешних действий | core/src/services/git-actions.ts, core/src/services/pr.ts, core/src/stages/finish.ts |
| Провайдеры | core/src/forge.ts, core/src/github.ts, core/src/gitlab.ts, новые адаптеры задач 5–6 |

Команды PowerShell из корня подготовленной рабочей копии. На ненулевом коде остановиться, кроме ожидаемого красного теста.

```powershell
function C { npx --no-install tsx --test @args }
function E { npm run test:e2e -w @purpleflow/app -- @args }
function Inspect {
  git status --short
  git diff --check
  git diff
  git diff --cached --check
  git diff --cached
}
```

Перед интерфейсными проверками выполнить `npm run build:core` и `npm run build -w @purpleflow/app`. Для каждого кандидата обязательны `npm run check` и соответствующие E2E. Не запускать набор живых подключений без конкретной авторизации.

---

### Task 1. Создание и явное подключение

Изменить публичные методы, `core/src/git.ts`, `core/src/kernel.ts`, `core/src/model/project.ts`, `core/src/services/projects.ts`, `app/src/renderer/src/screens/projects/common.tsx`, `app/src/renderer/src/screens/projects/Overview.tsx`.
Создать `core/src/services/project-members.ts`, `core/src/project-members.test.ts`, `app/e2e/project-members.spec.ts`.

Результат для последующих задач и GUI

```ts
type Member = { repoId: string; root: string; commonDir: string; identity: string }
type Members = { projectId: string; version: number; members: Member[] }
type NewProject = { parent: string; name: string; direction: string }
interface ProjectRegistry {
  createProject(input: NewProject): Promise<Members>
  attachProject(root: string): Promise<Members>
  changeMembers(projectId: string, version: number, roots: string[]): Promise<Members>
  getMembers(projectId: string): Promise<Members>
}
```

- [ ] Создать временный родитель и изолированный Git config с тестовым автором. В тесте registry — новый реестр на временном dataDir, input — направление code, имя «Пример».

```ts
const first = await registry.createProject(input)
await assert.rejects(registry.createProject(input), /exists|существует/i)
const root = first.members[0].root
const files = execFileSync('git', ['ls-tree','-r','--name-only','HEAD'], { cwd: root, encoding: 'utf8' })
assert.deepEqual(files.trim().split(/\r?\n/).sort(), ['.gitignore','.harness/project.json'])
```

- [ ] `C core/src/project-members.test.ts` должен обнаружить отсутствующий реестр.
- [ ] Выделить безопасный режим Git.initRepo с конкретным списком индексируемых файлов. Не использовать существующий коммит всего каталога. Проверять имя, направление, родителя, идентичность автора, контролировать конфиг Git и повторно проверять идентичность каталога перед записью.
- [ ] Подключение сверяет realPath, git-common-dir, идентификатор объекта файловой системы и HEAD. Сохранять версию сравнением под блокировкой. При отсутствии надёжной идентичности требовать перепривязку. Связать реестр с существующим списком проектов.
- [ ] Проверить отказ без автора, внутри Git, на `..`, зарезервированном имени, повторном Git через другую worktree и устаревшей версии. В GUI создать проект и подключить второй с грязным индексом. После рестарта оба HEAD и индекс второго неизменны.
- [ ] Зелёные `C core/src/project-members.test.ts core/src/git.test.ts`, `E project-members.spec.ts multirepo.spec.ts`. Inspect, `git commit -m "feat(projects): create isolated projects and register explicit members"`.

### Task 2. Набор SHA, права этапов и выдача копий

Изменить `core/src/services/repos.ts`, `core/src/git.ts`, `core/src/services/projects.ts`, `core/src/kernel.ts`, `app/src/renderer/src/screens/projects/Overview.tsx` и публичные методы.
Создать `core/src/model/snapshot.ts`, `core/src/services/snapshots.ts`, `core/src/snapshots.test.ts`.

Вход — Members из задачи 1. Выход для задачи 3

```ts
type Pins = Readonly<Record<string,string>>
type Grants = Readonly<Record<string,'read'|'write'>>
type Lease = { executionId:string; repoId:string; path:string; branch:string|null; base:string }
type Binding = {
  projectId:string; runId:string; stageId:string; executionId:string
  memberVersion:number; accessVersion:number; pins:Pins; grants:Grants
}
interface Snapshots {
  pin(runId:string, refs:Record<string,string>):Promise<Pins>
  allocate(executionId:string):Promise<Lease[]>
  seal(executionId:string):Promise<Pins>
}
```

- [ ] Добавить тест `pinKey(pins: Pins): string` и проверку ошибки при сокращённой ревизии.

```ts
const a = 'a'.repeat(40), b = 'b'.repeat(40)
assert.equal(pinKey({api:a, ui:b}), pinKey({ui:b, api:a}))
assert.notEqual(pinKey({api:a, ui:b}), pinKey({api:b, ui:a}))
assert.throws(() => pinKey({api:'abcdef'}))
```

- [ ] `C core/src/snapshots.test.ts` должен показать отсутствие pinKey.
- [ ] До сборки карты сверять ожидаемые ID и полные commit OID формата Git участника. Для хеша после проверки использовать следующую канонизацию.

```ts
const entries = Object.keys(pins).sort().map(id => [id, pins[id]])
return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
```

- [ ] Выделить переиспользуемое создание одной worktree из addRepoWorktrees. Использовать имя ветки по уникальному executionId для записи, detached для чтения. Сохранить аренду до создания. Для seal загрузить аренды из журнала, проверить ancestry, чистоту, запрет изменения read, дополнить неизменёнными SHA.
- [ ] Применить права до repoSlots, relatedBlock, diff и выдачи файлов. GUI показывает зарегистрированные корни и явные права. Два агента одновременно получают разные пути, третий участник без прав отсутствует. Прервать после первой аренды, восстановить без повторного создания и удаления чужих файлов.
- [ ] `C core/src/snapshots.test.ts core/src/workspace.test.ts core/src/git.test.ts` и `E multirepo.spec.ts`. Inspect, `git commit -m "feat(projects): lease scoped worktrees for pinned members"`.

#### Исправление задач 1–2 после ревью d9677e9, цикл 2/6

Snapshots — внутренний интерфейс ядра. В задаче 3 планировщик создаёт Binding по принятому графу. В локальных тестах задач 1–2 эту роль выполняет доверенная фикстура. В публичных методах убрать прямые pinProject, allocateProject и sealProject без проверенного контекста. Идентификатор сам по себе не удостоверяет вызывающего.

- [ ] В `core/src/services/project-members.ts` и `core/src/model/project.ts` ввести отдельную версию прав. В `core/src/services/snapshots.ts` проверять по реестру без Git-чтений полномочия координатора на pin и этапа на каждую аренду. Проверку актуальности версии сериализовать с изменением доступа. Перед обходом repoSlots, relatedBlock и diff фильтровать участников, включая основной. Для отсутствующих прав, read вместо write и отозванного допуска проверить ноль операций с недоступными каталогами.
- [ ] В `core/src/model/snapshot.ts` закрепить Binding и идентичность участников в журнале исполнения. При регистрации повторного executionId сравнивать все поля и отсортированные пары обеих карт. В `core/src/snapshots.test.ts` проверить добавление B/write, удаление A, замену B на вымышленный SHA, смену этапа и версии после рестарта. Все изменения отклоняются. Идентичный повтор возвращает те же проверенные аренды. Seal берёт полный набор только из журнала.
- [ ] Перед seal проверить актуальные версии, принадлежность worktree и её физическую идентичность, commonDir и точный symbolic-ref HEAD. Проверить отказ после переключения write в detached, read на ветку либо write на другой ref при неизменном SHA. Ошибку чтения ref отличать от detached. Сохранить проверки ancestry, чистоты и отсутствия изменений read.
- [ ] В `core/src/services/project-members.ts` под одной блокировкой применять общую проверку root, commonDir и вложения для attachProject и changeMembers. В `core/src/project-members.test.ts` проверить вложение в обе стороны между двумя проектами и неизменность реестра при отказе.
- [ ] Там же создать проект с отдельным пустым шаблоном и каталогом хуков. Сначала получить реальную идентичность автора, для init/add/commit исключить сторонние настройки и влияющие на цель Git-переменные. Сверить идентичность каталога до каждого изменения. Подставить через временный config и окружение шаблон с безвредным маркером. Проверить отсутствие маркера и ровно два файла первого коммита.
- [ ] Выполнить C и E задач 1–2, Inspect и отдельные коммиты исправлений. Sol воспроизвёл пустой cfg.testCommand в `app/e2e/multirepo.spec.ts` на базе `4c3fee4`. Указать этот исход отдельно, не ослаблять утверждение теста и не записывать его в пройденные.

#### Продолжение задач 1–2 на 00005a0, цикл 3/6

Основание — три наблюдения в записи оркестратора за цикл 2. Сессия Sol прервана до итогового отчёта. Независимая приёмка остаётся открытой.

- [ ] В `core/src/services/snapshots.ts` после проверки полномочий и версий выполнять bind в контексте координатора по всем ключам pins. Через `git rev-parse --verify <oid>^{commit}` подтвердить точное совпадение полного OID с учётом формата репозитория. Не принимать ранее записанный непроверенный набор автоматически. В `core/src/snapshots.test.ts` проверить пару для B без grants. Реальный commit сохраняется в результате, несуществующий OID той же длины отклоняется до выдачи. Покрыть 40 и 64 символа, если установленный Git поддерживает оба формата. После bind проверить отсутствие чтений B этапом.
- [ ] В `core/src/model/snapshot.ts` и журнале сервиса отделить резерв от готовой аренды с физическим ID каталога. После создания сохранить ID до передачи пути. При повторной выдаче и seal сверять ID до Git-чтений. В тестовой папке переместить исходную копию и поставить на старый путь копию с прежним .git. После перезапуска оба обращения должны отказать. Неподменённая аренда проходит. При сбое между созданием и записью ID не присваивать существующий каталог автоматически.
- [ ] В проверке аренды использовать `git symbolic-ref --quiet HEAD` без сокращения имени. Для write сравнить полный refs/heads/… с ожидаемым. Для read подтвердить detached и действительный HEAD. При том же OID проверить обычную ветку, одноимённый refs/remotes/…, переименование и detached. Выполнить C и E задач 1–2, зафиксировать исходы и передать новый SHA на независимое ревью в рамках прежней части.

#### Продолжение задач 1–2 на 89f7b3c, цикл 4/6

В дополнении Sol воспроизвёл отказ повторной выдачи до первого seal после чистого коммита исполнителя. Отказ после seal сам по себе дефектом не считается.

- [ ] В `core/src/snapshots.test.ts` выдать A/write, сохранить B без прав этапа. Сделать чистый коммит A, открыть новый SnapshotsService, до seal потребовать те же описания аренд и исходные базы. Первый seal возвращает новый A и исходный B. Повтор bind с изменённым pin отклоняется. Для HEAD вне истории базы, другого ref, отозванных прав или изменённого read повторная выдача запрещена.
- [ ] В `core/src/services/snapshots.ts` различать подготовку, активный набор и закрытый набор с SHA кандидата. Читать актуальную запись внутри существующей блокировки полномочий. При подготовке создавать только доказанно не созданные копии. Записать готовность после проверки полного набора на базе. Для активного повтора и seal использовать общую проверку состояния копий без изменения исходных pins. Не восстанавливать отсутствующую активную копию заново.
- [ ] Проверить сбой создания второй копии. Повтор сохраняет первую и завершает создание второй. Продвинувшийся HEAD до готовности набора или каталог без записанной идентичности требует сверки. Неполный набор нельзя закрыть. Старую запись с неопределённым состоянием автоматически не активировать.
- [ ] Атомарно сохранить результат seal в журнале под той же блокировкой. После перезапуска проверить запрет allocate с коммитом и без него, неизменность повторного seal, отказ при расхождении и отсутствие успешного ответа при сбое записи. Конкурирующий allocate после фиксации seal не возвращает путь. Выполнить C и E задач 1–2 и передать SHA на независимые проверки прежней части.

#### Продолжение задач 1–2 на 11aeb96, цикл 5/6

Независимый аудит Astra выявил, что два проекта принимают одинаковый executionId. Последующие allocate и seal находят первую запись и возвращают чужие аренды и SHA.

- [ ] В `core/src/services/snapshots.ts` при чтении всего журнала проверять уникальность нормализованных executionId до выбора записи. Любой дубль требует сверки без автоматического удаления, выбора первой строки или перезаписи файла. В обоих поисках bind под существующими блокировками полномочий и журнала использовать только executionId. Первый поиск выполнить до проверки файловой системы участников и Git, второй — перед добавлением записи. Другой projectId отклонить без раскрытия чужих данных. Для того же проекта сохранить сравнение всей привязки и проверку текущих прав.
- [ ] В `core/src/snapshots.test.ts` создать два независимых проекта, один SHA-1 и второй SHA-256 при поддержке Git. Разные ID дают каждому только собственные пути и SHA. Один ID допускает ровно одну привязку, в том числе при конкурентных запросах из двух сервисов. Для проигравшего проверить отсутствие чтений каталогов, вызовов Git и выдачи путей. Повторить при частичном создании, после рестарта и после seal. Проверить идентичный повтор, изменённый pin и отзыв прав в исходном проекте.
- [ ] Загрузить ранее записанный журнал с двумя по отдельности корректными привязками на один ID. В обоих порядках записей bind, allocate и seal должны отказать без изменения файла и копий. Прогнать C и E задач 1–2, передать новый SHA на независимые проверки. Это пятый цикл тех же задач. Настоящий запуск агентного этапа задачей 3 ещё не подтверждён.

#### Заключительное исправление задач 1–2 на fa90c7b, цикл 6/6

После локальных PASS Sol и Astra визуальная проверка Terra выявила контраст заголовков около 1,91:1, неоднозначные кнопки удаления, высоту полей 19 px и обрезанный край таблицы в узком окне. Исправление относится к прежним задачам P1. Изменять только `app/src/renderer/src/screens/projects/ProjectRegistryPanel.tsx`, `app/src/renderer/src/styles/projects.css` и `app/e2e/project-members.spec.ts`. Сохранить оформление Unslop и действующие обработчики операций.

- [ ] В Electron использовать временные профиль, HOME, USERPROFILE, APPDATA, CODEX_HOME и XDG_CONFIG_HOME только для тестового процесса. Подготовить три локальных участника с длинными путями. Проверить точные доступные имена кнопок «Удалить участника» с полным корнем и всех 18 полей прав. Для текста заголовков вычислить контраст по относительной яркости цветов getComputedStyle с учётом фона предков. Требовать ≥ 4,5:1. Выполнить `E project-members.spec.ts` до изменения.
- [ ] Заменить цвет заголовков на читаемый токен темы. Указать роль columnheader и обеспечить перенос длинного имени. Добавить корень в доступное имя кнопки удаления и сохранить видимую связь с путём. Для нативных полей выбора использовать плотность существующих форм, видимый фокус и высоту не менее 32 CSS px. Проверить высоту полей в Electron. Не менять названия и значения прав.
- [ ] Вынести таблицу в отдельную именованную область с tabindex=0, заметной полосой либо указанием прокрутки при переполнении. При 900 × 900 и 1440 × 1000 проверить отсутствие горизонтального переполнения документа и панели. На узком окне перейти Tab в область, стрелкой прокрутить её, добраться до последнего поля и проверить видимость кнопки сохранения. Подтвердить сохранение прав и отказ при устаревшей версии.
- [ ] Повторить E, сборку, `npm run check` и Inspect. Проверить `git diff --name-only fa90c7b HEAD` и `git diff --exit-code fa90c7b HEAD -- core app/src/shared app/src/main`. На том же SHA провести независимые ревью, аудит и повтор Terra в обоих размерах. До их успеха часть не интегрировать. После отказа остановить исправления и передать решение владельцу. Отдельного нового лимита для интерфейса нет.

### Task 3. Исполняемый граф разработки

Изменить публичные методы, `core/src/model/harness.ts`, `core/src/harness.ts`, `core/src/harness-graph.ts`, `scripts/harness-run.ts`, `app/src/renderer/src/screens/harness/draft.ts`, `app/src/renderer/src/screens/harness/HarnessScreen.tsx`, `app/src/renderer/src/screens/harness/RunDetails.tsx`.
Создать `core/src/code-workflow.ts`, `core/src/code-workflow.test.ts`, `app/e2e/code-workflow.spec.ts`.

Вход — Snapshots, узлы/рёбра P2a, удостоверенная сессия P4. Расширить union HarnessWorkflow без смены смысла v1/v2.

```ts
type Quality = { review:boolean; audit:boolean; visual:boolean }
type CodeContext = {
  projectId:string; partId:string; specVersion:string; configHash:string
  cycle:number; base:Pins; candidate?:Pins
}
type CodeReceipt = Omit<HarnessEvidence,'sha'> & {
  executionId:string; pins:Pins; criteria:string[]
}
type CodeGraph = Omit<HarnessGraph,'version'|'stages'> & {
  version:3; kind:'code'; quality:Quality; stages:HarnessStage[]
  grants:Record<string,Grants>
}
type CodeInput = {
  projectId:string; partId:string; request:string
  refs:Record<string,string>; workflow:CodeGraph
}
interface CodeApi {
  beginCodeRun(input:CodeInput):Promise<string>
  getCodeContext(runId:string):Promise<CodeContext>
}
```

- [ ] В тесте проверить `requiredRoles(q: Quality, harness: boolean): HarnessRole[]`. Параметр harness берётся только из доверенных данных владельца.

```ts
const q = {review:false, audit:true, visual:false}
assert.deepEqual(requiredRoles(q,false), ['planner','executor','checks','auditor'])
assert.throws(() => requiredRoles(q,true))
```

- [ ] `C core/src/code-workflow.test.ts` красный до появления контракта.
- [ ] Скомпилировать обязательные слои по спецификации. Проверить достижимость и обязательный порядок всех узлов, отклонить обходы по fail, второй executor, пустые проверки и неизвестную по силе пару. Сохранить исходный граф и причины skipped отдельно от активных рёбер.
- [ ] Расширить frontier и выдачу P2a фазами базы и кандидата. Для каждой выдачи сохранить CodeContext и критерии в журнале. Внешние отчёты v1 не повышать до подтверждённой сессии P4. Для CI предусмотреть узел checks с типизированной ссылкой на зарегистрированный адаптер P3.
- [ ] В HarnessService сохранить ранний runId. В схеме истории выделить вариант с CodeContext вместо скалярного SHA. Внутренний приём CodeReceipt связать с аутентифицированной сессией адаптера и записью выдачи. В recordHarnessEvidence отклонять v3. Сохранить обязательность параметров v1/v2 и прежний формат истории.
- [ ] В журнале P5 добавить `reserveCycle(projectId:string, partId:string, executionId:string): Promise<number>`. Сравнение счётчика и выдача атомарны. По запросу Astra или оркестратора ядро регистрирует часть по поручению владельца и пункту утверждённой декомпозиции, сохраняя её версию. Для продолжений и производных задач ядро использует исходный partId при резервировании цикла. При неуспехе записать замечания и запросить следующий цикл через тот же механизм.
- [ ] В GUI добавить участники, профили, независимые флаги, просмотр графа до старта и причины пропусков. Новые пресеты используют gpt-6-luna, gpt-6.1-sol, gpt-6.2-astra и gpt-6.1-terra. Импорт и CLI проходят ту же политику проекта.
- [ ] Проверить четыре сочетания флагов, смену SHA только второго repo, подмену sessionId, старый executionId, конкурентную выдачу шестого и запрет седьмого после переименования, смены ветки, runId и рестарта. Проверить создание двух разных частей оркестратором без повторного согласования и отказ выделить новый лимит производной задаче после исчерпания исходного. Новое независимое поручение на исчерпанную часть допускается только по решению владельца. Фикстуры v1/v2 и RunFile читаются без изменения байтов.
- [ ] В контрольном процессе P4 подтвердить отказ чтения чужого участника и записи в read-only, .git и вне копии. При невозможности изоляции проверить blocked и оставить живую приёмку открытой.
- [ ] `C core/src/code-workflow.test.ts core/src/harness.test.ts core/src/pipeline.test.ts`, `E code-workflow.spec.ts harness-workflow.spec.ts`. Inspect, `git commit -m "feat(harness): enforce code gates and persistent part budgets on graphs"`.

### Task 4. Проверка прав и восстановление действий

Изменить публичные методы, `core/src/kernel.ts`, `core/src/services/pr.ts`, `core/src/stages/finish.ts`, `app/src/renderer/src/screens/projects/common.tsx`, `app/src/renderer/src/screens/projects/Overview.tsx` и `app/src/renderer/src/screens/harness/RunDetails.tsx`.
Создать `core/src/model/git-actions.ts`, `core/src/services/git-actions.ts`, `core/src/git-actions.test.ts`, `app/e2e/git-actions.spec.ts`.

Вход — зафиксированный кандидат задачи 3 или проверенный одиночный/составной снимок старого RunFile. Результат

```ts
type Action = 'push'|'pr'|'startCI'|'merge'
type Mode = 'forbidden'|'ask'|'automatic'
type Rule = {mode:Mode; scopes:string[]}
type Decision = 'deny'|'wait'|'allow'
type GitIntent = {
  projectId:string; runId:string; repoId:string; pins:Pins; action:Action
  scope:string; payloadHash:string; policyVersion:number
}
type Policy = {version:number; rules:Partial<Record<Action,Rule>>}
interface PolicyApi {
  getGitPolicy(projectId:string,repoId:string):Promise<Policy>
  saveGitPolicy(projectId:string,repoId:string,policy:Policy):Promise<Policy>
  decideGitAction(actionId:string,digest:string,approved:boolean):Promise<void>
}
```

- [ ] Написать матрицу `decide(rule: Rule | undefined, scope:string): Decision`.

```ts
assert.equal(decide(undefined,'x'),'wait')
assert.equal(decide({mode:'automatic', scopes:['y']},'x'),'deny')
assert.equal(decide({mode:'automatic', scopes:['x']},'x'),'allow')
assert.equal(decide({mode:'forbidden', scopes:['x']},'x'),'deny')
```

- [ ] `C core/src/git-actions.test.ts` красный до появления политики.
- [ ] Scope вычислять в ядре канонизацией полей P8. Payload и его хеш собирать из проверенного состояния. Nonce/ID действия хранить в P5. В GUI при создании и в настройках показать четыре режима и явные ref. Для фонового Ask сохранять ожидание. Подтверждение доступно только владельцу.
- [ ] Проверить происхождение IPC для изменения политики и решения. Сравнивать версию с сохранённой под блокировкой. Устаревший digest или повтор расходования отклонять. После проверки схемы, точной цели и текущего доступа вычислять решение.

```ts
if (!rule) return 'wait'
if (rule.mode === 'forbidden') return 'deny'
if (rule.mode === 'ask' && !rule.scopes.length) return 'wait'
if (!rule.scopes.includes(scope)) return 'deny'
return rule.mode === 'automatic' ? 'allow' : 'wait'
```

- [ ] В `requestAction(intent:GitIntent):Promise<string>` возвращать ID записи P5. Сверять версию и состояние в момент исполнения. Разделить push и создание PR во всех ветках openPr и finish. Применить проверку к mergePrOf и локальному merge с отдельной локальной областью. Прямые вызовы провайдеров до задач 5–6 блокировать при отсутствии нужных гарантий.
- [ ] На тестовом транспорте проверить все 12 сочетаний, отсутствие отправки до ответа, смену push URL, SHA, текста или правила после Ask. После двух подтверждений одна отправка. После падения в sending только сверка. Во втором repo отказ не повторяет первый merge.
- [ ] `C core/src/git-actions.test.ts core/src/pr.test.ts core/src/pipeline.test.ts`, `E git-actions.spec.ts`. Inspect, `git commit -m "feat(git): authorize and journal each scoped action independently"`.

### Task 5. GitHub и Actions

Изменить `core/src/forge.ts`, `core/src/github.ts`, `core/src/services/git-actions.ts`, `core/src/services/pr.ts`, `core/src/code-workflow.ts`, `app/src/renderer/src/screens/harness/RunDetails.tsx`.
Создать `core/src/model/ci.ts`, `core/src/github-actions.ts`, `core/src/github-actions.test.ts`. Расширить `core/src/github.test.ts` и `app/e2e/git-actions.spec.ts`.

Вход — разрешённый GitIntent и сохранённые данные действия. Адаптеры P3 реализуют сообщения следующего контракта.

```ts
type CiRef = {repoId:string; remoteId:string; sha:string; workflow:string; id:string; attempt:number}
type CiResult = {ref:CiRef; state:'pending'|'running'|'passed'|'failed'|'unknown'; url:string}
interface CI {
  ready(intent:GitIntent):Promise<string|null>
  start(actionId:string):Promise<CiRef|null>
  reconcile(actionId:string):Promise<CiRef|null>
  read(ref:CiRef):Promise<CiResult>
}
```

- [ ] Проверить `confirms(expected:CiRef, result:CiResult):boolean` на одном успешном ответе и изменении каждого поля.

```ts
const ref = {repoId:'a',remoteId:'github.com/1',sha:'a'.repeat(40),workflow:'ci',id:'2',attempt:1}
assert.equal(confirms(ref,{ref,state:'passed',url:''}),true)
assert.equal(confirms(ref,{ref:{...ref,attempt:2},state:'passed',url:''}),false)
```

- [ ] `C core/src/github-actions.test.ts` красный до появления CI.
- [ ] В Forge добавить чтение фактических refs/OID PR и защищённую доставку с ожидаемыми head/base. Заменить pushBranch на публикацию OID в единственный проверенный ref. Исключить побочные публикации gh и переход на другой хост. При невозможности серверной защиты показать причину блокировки.
- [ ] Реализовать Actions через существующий процессный транспорт. Перед кодированием сверить официальную документацию версии API и CLI. При отсутствии возвращённого ID использовать заранее согласованный уникальный ключ в workflow и точную сверку. Несколько совпадений, потеря ключа или несовпадение SHA оставляют unknown. Только успешное завершение нужной попытки закрывает узел.
- [ ] Вызовы проходят через P3/P5. Зарегистрировать второй тестовый CI из теста без изменений ядра. Показать ID, ссылку, попытку, фактический SHA, причину блокировки и способ восстановить вход. Проверить отменённый, skipped, истёкший и чужой результат.
- [ ] `C core/src/github-actions.test.ts core/src/github.test.ts core/src/forge.test.ts core/src/pr.test.ts`, `E git-actions.spec.ts`. Inspect, `git commit -m "feat(github): bind Actions and PR receipts to approved revisions"`.
- [ ] Отдельно провести живую приёмку GitHub по таблице спеки после разрешения владельца. Сохранить обезличенные свидетельства и версии в отчёте части. До этого отметка «проверено локально».

### Task 6. GitLab и совместная доставка

Изменить `core/src/gitlab.ts`, `core/src/gitlab.test.ts`, `app/e2e/git-actions.spec.ts`.
Создать `core/src/gitlab-ci.ts`, `core/src/gitlab-ci.test.ts`. Дополнить `docs/specs/project-integrations.md` матрицей реально проверенных версий.

Вход — Forge, CI и журнал задач 4–5. Выход — тот же CiResult, MR с проверенными source/target и pipeline ID.

- [ ] Написать отрицательный тест для `pipelineState(status:string):CiResult['state']`.

```ts
assert.equal(pipelineState('success'),'passed')
for (const s of ['manual','skipped','canceled','unknown','failed']) {
  assert.notEqual(pipelineState(s),'passed')
}
```

- [ ] `C core/src/gitlab-ci.test.ts` красный до появления адаптера.
- [ ] Для согласованной версии сверить официальные контракты GitLab. Привязать glab к явному хосту, проекту, MR IID и источнику. Сохранять pipeline ID и фактический SHA. Если API не даёт номера попытки, фиксировать идентичность набора job ID и инвалидировать результат при замене.
- [ ] Проверить совпадающий IID на двух хостах, вложенную группу, merged-results pipeline, отозванный вход и смещение target. Смешанный прогон показывает успех первого repo и блокировку второго после рестарта без повторного вызова первого.
- [ ] `C core/src/gitlab-ci.test.ts core/src/gitlab.test.ts core/src/forge.test.ts core/src/git-actions.test.ts`, `E git-actions.spec.ts code-workflow.spec.ts multirepo.spec.ts`. Inspect, `git commit -m "feat(gitlab): verify MR and pipeline identity per project"`.
- [ ] После живой приёмки GitHub провести отдельную разрешённую приёмку GitLab. В матрице указать хост, версии, операции, ограничения, ссылки на свидетельства. Без выбранного хоста или входа записать блокер. Inspect, `git commit -m "docs: record verified forge support and outstanding acceptance gates"`.

## Итоговая сверка

ACCEPT-01 проверяют задачи 1–3, ACCEPT-07 — 2–3, ACCEPT-08 — 4–6. Собрать интеграционный кандидат, выполнить `npm run check`, сборку и перечисленные E2E на нём. Сверить вердикты независимых ролей и живые свидетельства с этим кандидатом. При изменении SHA повторить затронутые проверки и независимую приёмку.
