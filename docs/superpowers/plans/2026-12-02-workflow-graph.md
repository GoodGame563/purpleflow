# P2a · Граф проверок Harness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> Если эти инструменты отсутствуют, применять [процесс проекта](../../specs/development-process.md) с указанными ниже независимыми ролями. Автоматически устанавливать инструменты или подменять модели нельзя.

**Goal:** Из Electron собрать и выполнить граф Python-проверок и внешних отчётов с условиями, параллельными ветвями и конечным возвратом.

**Architecture:** В существующем HarnessService оставить v1 и добавить обработку событий v2 поверх общего запуска программ и атомарного хранилища. Чистая функция вычисляет доступные этапы. Orchestrator и Kernel сохраняют существующие роли, renderer обращается через bridge.

**Tech Stack:** Node ≥22.18, TypeScript, npm workspaces, Git, Python 3, Electron, React, SVG, node:test, Playwright. Новых зависимостей нет.

**Spec:** [workflow-graph.md](../../specs/workflow-graph.md), G1–G8. Прочесть также AGENTS.md и [первую поставку](../../specs/first-release.md).

## Global Constraints

- База исследования `590e3b8c3fcc711d131f2705b331f31005abeb46`. Перед работой сверить актуальные функции и команды.
- 1–50 узлов, таймауты программ 1–86400000 мс, один чистый SHA на цикл v2, максимум 6 циклов с первым. Возвраты считаются за весь прогон. Общего ограничения конкурентности нет.
- v2 исполняет только checks/program/trusted-host и checks/external. Исходные права v1 и строгая блокировка агента сохраняются. Секреты, локальные разрешения и тестовые рабочие копии в Git не писать.
- По уточнению владельца от 02.12.2026 код пишет Luna 6. Замечания и попытки фиксировать по части P2a. Независимое ревью проводит Sol 6.1, аудит — отдельная Astra 6.2, Terra 6.1 проверяет настоящий интерфейс. После шестого неудачного цикла остановить исправления и предъявить историю. Подзадачи и Git-коммиты не сбрасывают счётчик.

---

## Карта файлов и команды

| Область | Файлы |
|---|---|
| Формат и вычисление графа | `core/src/model/harness.ts`, новый `core/src/harness-graph.ts` |
| Хранение, команды, отчёты | `core/src/harness.ts`, существующие `core/src/proc.ts` и `writeAtomic` без смены реализации |
| Контракт desktop и CLI | `core/src/model/api.ts`, `core/src/orchestrator.ts`, `app/src/shared/ipc.ts`, `scripts/harness-run.ts` |
| Редактор и история | В `app/src/renderer/src/screens/harness/` — `draft.ts`, `StageEditor.tsx`, `HarnessScreen.tsx`, новый `GraphEditor.tsx`, `RunDetails.tsx`. Стили в `app/src/renderer/src/styles/harness.css` |
| Проверки | `core/src/harness.test.ts`, `app/src/renderer/src/screens/harness/draft.test.ts`, `app/e2e/harness-workflow.spec.ts` |

PowerShell из корня выделенной рабочей копии с установленными зависимостями. Выполнять команды по отдельности. При неожиданном коде выхода остановиться. Сначала проверить исходные C и U, сохранить исходные ошибки отдельно. Для Python задать абсолютный путь к локальному интерпретатору в `HARNESS_TEST_PYTHON`. Ограничить фикстуры временными каталогами.

```powershell
node -v
git status -sb
& $env:HARNESS_TEST_PYTHON --version
function C { node --import tsx --test core/src/harness.test.ts }
function U { node --import tsx --test app/src/renderer/src/screens/harness/draft.test.ts app/src/renderer/src/screens/harness/operations.test.ts }
function E { npm run test:e2e -w @purpleflow/app -- harness-workflow.spec.ts }
```

В каждой задаче сначала добавить тест и наблюдать указанную ошибку, затем добиться нуля провалов. Перед каждым коммитом выполнить `npm run build:core`, `npm run typecheck`, `git diff --check`. Добавить только перечисленные файлы задачи через `git add --`, проверить `git diff --cached --check` и `git diff --cached`. Команды коммитов приведены в конце задач. Ожидаются чистые проверки и отсутствие посторонних изменений.

### Task 1: Формат, допустимость и топология

**Files:** изменить `core/src/model/harness.ts`, `core/src/harness.ts`, создать `core/src/harness-graph.ts`. Тесты в `core/src/harness.test.ts`.

**Interfaces:** старый интерфейс назвать HarnessLinear. В модели экспортировать типы ниже. В чистом модуле экспортировать `compileGraph(g: HarnessGraph): GraphIndex`, где `GraphIndex = { order: string[]; loops: Map<string,string[]> }`. Ключ участка — ID источника возврата.

- [ ] Добавить фикстуру и отрицательные случаи. Проверить C, ожидается отказ на корректном v2.

```ts
import type { HarnessGraph, HarnessEdge } from './model/harness.js';
function graph(ids: string[], edges: HarnessEdge[] = []): HarnessGraph {
  return { version: 2, name: 'Проверки',
    stages: ids.map(id => ({ ...program('process.exit(0)').stages[0], id })), edges };
}
test('graph validates a finite return', () => {
  const g = graph(['a','b'], [
    {from:'a',to:'b',on:'pass'}, {from:'b',to:'a',on:'fail',maxReturns:1}
  ]);
  assert.deepEqual(validateHarnessWorkflow(g), g);
  for (const maxReturns of [0, -1, 1.2, Infinity, '1', null])
    assert.throws(() => validateHarnessWorkflow({...g, edges:[g.edges[0], {...g.edges[1], maxReturns}]}));
  assert.throws(() => validateHarnessWorkflow({...g, edges:[g.edges[0], {from:'b',to:'a',on:'fail'}]}));
});
```

