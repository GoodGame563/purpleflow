# Проекты и Git-интеграции Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** провести кодовый сценарий на одном или нескольких Git-участниках и доставить проверенные ревизии с отдельным разрешением каждого действия.

**Architecture:** Kernel и Orchestrator предоставляют реестр и сервисы Git. HarnessService использует граф P2a, профили P4 и журнал P5. Forge и адаптеры CI P3 обслуживают один контракт удалённых действий.

**Tech Stack:** TypeScript, Node, Git, Electron, React, node:test, Playwright, gh, glab.

**Spec:** [project-integrations.md](../../specs/project-integrations.md), [workflow-graph.md](../../specs/workflow-graph.md), [development-process.md](../../specs/development-process.md).

## Global Constraints

- Прочитать AGENTS.md и спецификации. Исходная база подготовки `96bdd24` ещё не содержит runtime P2a. Сверить пути с принятой веткой перед работой.
- Текущий процесс проекта определяет исполнителей и контроль даже при отсутствии вспомогательных навыков. Luna 6 пишет в отдельной ветке/worktree, Sol 6.1 рецензирует, Terra 6.1 проверяет интерфейс, Astra 6.2 независимо аудирует тот же SHA. На часть максимум шесть циклов, включая первый.
- Задачи 1–2 дают локальную основу P1. Задача 3 требует принятых P2a, P4, P5. Задача 4 использует P5 также для старых путей. Рабочие пути задач 5–6 требуют P3. Автономная часть 5а проверяет только данные и доступна до интеграции зависимостей. Не подменять отсутствующие зависимости параллельными реализациями.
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

#### Граница исполнения на 03.12.2026