- [ ] Сохранить общий разбор этапов из validateHarnessWorkflow. Для v1 оставить проверки ролей без изменений. Для v2 проверять структуру и допустимость всего графа, включая условные узлы. До задачи 4 отказать v2 в prepare и retry, исключить попадание v2 в линейный drive. До задачи 6 промежуточные сборки не распространять.

```ts
export type HarnessEdge = { from: string; to: string } & (
  { on: 'pass' | 'fail'; maxReturns?: never } |
  { on: 'fail'; maxReturns: number }
);
export interface HarnessGraph {
  version: 2;
  name: string;
  stages: HarnessStage[];
  edges: HarnessEdge[];
}
export type HarnessWorkflow = HarnessLinear | HarnessGraph;
```

- [ ] В compileGraph валидировать edges как недоверенные данные. Наличие maxReturns определять через Object.hasOwn. После удаления возвратов применять алгоритм Кана со счётчиком прямых входов. Если длина order меньше числа узлов, выдать ошибку с ID узлов остатка. Для каждого возврата идти от to по единственному pass до from, проверяя входы и принадлежность узлов другим участкам по п. 3 правил переходов. Использовать Map/Set для ID, включая допустимый `constructor`.
- [ ] Добавить случаи дубликата, отсутствующего узла, пересечения участков, ответвления из середины, self-return, agent/project-only и executor за неактивной связью. C проходит. `git commit -m "feat(harness): validate bounded check graphs"`.

### Task 2: Решение о следующем запуске без побочных эффектов

**Files:** `core/src/model/harness.ts`, `core/src/harness-graph.ts`, `core/src/harness.test.ts`, `app/src/renderer/src/screens/harness/RunDetails.tsx` (словарь STATUS).

**Interfaces:** добавить статус skipped и необязательные поля результата `executionId?: string, ownerPid?: number, returned?: boolean, unknown?: boolean`. В HarnessEvidence добавить `executionId?: string`. В HarnessRun добавить `stop?: 'failed'|'blocked'|'interrupted'`. Для новых результатов v2 executionId обязателен при загрузке. Функция `frontier(g: HarnessGraph, rows: HarnessStageResult[]): {ready:string[]; skipped:string[]}` принимает историю текущего цикла **после** обработки возврата. Функция `returnPath(g: HarnessGraph, attempts: HarnessRun['attempts'], source: string): string[]` возвращает участок, если разрешён ещё один возврат, иначе пустой массив.

- [ ] Добавить тест. C сначала сообщает об отсутствующем экспорте.

```ts
import { frontier, returnPath } from './harness-graph.js';
import type { HarnessStageResult } from './model/harness.js';
test('join waits for all branches including a skipped alternative', () => {
  const g = graph(['a','b','c','d'], [
    {from:'a',to:'b',on:'pass'}, {from:'a',to:'c',on:'fail'},
    {from:'b',to:'d',on:'pass'}, {from:'c',to:'d',on:'pass'}
  ]);
  const rows: HarnessStageResult[] = g.stages.map(s => ({
    stageId:s.id,status:'pending',tools:[],artifacts:[]
  }));
  rows[0].status = 'passed';
  assert.deepEqual(frontier(g,rows),{ready:['b'], skipped:['c']});
  rows[1].status = 'passed';
  assert.deepEqual(frontier(g,rows),{ready:['d'], skipped:['c']});
  const loop = graph(['a'], [{from:'a',to:'a',on:'fail',maxReturns:1}]);
  const old = {...rows[0],status:'failed' as const,returned:true};
  assert.deepEqual(returnPath(loop,[{cycle:1,stages:[old]},{cycle:2,stages:[]}],'a'),[]);
});
```

- [ ] Обходить pending в order. Для каждого брать только прямые входы. Локальную карту обновлять для новых пропусков, входные rows не менять. Для returnPath сосчитать returned источника по всем attempts и сравнить с maxReturns. Перед показом суммы `6n + BigInt(maxReturns)` преобразовать её в строку.

```ts
const states = new Map(rows.map(r => [r.stageId, r.status]));
const settled = (id: string) => ['passed','failed','skipped'].includes(states.get(id) ?? '');
const selected = (edge: HarnessEdge) =>
  states.get(edge.from) === (edge.on === 'pass' ? 'passed' : 'failed');
```

- [ ] Проверить несколько корней, оба исхода условия, каскад skipped, два активных входа и позднюю запись нового прохода. Добавить `skipped: 'Пропущено'` в STATUS. C проходит. `git commit -m "feat(harness): compute graph joins and remaining returns"`.

### Task 3: Общий запуск программы и доверие

**Files:** `core/src/harness.ts`, `core/src/harness.test.ts`.

**Interfaces:** `executeProgram(stage: Extract<HarnessStage,{kind:'program'}>, projectPath: string, runId: string, emit: (event: NonNullable<HarnessStageResult['events']>[number]) => void): Promise<Awaited<ReturnType<typeof runProc>>>` — приватный метод. `graphGrant(g: HarnessGraph): string` — экспорт из harness.ts для тестирования.

- [ ] Добавить проверку границы разрешения. C сначала сообщает об отсутствии graphGrant.

```ts
import { graphGrant } from './harness.js';
test('a command grant binds returns and dependencies', () => {
  const g = graph(['a','b'],[{from:'a',to:'b',on:'pass'}]);
  assert.equal(graphGrant(g),graphGrant({...g,name:'Разовый'}));
  assert.notEqual(graphGrant(g),graphGrant({...g,edges:[]}));
  assert.notEqual(graphGrant(g),graphGrant({...g,edges:[...g.edges,
    {from:'b',to:'a',on:'fail',maxReturns:1}]}));
});
```

- [ ] В checkProgramTrust для v2 с программами требовать сохранённый v2 и равенство graphGrant. Не использовать доверенный v2 как основание запуска v1. Для v1 сохранить проверку количества совпадений и добавить перепроверку доверия перед retry и пуском. Сравнивать упорядоченные массивы, не порядок полей JSON.

```ts
export function graphGrant(g: HarnessGraph): string {
  return JSON.stringify([g.version,
    g.stages.map(s => [s.id,s.role,s.kind,s.kind === 'program'
      ? [s.command,s.args,s.isolation,s.timeoutMs] : null]),
    g.edges.map(e => [e.from,e.to,e.on,e.maxReturns ?? null])]);
}
```

- [ ] Перенести из advance сбор полных строк и runProc в executeProgram. Отдавать через emit очищенные события, окончательные stdout/stderr очищать до возврата. Сохранить размеры буферов, группу `harness-${runId}`, cwd, env, timeout. Запись в файл остаётся у вызывающего. Для v1 C должен подтвердить очистку секретов на границе chunks, таймаут, код выхода, ранний ID, сохранение истории и полный кодовый пресет. `git commit -m "refactor(harness): share program execution and bind graph grants"`.

### Task 4: Атомарные переходы и параллельные программы

**Files:** `core/src/harness.ts`, `core/src/harness.test.ts`.

**Interfaces:** `graphStep(id: string, change: (run: HarnessRun) => Promise<void>, initial?: HarnessRun): Promise<HarnessRun>` — приватная транзакция. `settle(id: string): Promise<HarnessRun>` опрашивает get до выхода из running, как текущий CLI. begin возвращает ранний снимок, start ждёт settle. До задачи 5 не принимать запуск v2 с external.

- [ ] Проверить реальный параллелизм без Python в регулярной регрессии C. Сначала ожидается отказ prepare. Барьер работает в игнорируемой .harness после saveWorkflow.

```ts
test('graph starts both peers before either finishes', async t => {
  const {service,project} = fixture(t);
  const g = graph(['a','b','join'],[
    {from:'a',to:'join',on:'pass'}, {from:'b',to:'join',on:'pass'}
  ]);
  for (const [i,id,peer] of [[0,'a','b'],[1,'b','a']] as const) {
    const code = `const f=require('fs'); f.writeFileSync('.harness/${id}','');
      const timer=setInterval(()=>{if(f.existsSync('.harness/${peer}'))clearInterval(timer)},20)`;
    g.stages[i] = {...program(code).stages[0],id};
  }
  g.stages[2] = {...program("require('fs').appendFileSync('.harness/join','x')").stages[0],id:'join'};
  assert.equal((await trustedStart(service,project,'Барьер',g)).status,'passed');
  assert.equal(fs.readFileSync(path.join(project,'.harness/join'),'utf8'),'x');
});
```

- [ ] В attempt для v2 создавать UUID для каждой записи. В load v2 проверить последовательность циклов, допустимые статусы, известные stageId, уникальные executionId, полный исходный набор каждого цикла и соответствие добавленных участков отметкам returned. В том же service организовать очередь **записей** по run.id. Применять locked только к короткому чтению/изменению/сохранению. Для v2 исключить гонку удаления stale lock двумя процессами. При восстановлении сериализовать повторную проверку и удаление мёртвого lock через отдельный эксклюзивный wx-файл восстановления. Неоднозначный владелец или оставленный файл восстановления требует ручной сверки. Конкурентная запись ждёт освобождения живой короткой блокировки либо возвращает busy без изменения. Внутренние завершения не терять при busy.
- [ ] В graphStep под locked загрузить текущий файл, для первого перехода принять initial только если файл отсутствует. Проверить владельцев ранее выданных программ. Применить change к актуальному executionId, проверить права, clean/baseSha и вычислить frontier. Для обычного fail сначала применить возврат либо проверить прямой fail-выход. При исчерпании записать причину и stop. Пример атомарной части возврата для текущего result и непустого pathIds из returnPath.

```ts
result.returned = true;
for (const stageId of pathIds) {
  run.attempts.at(-1)!.stages.push({
    stageId, executionId: randomUUID(), status:'pending', tools:[], artifacts:[]
  });
}
```