Точки входа проверены на общей базе `8c37ad591c51abffccaa762a5af885d2fab459cb` (код `41616851dce8759ca1a915ed4a3b3c7598f8aabf`). Область P8 определяется [локальным контрактом](../../specs/project-integrations.md#контракт-ci-и-восстановление-p8-от-03122026), CODE-01/02, ADAPT-02/03, AUTO-02 и ACCEPT-08. В таблице — зависимости исполнения по задачам. Перед выдачей записать фактический базовый SHA и проверить наличие принятых зависимостей.

| Когда | Что уже можно проверить | Условие следующего шага |
| --- | --- | --- |
| Немедленно, задача 5а | Чистые модели результата/корреляции GitHub, разбор ответов, политики и состояния как тестовые векторы. Только локальные данные, без транспорта, CLI, GUI, Kernel и привязки к графу | Отдельный source SHA, целевые тесты, Sol и независимая Astra. Следующие строки остаются открытыми |
| Общее исполнение, задачи 4 и 5б | Реестр участников и seal P1, контекст P7, сохранённые решения P5 и журналы P3/P5 | P1 `fa90c7b` принят в исходной ветке, отсутствует в общей. Предыдущий выборочный перенос отклонён и остановлен. P3 service `1d8c5f4` принят в исходной ветке, общая офлайн-сборка `14c36cb` заморожена. Повторный перенос, временный реестр или самостоятельный журнал в P8 сюда не входят |
| Внешний процесс, адаптерный пакет и фон | Транспорт в составе принятого P3 host, проверенная изоляция при выдаче агенту, принятый scheduler/executor P5/P6 | Windows Task A6 `6c7cf18` получила Astra FAIL 6/6. Седьмой цикл требует решения владельца. Перед запуском локального процесса нужны установленный owner и принятая привязка StopRef к исполнению. После остановки подтвердить завершение дерева, включая потомка с закрытым stdio. При отсутствии owner отказ до резервирования/старта и внешнего эффекта. Результат удалённого CI живёт независимо от локального процесса |
| GUI и рабочий контур, задачи 5в и 6 | Только после предыдущих интеграций; P1 UI остановлен на 6/6, требуется отдельно принятая общая поверхность проекта | Отдельные свидетельства расширяемости, реального GitHub+Actions, реального GitLab и Terra на точной ревизии. Готовность ACCEPT-08 требует все соответствующие проверки |

#### Проверенные точки входа общей базы

- `core/src/forge.ts` (`resolveForge`, `forgeOfRun`, интерфейс `Forge`) определяет провайдера и обслуживает PR/MR. `core/src/github.ts` (`prReadiness`, `pushBranch`, `prStatus`, `mergePr`) и `core/src/gitlab.ts` (`mrReadiness`, `parsePages`, `mrStatus`, `mrMerge`) оставить источниками отображения PR. Сейчас rollup считает skipped/neutral успешными, а для GitLab отображаются manual/skipped. Для обязательного CI требуется отдельный результат конкретной попытки.
- `core/src/services/pr.ts` (`openPr`, внутренний `openRepoPrs`, `mergePrOf`, `getPrStatus`) и `core/src/stages/finish.ts` (`stageFinish`, push после раунда) содержат прямые внешние действия. Старый `getPrStatus` записывает факт merge, в том числе пустой commit. Для выдачи свидетельства доставки потребовать проверенный фактический SHA. Локальный `merge` имеет отдельную область. Перечислить вызовы и проверить их через обычные входы после подключения посредника.
- `core/src/model/api.ts`, `core/src/orchestrator.ts` (`dispatch`, `startHarnessRun`, `getPrStatus`) и `app/src/shared/ipc.ts` — поверхность API и allowlist. `core/src/model/harness.ts`, `core/src/harness-graph.ts` (`compileGraph`, `frontier`) и `core/src/harness.ts` обслуживают v1/v2. `core/src/code-workflow.ts` из предыдущего проектирования остаётся предлагаемым модулем P7. Ввод CI через принятый P7 не должен ослабить checks-only v2.
- Только в исходном P3: `core/src/model/adapters.ts` (методы транспорта `preflight/execute/status`, сервисные `submit/get/decide/reconcile/retry/stop`), `core/src/adapters/service.ts` и `journal.ts`. При интеграции сопоставить операции CI с этим протоколом. Retry сверки после сбоя, доменный rerun провайдера и локальный stop — три разных действия.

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
- [ ] Scope вычислять в ядре канонизацией полей P8. Payload и его хеш собирать из проверенного состояния. Nonce/ID действия хранить в P5. Для каждого из четырёх действий показать три режима и область ref в мастере создания и настройках. Для фонового Ask сохранять ожидание. Подтверждение доступно только владельцу.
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

#### 5а. Локальный контракт и проверка свидетельства

Предлагаемые файлы первого кандидата — `core/src/model/ci.ts` (внутренний контракт), `core/src/github-actions.ts` (чистые функции разбора документированных полей), `core/src/github-actions.test.ts`. Область первых изменений ограничена этими файлами. Тестовые объекты передаются как данные. Запуск программ, сеть, P1/P3, экспорт из публичного API и изменение обработчиков v1/v2 для этого кандидата не требуются.

Входы будущего порта ниже разделяют внутреннюю привязку и проекцию, видимую провайдеру. `attempt` — непрозрачный идентификатор попытки провайдера. В GitHub это точный десятичный `run_attempt`. `receipt` из ответа на start ещё не содержит проверенного результата. Внешние JSON-значения проходят проверку типов и безопасного представления числовых ID до преобразования в строки.

```ts
type CiTarget = Readonly<{
  provider: string; host: string; remoteProjectId: string; workflowId: string
  ref: string; sha: string; event: string
}>
type CiRequest = Readonly<{ target: CiTarget; key: string; inputs: Readonly<Record<string, string | boolean | number>> }>
type CiRun = Readonly<{ target: CiTarget; id: string; attempt: string }>
type CiLookup = { kind: 'receipt'; id: string } | { kind: 'rejected' | 'unknown'; reason: string }
type CiState = 'queued' | 'running' | 'passed' | 'failed' | 'canceled' | 'unknown'
type CiResult = Readonly<{ run: CiRun; state: CiState; testedSha: string; passedJobs: readonly string[]; complete: boolean }>
type CiAvailability = { target: CiTarget; apiVersion: string; adapterVersion: string; available: boolean;
  start: boolean; retry: boolean; cancel: boolean; writePermission: 'verified' | 'denied' | 'unknown'; reason?: string }
interface CI {
  availability(target: CiTarget): Promise<CiAvailability>
  start(request: CiRequest): Promise<CiLookup>
  reconcile(request: CiRequest): Promise<CiLookup>
  status(run: CiRun): Promise<CiState>
  result(run: CiRun): Promise<CiResult>
  retry?(run: CiRun, actionKey: string): Promise<CiLookup>
  cancel?(run: CiRun, actionKey: string): Promise<CiLookup>
}
```

В 5а сначала проверить поля исходного JSON, сопоставить их с ожидаемыми и только потом построить `CiRun`. Для `ref` использовать подтверждённый тип branch/tag и имя из доверенных сведений о dispatch; при неоднозначности не принимать. `testedSha` и признак полноты берутся из проверенного свидетельства checkout и завершённого обхода всех страниц. Подстановка поля из запроса вместо отсутствующего факта запрещена. Источники свидетельства в 5а — локальные тестовые объекты с явным происхождением. Проверка доверия в обычном исполнении остаётся в 5б. Набор обязательных работ и артефактов координатор закрепляет до запуска. Ссылку/ID на артефакт сверяет с run/attempt, а его содержимое и digest — с критерием. Одинаковое имя от другого запуска не годится.

```ts
const sha = 'a'.repeat(40)
const target = { provider: 'github', host: 'github.com', remoteProjectId: '17',
  workflowId: '61', ref: 'refs/tags/check-a', sha, event: 'workflow_dispatch' }
const run = { target, id: '200', attempt: '1' }
const result: CiResult = { run, testedSha: sha, state: 'passed', complete: true, passedJobs: ['unit'] }
assert.equal(confirms(run, ['unit'], result), true)
assert.equal(confirms(run, ['lint'], result), false)
assert.equal(confirms(run, ['unit'], { ...result, run: { ...run, attempt: '2' } }), false)
```

- [ ] Сначала написать тест `confirms(expected: CiRun, required: readonly string[], actual: CiResult): boolean`. Вектор для требуемого job `unit`, SHA `'a'.repeat(40)`, remote project `17`, workflow `61`, run `200`, attempt `1`. Совпадение всех полей, `testedSha`, полного ответа и успеха обязательной работы даёт true. По одному менять host, remoteProjectId, provider, workflowId, event, ref, sha, id и attempt; каждое расхождение даёт false. Также false при пустом обязательном evidence, missing job, попытке 2 того же run, изменённом checkout SHA, `complete=false`, skipped/neutral/cancelled/timed_out и неизвестном conclusion.
- [ ] Для разбора GitHub сохранить отдельные фикстуры реальной формы: dispatch HTTP 200 с `workflow_run_id`, ответ GET run с `repository.id/workflow_id/id/run_attempt/event/head_sha`, отдельный список jobs для попытки. Пустой ответ после POST, 200 с неверным ID и 204 от несовместимой версии возвращают unknown. Проверить идентичные названия в fork, PR merge SHA, две попытки одного run, дублирующееся имя обязательного job и обрыв второй страницы. Ожидается доказательство только для однозначной полностью прочитанной попытки.
- [ ] Выполнить `C core/src/github-actions.test.ts` до и после реализации. Зафиксировать ожидаемый красный тест при отсутствии реализации и зелёный результат на кандидатном SHA. До коммита просмотреть diff, выполнить `npm run check`. Для существующих GitHub/GitLab PR-сводок сохранить поведение и запустить `C core/src/github.test.ts core/src/gitlab.test.ts core/src/forge.test.ts core/src/pr.test.ts`. Порог 5а — локальная валидация свидетельств GitHub. Производственный вызов и восстановление остаются в 5б.

#### Одна приёмка 5а на окончательном общем SHA

На 03.12.2026 исходный кандидат Luna `S=890c090131c44601fb884374051c5a85150d0d54` имеет одного родителя `B=1b95317e9922f3018aff6b40e175c2abf46b34ee`. Проверенная общая ветка в момент подготовки — `8f6db03e7f32bfddf8a5eb0a867f977437f78bd4`. Её merge-base с S равна B, в промежуточной истории изменялась только `docs/`. Всё дерево вне `docs/` совпадает с `41616851dce8759ca1a915ed4a3b3c7598f8aabf`. В `B..S` один коммит и ровно три добавления режима `100644`. В проверенной общей ветке эти пути отсутствуют.

| Путь | Полный Git blob в S |
| --- | --- |
| `core/src/github-actions.test.ts` | `1cf7f2c0739b12824d36a654a37363024b53bfea` |
| `core/src/github-actions.ts` | `e95e5d81f82f89b0b0212f9e1ba0daf87e24e3b1` |
| `core/src/model/ci.ts` | `1cba68dd7783b3c1b4489e4fbf4c346efbc51067` |

Журнал поставки фиксирует для S целевые 11 PASS / 40 platform SKIP / 0 FAIL, typecheck, lint, format и core build. Git подтверждает родителя, файлы и blobs. Числа тестов взяты из отчёта, полный check/build и независимые вердикты для 5а ещё ожидаются. [Запись поставки](../../reports/full-delivery-progress.md)

1. **До GO** корень продолжает принимать другие изменения. Когда свободен слот полного прогона и Luna готова, оркестратор фиксирует чистый актуальный HEAD общей ветки как R и удерживает его до решения. До фиксации R сборка кандидата не начинается. Для воспроизводимости записать полные B, S, R, ветки, время и результаты проверок Git. Повторить `git rev-list --parents -n 1 S`, `git merge-base S R`, `git diff-tree --no-commit-id --raw --no-abbrev -r B S`, `git log --format= --name-only B..R`, `git diff --exit-code 41616851 R -- . ':(exclude)docs/**'`, а также отсутствие трёх путей в `git ls-tree -r R`. Здесь и ниже B/S/R/C в командах обозначают подставляемые полные SHA. Любой иной родитель, неизвестная база, промежуточное изменение вне docs, существующий путь либо расхождение списка/режима/объекта требует отдельного плана обычной интеграции с фактическим diff.
2. **Окончательный кандидат** создаёт Luna в собственной новой ветке/worktree от R, только после GO. Единственный дочерний коммит C добавляет три файла таблицы. Исходная ветка S сохраняется. Проверить, что родитель C равен R, через `git rev-parse C^1` и отсутствие других родителей через `git rev-list --parents -n 1 C`. Raw diff R→C должен в точности совпасть с raw diff B→S (пути, режимы, blobs, виды изменений). `git diff --exit-code S C -- . ':(exclude)docs/**'` и `git diff --exit-code R C -- docs` должны дать 0. Эти проверки охватывают всё отслеживаемое дерево, включая index/exports, Kernel, IPC/GUI, Native и остальные подсистемы. Перед стартом и после проверок рабочая копия C чистая.
3. **Среда и свидетельства** для C готовятся до полного запуска. В коротком отдельном каталоге создать private TEMP/TMP, HOME/USERPROFILE, APPDATA/LOCALAPPDATA, CODEX_HOME, npm cache и Git config только для дочерней среды. Запускать через явные portable Node `v22.23.5` и `npm-cli.js`, проверить npm `10.9.9`, разрешённые пути `Git\cmd\git.exe` и `Git\bin\sh.exe`. В том же окружении проверить запуск sh и безвредного временного synthetic shebang CLI с ожидаемым выводом. При доступе через npm отдельно проверить локальные workspace shims: происхождение OpenSpec сверить с зафиксированной зависимостью и её установленной точкой входа. Для тестов внешнего CLI использовать их штатные fixtures, личные CLI/конфиги и секреты исключить из дочерней среды. Ошибку preflight записать до полного прогона. Для каждого фактического запуска сохранить вне Git UTC начала/конца, команду, cwd, SHA, чистоту, версии и пути инструментов, код завершения, полные stdout/stderr и счётчики PASS/SKIP/FAIL; не выгружать значения всего окружения. [Диагностика BG3](../../reports/full-delivery-progress.md)
4. **Проверки на C**. В одном целевом запуске `node --import tsx --test core/src/github-actions.test.ts core/src/github.test.ts core/src/gitlab.test.ts core/src/forge.test.ts core/src/pr.test.ts` проверить строгую привязку repo/workflow/event/ref/OID/run/attempt, checkout SHA, повторяющиеся и пропущенные jobs, неполные страницы, чужой fork и старые PR/MR сводки. Для границы JSON проверить отсутствующие/null ID в run и jobs, несовпадение ID в обёртке попытки и фактической записи, а также граничные числа JS. Затем полный `npm run check` (включает pipeline, harness graph, proc, остальные core, app/installer, design/personal suites) и при успехе `npm run build` всех workspaces на C. Указать причины platform SKIP. На Windows Sol/Astra дополняют недоступные проверки разбором точного diff и самостоятельными доступными отрицательными примерами. Целевой и полный результаты публикуются по отдельности. Полный FAIL и его логи сохраняются; технический повтор возможен только после диагностики по решению оркестратора.
5. **Независимая приёмка и FF**. Sol 6.1 и отдельная Astra 6.2 работают с чистыми копиями C, собственными проверками и артефактами. Sol проверяет реализацию, границы входов и регрессии Forge/PR; Astra проверяет каждый критерий 5а, происхождение и паритет деревьев, отсутствие вызовов сети/процессов, новых публичных exports и доступов из графа/GUI. Обоим требуются полные результаты на C и собственный явный вердикт о 5а в общем дереве. Одна пара вердиктов на C служит приёмкой реализации 5а и её интеграции. Счётчик остаётся 1/6 при точном переносе. При дефекте сохранить FAIL C и применить обычный цикл исправления со свежими проверками. История S сохраняет фактически проведённые на нём проверки.
6. Оркестратор проверяет clean root HEAD=R непосредственно перед fast-forward R→C и итоговый HEAD=C после. При движении R остановить FF, переоценить фактический diff и пройти проверки на новом окончательном SHA. До полного check/build и двух PASS общая ветка остаётся на R. Успех закрывает только локальную 5а. Живой GitHub/Actions, GitLab, GUI/Terra, P1/P3, Windows owner, runtime и ACCEPT-08 сохраняют собственные условия.

#### 5б. Доставка и восстановление через принятые сервисы

Только после зависимостей задачи 4. Изменяемые существующие файлы — `core/src/forge.ts`, `core/src/github.ts`, `core/src/services/pr.ts`, `core/src/stages/finish.ts`. После их появления в общей базе использовать предложенные `core/src/services/git-actions.ts`, сервис графа P7 и хост адаптеров P3/P5. Расширить `core/src/github-actions.test.ts`, `core/src/github.test.ts`, `core/src/pr.test.ts` и предложенный `core/src/git-actions.test.ts`.

- [ ] Писать `sending` и канонический digest один раз под контролем единственного владельца исполнения. После аварии повторно открыть профиль: GUI, CLI и расписание с прежним/новым ключом для того же смысла дают одну внешнюю отправку. Убить тестовый core после локального принятия вне его профиля до чтения ответа. По `reconcile` вернуть исходный ID или unknown. Проверить также аварию между записью результата и обновлением графа: один результат и одно завершение узла. Независимый receipt допускается привязать только к точному исходному локальному контексту.
- [ ] Для чтения run/attempt/jobs использовать утверждённые host, repo и версию API. Локальный транспорт проверяет точный HTTP method/path/body/заголовок версии, ветку или тег, отдельные Actions read/write. Для 401, 403 forbidden, 403 rate limit, 429, частичного 5xx и 404 показать разные причины в зависимости от контекста ответа. На `Retry-After` и reset не читать раньше указанного времени, в том числе после рестарта. Смена учётной записи, репозитория, host/порта или cross-origin redirect блокирует продолжение с прежним разрешением.
- [ ] Сверка потерянного ID проверяет точный маркер подготовленного workflow, исходную identity и активную попытку. Тесты: одно совпадение только на второй странице, два разных ID с тем же маркером, цикл Link, граница 1000, исчезновение страницы, чужой host и ложная выдача сразу после принятия. В первом случае связывается первоначальная запись, в остальных — unknown при нуле новых POST. Прерванный локальный subprocess не меняет удалённый run в canceled.
- [ ] При push проверить фактический единственный push URL и точный OID:ref. Путь PR/finish не имеет скрытого push. При merge проверить head и базу на сервере согласно локальной спеке. Устаревший head/base или невозможная атомарная гарантия блокируют вызов. Для двух repo проверить отдельно факт доставки каждого и восстановление второй операции. В P7 сменить SHA только второго участника между получением CI и записью узла: отчёт первого остаётся в истории, общий кандидат требует нового свидетельства. Нужен также отказ при подмене run/stage/execution либо версии criteria. Одинаковая конфигурация в v1/v2 сохраняет прежнюю совместимость.
- [ ] После интеграции принять сторонний **локальный тестовый CI** через пользовательскую установку описанного P3 пакета, повторно на неизменном бинарнике Harness. Предлагаемый стенд в `app/e2e/fixtures/ci-package/`: манифест и маленький процесс с внешним хранилищем ключей. Выполнить availability/start/status/result через обычную регистрацию. Один пакет объявляет cancel/retry недоступными; второй сценарий с заявленными возможностями проверяет независимый допуск и подтверждает фактический исход после команды. Без отдельного права число внешних вызовов равно нулю. Подмена DI в unit-тесте не закрывает этот критерий.
- [ ] `C core/src/github-actions.test.ts core/src/github.test.ts core/src/forge.test.ts core/src/pr.test.ts core/src/git-actions.test.ts core/src/pipeline.test.ts`, `npm run check` и регрессия нового интеграционного SHA. Каждое законченное изменение отдельно коммитить и отдавать на Sol/Astra с фактическими доказательствами.

#### 5в. Живой GitHub и GUI

- [ ] На разрешённом владельцем тестовом GitHub.com project/workflow с неизменяемым ref доказать одно фактическое принятие и связанный run/attempt, требуемые jobs, проверенный checkout SHA и журнал Harness. Для проверки невозможности принять stale выбрать ранее успешный чужой SHA/attempt. Зафиксировать SHA Harness, host, дату, версии API/CLI, ссылку и несекретные ID, ожидаемые/фактические SHA и факт отказа. Запуск, права на push, PR или merge требуют собственных разрешений. Недоступное действие оставить открытым в матрице.
- [ ] В `app/src/renderer/src/screens/projects/Overview.tsx`, принятом мастере P1 и `app/src/renderer/src/screens/harness/RunDetails.tsx` реализовать представление правил, pending Ask, run/attempt, stale/unknown, частичной доставки и переподключения. Для нового `app/e2e/git-actions.spec.ts` и существующего `multirepo.spec.ts` выполнить E после сборки. Terra 6.1 проверяет мышь, клавиатуру, видимость области и действия в реальном Electron на том же SHA. Четыре независимых выбора при создании и после рестарта, ручное и фоновое исполнение, отзыв Ask и потеря авторизации обязательны. Сохранить отчёт и скриншоты. До живого CI и Terra матрица указывает отдельные открытые критерии.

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