- [ ] При stop пропустить pending/waiting. Иначе отметить пропуски, выдать всем ready время, SHA и состояние. Running получает ownerPid и снимается с учёта при завершении. Рассчитать статус по п. 6 спецификации, перепроверить SHA перед passed. Сохранить один раз, вернуть из locked список **только что выданных** программ. Вне блокировки немедленно вызвать executeProgram для каждой. События ставить в ту же очередь, обновляя свой результат по ID без расчёта frontier. Завершение после событий провести через graphStep. Таймаут, сигнал, killed, null code и spawnError дают blocked, потеря надёжного подтверждения завершения даёт interrupted. Не вызывать v1 fail для отдельных результатов графа.
- [ ] При отказе сохранения до выдачи не запускать процессы. При отказе после запуска запретить дальнейшие выдачи, сохранить interrupted при первой возможности, показать ошибку записи. Добавить тесты исчерпания N=1, необработанного отказа с ещё работающим соседом, изменения проекта при выходе 7 и сбоя записи перед пуском. Проверить параллельные stdout по разным ID. C проходит. `git commit -m "feat(harness): persist and run concurrent graph transitions"`.

#### Исправление задачи 4 по ревью e6657d3, цикл 4/6

- [ ] В `core/src/harness.test.ts` удержать программу барьером, имитировать сбой сохранения события и неподтверждённую остановку. До освобождения барьера проверить running, прежний ownerPid, отсутствие finishedAt, отказ отчёта и ноль запусков продолжения. После сохранения причины второй экземпляр сервиса видит тот же запрет. После close проверить interrupted, unknown, сохранённую причину и отказ retry. Выполнить C до исправления и после.
- [ ] В `core/src/model/harness.ts` добавить необязательную очищенную причину сбоя v2. В `core/src/harness.ts` фиксировать первый сбой внутри защищённого перехода до передачи очереди. По возможности сразу сохранить запрет на свежем состоянии под той же блокировкой. В inspectGraph применять stopGraph без массовой финализации running. Запросить killGroup вне блокировки, обработать отказ. Для каждого завершения учитывать также сохранённую причину. До выдачи зарезервированных программ повторно исключить остановку, явно учесть доказанно не начатые исполнения.
- [ ] При сбое финальной записи удерживать в памяти факт завершения по runId и executionId до успешного сохранения. Под блокировкой сверять со свежими строками, без повторного advanceGraph и применения несохранённых returned. В get сверять только завершённые исполнения и доказанно потерянных владельцев. Проверить затяжной сбой финальной записи и восстановление при живом PID сервиса, двух соседей с разным временем close, пропавший и отсутствующий PID. Уточнение не зависит от новой реализации Windows-владельца и не обнуляет цикл части.

#### Исправление задачи 4 по ревью 0cd5e18, цикл 5/6

- [ ] В `core/src/harness.test.ts` поставить барьер после резервирования, до входа в executeGraphProgram. Второй сервис сохраняет interrupted при сбое записи события живого соседа. Снять барьер, дождаться отклонения запуска и проверить отсутствие файла эффекта, сохранение running соседа до close и отказ retry. Повторить с отзывом доверия, изменением HEAD и грязным деревом. Выполнить C до исправления и после.
- [ ] В `core/src/model/harness.ts` различить reserved и issued у новых строк программы. В `core/src/harness.ts` внутри executeGraphProgram через queuedGraph и locked загрузить свежую запись. Сверить cycle, stageId, executionId, владельца и команду. После проверки ревизии повторно проверить запреты и доверие. Сохранить issued, синхронно вызвать executeProgram до spawn в runProc. Сохранить ссылку на обещание результата даже при ошибке снятия блокировки. Из защищённого участка вернуть обёртку вместо самого обещания, чтобы ожидание close и graphEvent не удерживало блокировку.
- [ ] При запрете закрыть только подтверждённый резерв без advanceGraph. При сбое записи сохранить факт отсутствия запуска до сверки. Для двойного сбоя writeRun и восстановления предусмотреть общий признак незавершённой записи до изменения файла. Снимать его после подтверждённого сохранения. Проверить отказ выдачи, evidence и retry вторым сервисом до сверки, дублированный вызов, старый цикл, аварию после issued и обратный порядок spawn → stop. Сохранить проверки параллельности и раннего ID. Новый механизм Windows-владельца не требуется.

- [ ] В том же цикле проверить отказ создания признака незавершённой записи одновременно с отказом сохранить interrupted. Второй экземпляр с исправным хранилищем не должен принять отчёт, retry или запустить резерв. До первой такой записи уже должен существовать общий барьер допуска. Например, сохранять блокировку изменения v2 до подтверждения запрета на диске. Потеря владельца такой блокировки требует сверки, ожидание живого владельца ограничено. Проверить оба случая. Если ни одна запись причины не подтверждена, показать локальную ошибку и необходимость сверки. Не заявлять доставку причины другим процессам.

#### Заключительное исправление серверной части, цикл 6/6

На 712745d ревью Sol прошло, аудит Astra выявил отказ G4–G5. По записи оркестратора сценарий fault2.mts дважды подтвердил запуск после потери владельца блокировки. Отдельный Markdown аудитора не сохранён. В одном из трёх запусков audit3.mts подтвердился только один отчёт из двух разных. В audit-check.log последовательный прогон дал 233 успеха, 1 отказ и 176 пропусков. Тест 160 после освобождения программы получил interrupted вместо failed, изолированный повтор прошёл. Причины последних двух результатов не установлены. Мгновенный отказ при чтении промежуточного заголовка и конкуренция опроса с записью завершения — гипотезы для проверки.

- [ ] В `core/src/harness.test.ts` дочерний владелец получает блокировку, запись pending отказывает до изменения заголовка, восстановительная запись тоже отказывает. После выхода владельца новый сервис не принимает отчёт, не повторяет прогон и не создаёт файл эффекта. Проверить также пустой, частичный и старый PID-заголовок v2. Чтение истории сохраняет файлы и сообщает о сверке. Подтверждённый v1 проходит прежнее восстановление.
- [ ] В `core/src/harness.ts` считать сам факт создания блокировки v2 барьером. Предпочесть неизменный заголовок владельца с проверкой полноты записи. Освобождать только собственную блокировку после известного исхода перехода. При двойной ошибке и отсутствии подтверждения сохранённого запрета удерживать барьер. Для get/list исключить обход через быстрый возврат passed. Предоставить диагностический результат для интерфейса без изменения прогона. Проверить, что краткое ожидание записи заголовка не приводит к потере отчёта или результата процесса.
- [ ] Проверить три параллельных CLI-отчёта y, y, x. Ровно один успех по каждому ID, один отказ дубликата, оба разных отчёта сохранены, продолжение выдано один раз. Сохранить причины отказов по ID. В тесте 160 одновременно опрашивать get и завершать выданную программу после отрицательного отчёта. Требовать failed, worker passed, after skipped. При расхождении сохранить stop, storageFault и причины по строкам. Повторить целевые тесты и последовательный прогон ядра на одном SHA.
- [ ] Передать кандидат на независимые ревью и аудит. После неуспеха шестого цикла остановить автоматические исправления этой части и передать владельцу историю, SHA и незакрытые критерии. Новый ID или ветка не открывают седьмой цикл.

### Task 5: Адресные отчёты, рестарт и CLI

**Files:** `core/src/harness.ts`, `core/src/harness.test.ts`, `scripts/harness-run.ts`.

**Interfaces:** прежние evidence/retry, без изменения числа аргументов. Для v2 возвращают ранний снимок graphStep. CLI для start/evidence/retry ждёт выхода из running.

- [ ] В C проверить повтор на том же SHA. Сначала ожидается отказ запуска external.

```ts
test('a receipt cannot be reused after return or reopen', async t => {
  const {service,data,project,git} = fixture(t);
  const g = graph(['checks'],[{from:'checks',to:'checks',on:'fail',maxReturns:1}]);
  g.stages[0] = defaultHarnessWorkflow().stages.find(s=>s.role==='checks')!;
  const run = await service.start(project,'Отчёт',g);
  const msg = {...receipt(run,'session',git('rev-parse','HEAD'),'fail'),
    executionId:run.attempts[0].stages[0].executionId};
  const next = await service.evidence(run.id,'checks',msg);
  const second = next.attempts[0].stages.at(-1)!;
  assert.equal(second.status,'waiting');
  assert.notEqual(second.executionId,msg.executionId);
  const reopened = new HarnessService(data);
  await assert.rejects(reopened.evidence(run.id,'checks',msg));
  assert.equal((await reopened.evidence(run.id,'checks',
    {...msg,executionId:second.executionId,verdict:'pass'})).status,'passed');
});
```

- [ ] В evidence сохранить общие проверки содержимого и идентичности, вынести сравнение профиля/актора в общий путь. Внутри graphStep находить адресата независимо от running/waiting на уровне прогона. Для v1 оставить прежний профиль адресации. Пример выбора в v2.

```ts
const result = this.stages(run).find(r => r.stageId === stageId &&
  r.executionId === evidence.executionId && r.status === 'waiting');
if (!evidence.executionId || !result || run.stop || run.cycle !== evidence.cycle)
  throw new Error('Stale or unexpected graph receipt');
```

- [ ] В get/inspect v2 проверять каждый running ownerPid, включая случай двух разных владельцев. Потерянным поставить blocked + unknown, run.stop = interrupted. Для живых дождаться завершений. Не вызывать frontier из get/list. При смене HEAD во время ожидания закрыть маршрут как blocked. В retry под locked проверить отсутствие unknown/живых программ и допустимость нового цикла. Очистить stop и candidateSha, обновить baseSha, добавить attempt и выдать первые этапы в одной транзакции. В CLI перенести цикл опроса из start в общую функцию для трёх действий.
- [ ] Добавить тесты G4–G7 в C. Для умерших владельцев подготовить сохранённый снимок двух running с PID завершившегося дочернего процесса. Проверить обе unknown, отсутствие файла-маркера и отказ retry. Для дублей использовать Promise.allSettled, ожидать одну запись и один маркер. Подменить доверенный шаблон во время ожидания, убедиться в отсутствии следующего эффекта. Пройти шесть известных отказов с рестартом, N=1 расходуется только в первом цикле. C проходит. `git commit -m "feat(harness): address graph receipts and recover without replay"`.

- [ ] Отдельно проверить межпроцессную блокировку: создать граф с двумя external-корнями и общей программой, дописывающей маркер. Через `spawn(process.execPath, ['--import','tsx','scripts/harness-run.ts'])` запустить два независимых процесса из корня этой рабочей копии. В stdin передать каждому JSON `{action:'evidence',dataDir,id,stageId,evidence}` с разными актуальными executionId. Дождаться обоих через Promise.allSettled; если один получил явно диагностированный busy, повторить только этот не принятый отчёт после освобождения блокировки. Затем через новую HarnessService проверить обе сохранённые квитанции, единственное выполнение общей программы и маркер `x`. Повторить с двумя одинаковыми квитанциями: один приём, второй отклонён, нового эффекта нет. Это проверяет именно разные процессы, а не только очередь одного объекта service.

### Task 6: Черновик, визуальная схема и предварительная проверка

**Files:** `core/src/model/api.ts`, `core/src/orchestrator.ts`, `app/src/shared/ipc.ts`, в каталоге экрана из карты файлов — `draft.ts`, `draft.test.ts`, `HarnessScreen.tsx`, `StageEditor.tsx`, новый `GraphEditor.tsx`, `RunDetails.tsx`. Тестировать в `app/e2e/harness-workflow.spec.ts`. Изменить `app/src/renderer/src/styles/harness.css`.

**Interfaces:** в API добавить `previewHarnessWorkflow(workflow: HarnessWorkflow): Promise<string[]>`. Реализация Orchestrator вызывает validateHarnessWorkflow и возвращает compileGraph.order для v2, ID в порядке stages для v1. В списке IPC добавить `previewHarnessWorkflow: true`. Никаких файловых операций. В WorkflowDraft добавить `edges?: HarnessEdge[]`. Отсутствие поля означает v1. GraphEditor получает draft, order, selectedId, onSelect(id), onChange(edges).

- [ ] Начать с Electron-теста ниже и теста в draft.test.ts. E сначала не находит кнопку создания графа. U сначала теряет version и edges при сборке.

```ts
test('an edgeless graph stays parallel on reopen', () => {
  const stages = ['a','b'].map(id => ({id,title:id,role:'checks' as const,
    kind:'program' as const,command:'python',args:['-V'],
    timeoutMs:1000,isolation:'trusted-host' as const}));
  const g = {version:2 as const,name:'Проверки',stages,edges:[]};
  assert.deepEqual(buildWorkflow(workflowDraft(g)),g);
});
```

- [ ] Копировать edges при загрузке v2, использовать различие между отсутствующим и пустым массивом. При удалении этапа удалять смежные связи. В графе новые блоки имеют роль checks, выбор executor/agent недоступен. При явном преобразовании линейной цепочки сформировать связи.

```ts
const edges = draft.stages.slice(1).map((s,i) =>
  ({from:draft.stages[i].id,to:s.id,on:'pass' as const}));
```

- [ ] До изменения снять текущий экран и описать пять аспектов оформления по общей спеке. В GraphEditor расположить кнопки-блоки по слоям DAG, соединить SVG-стрелками с текстом условия, возвраты вынести в отдельную полосу. При ошибке использовать порядок черновика. Под схемой дать доступный список связей с выбором «Из этапа», «В этап», «Условие», «Предел возвратов», действиями добавления/удаления. Список и схема редактируют одни данные. Показывать текст ошибки, ID и выбранный блок. Горизонтальная прокрутка ограничена схемой.
- [ ] В HarnessScreen дать «Новый граф проверок» и «Преобразовать в граф» только для подходящей цепочки во втором случае. Защитить несохранённый черновик. Ответ preview привязать к текущим проекту и версии черновика, устаревший игнорировать. Пока текущий v2 не проверен, save/start отключены. Показать предупреждения и границы повторов из спеки рядом с командами. U и C проходят.

- [ ] В parseEvidence сохранить переданный executionId, в примере отчёта показывать ожидаемый ID. Не подставлять актуальный ID автоматически при отправке старого JSON. В RunDetails для каждой waiting-записи показывать отдельную форму даже при running. Ключ строки и формы включает executionId, для v1 использовать stageId. Не сбрасывать черновики соседних отчётов при опросе. Показать снимок графа только для чтения, номер прохода, текст причины пропуска/возврата. Для interrupted v2 спрятать retry, показать указание о сверке. Условие доступности формы внутри текущего attempt.

```ts
const canSubmit = attempt.cycle === run.cycle && !run.stop &&
  result.status === 'waiting' && stage?.kind === 'external' &&
  (run.status === 'waiting' || (run.workflow.version === 2 && run.status === 'running'));
```

- [ ] Добавить Electron-тест G1–G3 с makeSandbox/launch/openHarness/quit. После реализации построить мышью и клавиатурой `gate → left,right → join` по pass, `gate → unused` по fail. Проверить обычный цикл join → gate, затем заменить на self-return join по fail с N=1. У всех команд путь HARNESS_TEST_PYTHON и args `['-c', код]`. Для gate взять `print('ready')`, для unused — `open('.harness/unused','w').close()`. Для left/right и join использовать следующие строки.

```ts
const peer = (own: string, other: string) =>
  `from pathlib import Path\nimport time\nPath('.harness/${own}').touch()\nwhile not Path('.harness/${other}').exists(): time.sleep(.02)`;
const join = "from pathlib import Path\np=Path('.harness/count')\nn=int(p.read_text())+1 if p.exists() else 1\np.write_text(str(n))\nraise SystemExit(int(n==1))";
await expect(page.locator('.harness-run-detail .harness-section-head').first()).toContainText('Пройдено');
expect(fs.readFileSync(path.join(box.repo,'.harness/count'),'utf8')).toBe('2');
expect(fs.existsSync(path.join(box.repo,'.harness/unused'))).toBe(false);
expect(box.calls()).toEqual([]);
```

- [ ] В отдельном Electron-тесте открыть два ожидания, перезапустить приложение с тем же sandbox, передать отчёты по одному в обратном порядке. Проверить независимость полей, артефакты и SHA. При отсутствии Python контроль G2 считается невыполненным. C, U и E проходят, включая исходные пять Electron-сценариев. `git commit -m "feat(app): edit and inspect visual check graphs in Electron"`.

#### Исправление задачи 6 после визуальной проверки b5bc24c, цикл UI 3/6

- [ ] В `app/e2e/harness-graph.spec.ts` воспроизвести пять блоков и шесть связей Terra. Изменить gate → left на join → left при существующей left → join. Проверить ID ошибки, число блоков и связей, запрет сохранения и запуска, сохранение выбранного блока и фокуса в изменённом поле. До исправления геометрическая проверка должна падать.
- [ ] В `app/src/renderer/src/screens/harness/GraphEditor.tsx` для ошибочного цикла сохранить порядок и ключи кнопок. Например, соединить боковые порты через отдельные внешние дорожки по порядку связей. Развести порты и подписи встречных связей, включить их размеры в полотно. В `app/src/renderer/src/styles/harness.css` задать контейнер по ширине родителя списка и формы. Сохранить отдельную полосу возвратов и оформление Unslop.
- [ ] В Electron при 900 × 900 и 1440 × 1000 проверить прямоугольники SVG-подписей и точки путей с шагом до 2 px через getPointAtLength и getScreenCTM относительно внутренних областей карточек. Исключить касание на границе порта. Проверить отсутствие горизонтального переполнения вне схемы и расположение формы под списком на узкой панели. Через Tab и Enter выбрать блок, с клавиатуры восстановить gate → left. Дождаться корректного preview, проверить доступность сохранения и неизменный ограниченный возврат join → join.
- [ ] Выполнить `npm run test:e2e -w @purpleflow/app -- harness-graph.spec.ts harness-workflow.spec.ts`. Terra повторяет оба размера на новом SHA, сверяет стрелки, читаемость всех подписей, фокус и прокрутку до и после исправления. Сохранить снимки ошибки и исправленного маршрута. Ограниченная UI-проверка не закрывает итоговую приёмку G8.

#### Продолжение задачи 6 после ревью 49256416, цикл UI 5/6

Sol воспроизвёл две перестановки ответов. После запоздалого списка повторный выбор строки снимал запрет. После запоздалого опроса Start создал новый прогон, счётчик Python изменился с x на xx. Исходный JSON остался прежним. Изменять только интерфейс и его проверки. Серверная часть d978766 принята отдельно, её седьмой цикл не открывается.

- [ ] В `app/src/renderer/src/screens/harness/operations.ts` и `operations.test.ts` ввести общий порядок применения ответов. Перед IPC сохранить источник, поколение проекта, для адресного запроса поколение выбора, ID и растущий номер запроса. В момент получения причины записать для этого прогона границу по последнему **выданному** номеру. Только get с номером выше границы, актуальным выбором и без более нового наблюдения карантина способен снять запрет. Обычные данные не откатывать по времени или более старому ответу. При равном updatedAt учитывать порядок запросов. Проверить поздний ответ действия и переключения A → B → A.
- [ ] В `app/src/renderer/src/screens/harness/HarnessScreen.tsx` объединить list, poll и acceptRun в одно обновление истории и выбранных деталей. Сохранять причину отдельно от времени записи. При выборе принимать ID, увеличивать поколение даже для той же строки и запускать адресный get. Состояние «проверяется» блокирует выполнение. Обработчики Start, отчёта и retry проверяют актуальное разрешение непосредственно перед IPC. Сохранить черновики форм и фокус при обычном опросе. Ошибка или null оставляет запрет и позволяет повторить чтение.
- [ ] В `app/e2e/harness-graph.spec.ts` задержать доставку реальных ответов в изолированном Electron. Проверить обе последовательности Sol с неизменным updatedAt. До следующего опроса и после повторного выбора верхний статус и строка показывают карантин, кнопки недоступны, нового прогона нет, счётчик x, исходный JSON побайтно прежний. После сверки и снятия тестового запрета только свежий get восстанавливает обычные действия без автоматического запуска. Проверить смену проекта при незавершённом запросе.
- [ ] Выполнить тесты приложения и `npm run test:e2e -w @purpleflow/app -- harness-graph.spec.ts harness-workflow.spec.ts`, включая все 12 прежних сценариев, узкую панель, клавиатуру и независимые формы. Проверить `git diff --exit-code d978766 HEAD -- core/src/harness.ts core/src/model/harness.ts core/src/harness.test.ts`. Время полного `npm run check` согласовать с оркестратором. Передать SHA на ревью, визуальную проверку и аудит.

#### Последний цикл UI 6/6 после ревью 9475310

Обе гонки известного карантина исправлены. Sol подтвердил 13 штатных Electron-сценариев и воспроизвёл два оставшихся отказа. Ограниченная визуальная проверка Terra прошла. Она не проверяет порядок доставки ответов.

- [ ] В `operations.ts` при выборе синхронно сбрасывать подтверждение поколения. Действительный адресный get того же ID и поколения без карантина подтверждает выбор. При ошибке или null текущего чтения отозвать допуск, сохранить последний снимок для чтения и разрешить повтор проверки. Устаревший ответ не меняет допуск другого поколения. В `HarnessScreen.tsx` и `RunDetails.tsx` показать ожидание и заблокировать Start, submit и retry без размонтирования форм. В каждом обработчике непосредственно до IPC сверить разрешение и актуальный ID, для отчёта также executionId. Обычный фоновый опрос подтверждённого выбора не сбрасывает черновики.
- [ ] В `operations.ts` хранить принятый обычный снимок и номер запроса по проекту и ID. Нумеровать list/get/action до IPC. Проверять поколения, игнорировать более старый updatedAt, при равном времени предпочитать больший номер. При противоречии между порядком запросов и временем запросить свежее чтение без отката или выдачи допуска. Объединять список по ID с новыми записями. История и детали используют один результат. Сохранить независимую границу снятия карантина из цикла 5.
- [ ] В `operations.test.ts` проверить одинаковые времена, отсутствующую строку нового прогона, ошибку, null, другой ID, поздний ответ действия и A → B → A. В `app/e2e/harness-graph.spec.ts` дождаться завершения начального списка. Повторно выбрать здоровую строку, задержать готовый адресный ответ с причиной карантина. До доставки проверить ожидание, недоступный Start, отсутствие нового прогона и счётчик x. После доставки проверить карантин и побайтно прежний JSON. Для waiting и failed проверить запрет отчёта и retry до ответа. Свежий успешный get после сверки возвращает обычный доступ.
- [ ] Без карантина удержать ответ списка waiting. Принять настоящий отчёт с executionId и непустым artifacts, дождаться Python и passed в обеих областях. Доставить старый список. До следующего опроса и при повторном выборе проверить отсутствие отката к waiting, формы отправки и повторного эффекта. Повторить все 13 прежних Electron-сценариев и проверки цикла 5, включая неизменность трёх файлов d978766. На новом SHA обязательны ревью, аудит и Terra. При отказе остановить автоматические исправления UI и передать историю владельцу. Седьмой цикл UI или серверной части не открывать.

## Проверка отдельного переноса для P6 Task 2B, 03.12.2026

**Остановить предложенный перенос трёх файлов.** Проверены деревья Git принятого серверного кандидата `d978766f4afbfb268a45599a228142a9def605a0` и общей базы `2a20b6242396614e663d2d7cb37e3303e6db51ad`. Общий предок — `96bdd24`. Это статическая проверка совместимости. Отдельный кандидат не собирался.

| Проверка | Причина остановки |
| --- | --- |
| Зависимости | В базе отсутствует `core/src/harness-graph.ts`. Сервис статически импортирует compileGraph, frontier и returnPath даже при использовании v1. В тройку `core/src/harness.ts`, `core/src/model/harness.ts`, `core/src/harness.test.ts` этот модуль не входит. |
| Общие типы | Тип результата добавляет skipped. В базовом RunDetails.tsx обязательный словарь STATUS не содержит этого ключа. |
| Доступность графа | Базовые model/api.ts, orchestrator.ts и app/src/shared/ipc.ts уже предоставляют save/start/get/list/evidence/retry. Orchestrator передаёт workflow в HarnessService. Замена сервиса расширяет допустимый ввод до v2 без отдельного переключателя. |
| Старый интерфейс | В draft.ts преобразование в черновик теряет связи, buildWorkflow возвращает v1. В RunDetails.tsx нет адресации отчёта по executionId и поддержки ожидания отчёта параллельно с программой. Старые экраны не учитывают карантин и подтверждение выбора. |
| CLI | Базовый scripts/harness-run.ts ожидает завершения программ только после start. В источнике это ожидание предусмотрено и для evidence/retry. |

Повторяемые проверки из корня репозитория

```powershell
git merge-base 2a20b62 d978766
git diff --name-status 96bdd24 d978766
git ls-tree -r 2a20b62 -- core/src/harness-graph.ts
git diff 2a20b62 d978766 -- scripts/harness-run.ts app/src/renderer/src/screens/harness/RunDetails.tsx
```

Добавление модуля и записи STATUS само по себе оставляет неподдерживаемый маршрут через старый интерфейс. P6 Task 2B остаётся заблокированной. После приёмки MCP и решения по UI зафиксировать новую общую базу, повторить проверку зависимостей и сверку исходников по плану P6. Для допуска требуются регрессии v1, CLI, графа и интерфейса, независимые Sol и Astra по G2–G7 на общем SHA. G1/G8 остаются отдельными условиями приёмки. Лимит серверной части 6/6 исчерпан. Обнаруженный дефект принятого контракта передать владельцу без нового цикла исправлений.

## Приёмка на итоговой ревизии

- [ ] Luna фиксирует `git rev-parse HEAD`, чистый `git status --short`, результаты `npm run build:core`, `npm run typecheck`, `npm run lint`, C, U и E. Скриншоты и журналы хранить вне репозитория и привязать к SHA.
- [ ] Sol проводит ревью этой ревизии, особенно адресации под блокировкой, отказов записи и прав на автоматические повторы. Terra проверяет реальный Electron в узком и широком окне, фокус клавиатуры, читаемость стрелок, ошибку цикла и историю повторов. Astra независимо сверяет G1–G8 со свидетельствами. Изменение кода требует свежих проверок и отчётов.
- [ ] Матрица самопроверки плана — G1 в задачах 1/6, G2 в 4/6, G3 в 2/4/5/6, G4–G5 в 4/5/6, G6 в 1/3/4/5, G7 в C и E, G8 в этом разделе. Неполные ACCEPT-02/04/11 не отмечать закрытыми.
