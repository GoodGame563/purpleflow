# Harness P6 Task 2B Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Запустить один локальный граф по сроку или вручную, собрать все новые записи и сохранить проверяемую историю после перезапуска.

**Architecture:** Существующий Orchestrator соединяет SqliteBackgroundJournal и HarnessService. Таймер резервирует работу. Только граф выдаёт команды и определяет результат. Протокол страниц дополняет программу v2 по явному выбору владельца.

**Tech Stack:** Node 22.18+, TypeScript, node:sqlite, node:test, Git, Python 3, Electron utilityProcess.

**Spec:** [BG1–BG3.4](../../specs/background-runtime.md), [общий план](2026-12-02-background-runtime.md), [граф](../../specs/workflow-graph.md), [процесс](../../specs/development-process.md).

## Global Constraints

Общая принятая база для первого цикла — `41616851dce8759ca1a915ed4a3b3c7598f8aabf`. На ней граф и журнал совпадают с принятыми источниками `d978766f4afbfb268a45599a228142a9def605a0` (backend G2–G7, 6/6) и `a023ab905063e460ee6c96c093a242a601c2c446` (участие 3/6). Расписания Task 1 приняты на 5/6. Общая база включает UI графа и контроль сессий памяти. Изменения 2B требуют собственного ревью и независимого аудита.

- [ ] До назначения исполнителя оркестратор фиксирует фактический общий SHA и независимые результаты интеграции. В его чистой worktree выполнить команды ниже. Совпадение файлов подтверждает содержание, но само по себе не подтверждает приёмку. При расхождениях перечитать diff, актуализировать контракт и получить подтверждение оркестратора. Убедиться, что для работы нет параллельных записей в те же файлы.

```powershell
if ((git rev-parse HEAD) -ne '41616851dce8759ca1a915ed4a3b3c7598f8aabf') { throw 'Unexpected base' }
if (git status --porcelain) { throw 'Worktree is not clean' }
git diff --exit-code d978766 HEAD -- core/src/harness.ts core/src/harness-graph.ts core/src/model/harness.ts
if ($LASTEXITCODE) { throw 'Review graph differences' }
git diff --exit-code a023ab9 HEAD -- core/src/background core/src/model/background.ts
if ($LASTEXITCODE) { throw 'Review journal differences' }
node --version
python --version
```

- Начать **2B, цикл 1/6** только после этой проверки. Четыре шага ниже составляют один кандидат. Предел шесть циклов включает первый. Ошибку прежнего принятого контракта с отдельным воспроизведением вернуть оркестратору. Не сбрасывать счётчики и не исправлять такой дефект под видом добавления нового API.
- Luna 6 пишет код в отдельной worktree, Sol 6.1 независимо проверяет, отдельная Astra 6.2 проводит аудит точного SHA. Для реальной визуальной проверки после готовности UI нужна Terra 6.1. Тяжёлые проверки по очереди оркестратора.
- Нет общего потолка времени, стоимости или числа агентов. Не изменять `proc.ts`, idleTimeout, `engine.ts`, native-исполнитель, память, сервис адаптеров, renderer или правила графа. Не вводить тестовые разрешения, альтернативный launcher и автоматически подтверждающий порт.
- Для каждого шага сначала красная проверка ожидаемого поведения, затем минимальный код и повтор команды. Перед коммитом выбрать только перечисленные файлы, выполнить `git diff --cached --check`, просмотреть `git diff --cached`. Проверки одного шага не означают приёмку всего кандидата.

## Поручение исполнителю

Оркестратор создаёт рабочую копию от указанного SHA, передаёт исполнителю SHA этой редакции плана и следующие инструкции. Не выбирать движущийся HEAD вместо базы.

```powershell
git worktree add -b codex/background-local/luna-1 "$env:USERPROFILE\.codex\worktrees\harness-background-local-luna" 41616851dce8759ca1a915ed4a3b3c7598f8aabf
```

> Luna 6 (`gpt-6-luna`), выполни P6 Task 2B, цикл 1/6, только в назначенной worktree. Сначала проверь базу и прочитай BG3.4 и переданную редакцию плана из docs-коммита. Реализуй шаги A–D, каждый с красной проверкой, исправлением и отдельным коммитом. Документы подготовки в кодовые коммиты не включай. При дефекте принятой зависимости передай оркестратору воспроизведение. Верни SHA кандидата, результаты, пропуски и воспроизводимые команды. Task 2C и новые разрешения внешних действий исключены.

## Разрешённые файлы

| Шаг | Пути и ответственность                                                                                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | `core/src/model/background.ts`, `core/src/background/store.ts`, новые `core/src/background/bindings.ts` и `core/src/background-bindings.test.ts` — снимки, история, связь с проходами                                                              |
| B   | `core/src/harness.ts`, `core/src/model/harness.ts`, `core/src/store.ts` только опция flush, новые `core/src/background/pages.ts` и `core/src/background-pages.test.ts` — программа и протокол                                                      |
| C   | Новые `core/src/background/runtime.ts`, `core/src/background-runtime.test.ts`, `core/src/background/testing/runtime-worker.ts`, те же файлы шагов A/B — восстановление и диспетчер                                                                 |
| D   | `core/src/orchestrator.ts`, `core/src/index.ts`, `scripts/harness-run.ts`, `app/src/main/core-host.ts`, `app/src/shared/ipc.ts` только типы/чтение при необходимости, новый `app/e2e/background-history.spec.ts` — жизненный цикл и чтение истории |

Не менять существующие тесты для ослабления проверок. Если старый тест проверяет точное значение user_version, разрешена замена ожидаемой текущей версии в `core/src/background.test.ts` и `core/src/background-participation.test.ts` с сохранением проверки миграции исторической схемы 3. Все остальные расширения границ обсудить с оркестратором.

### A. Снимок и активная выдача

- [ ] Внутренний контракт `SqliteBackgroundJournal.bindings`. Все методы используют уже открытое соединение и текущую транзакцию. `BackgroundClaim` и `BackgroundSchedule` взять из модели журнала. Время в UTC миллисекундах.

```ts
type Snapshot = {
  project: string;
  request: string;
  workflow: HarnessGraph;
  baseSha: string;
  digest: string;
};
type ScheduleState = {
  schedule: BackgroundSchedule;
  nextDue: number;
  activeRunId: string | null;
  pending: boolean;
  paused: boolean;
  reason: string | null;
};
interface SchedulePort {
  bind(schedule: BackgroundSchedule, expectedRevision: number | null, snapshot: Snapshot): void;
  states(): ScheduleState[];
  snapshot(id: string, revision: number): Snapshot;
  activeClaims(): BackgroundClaim[];
  claimCurrent(id: string, revision: number, now: number, trigger: 'timer' | 'manual'): BackgroundClaim | null;
  adoptAfterReview(expected: BackgroundClaim): BackgroundClaim;
}
```

- [ ] Миграция 4 поверх схем 1–3 и пустой БД. Сохранить проверку повреждения BG3.3 до записи также при переходе 3 → 4. Добавить версии снимков с ключом (scheduleId, revision), привязку runId к digest и состояние выдачи, ссылки проходов и квитанции страниц по (runId, executionId, pageNo). Сохранять историю, причину паузы, монотонный sourceSeq локального блокера. Старое задание без снимка отображать как требующее настройки и исключить из таймера.
- [ ] `bind` делает CAS ожидаемой ревизии и сохраняет новую версию вместе с расписанием. Идентичность проекта неизменна. `claimCurrent` проверяет ревизию в той же транзакции, что и существующий claim. При необходимости вынести текущую SQL-логику в приватные методы без вложенного BEGIN. Не дублировать вычисление срока, finish или правила импорта.
- [ ] В тесте задать первый срок 60000, период 60000, включённое задание `s` и снимок `snap`. `b` — bindings реального журнала. Проверить rollback сбоя между сохранением расписания и снимка, истории и вставки claim.

```ts
b.bind(s, null, snap);
const c = b.claimCurrent(s.id, 1, 660001, 'timer')!;
assert.equal(c.slot, 660000);
b.bind({ ...s, revision: 2, timeZone: 'UTC' }, 1, snap);
assert.throws(() => b.claimCurrent(s.id, 1, 660001, 'manual'));
assert.deepEqual(b.snapshot(s.id, c.revision), snap);
assert.equal(b.states()[0].activeRunId, c.runId);
```

- [ ] `node --import tsx --test core/src/background-bindings.test.ts core/src/background.test.ts core/src/background-participation.test.ts`. Коммит `feat: bind scheduled claims to immutable workflow revisions`.

### B. Команда страницы в существующем графе

- [ ] Добавить только программе v2 необязательное `pageImport`. Проверять закрытые поля и включить в `graphGrant`, снимок, валидацию сохранённого графа. При отсутствии поля сохранить старый grant побайтно. Режим без привязанного claim отклонять до запуска. Ручной импорт доступен через «Сейчас» того же задания.

```ts
type PageImport = { version: 1; sourceId: string; accountId: string; streamId: string };
type WirePage = {
  records: { id: string; version: string; value: unknown }[];
  nextCursor: string | null;
  done: boolean;
};
type PageProof = {
  executionId: string;
  passId: string;
  pageNo: number;
  receiptDigest: string;
  done: boolean;
};
```

- [ ] Для пилотного допуска `trusted-host` требовать явного выбора владельца для канонического проекта, чистого SHA, полного графа, команды, аргументов, изоляции, области импорта и запроса. Показать риск доступа к файлам и сети. Решение хранит существующая доверенная область Harness, отдельно от недоверенного файла проекта. Хеш снимка не является разрешением. Изменение команды, кода, режима или источника требует нового выбора. Смена зоны не расширяет допуск. Не подменять недоступный project-only режимом хоста. Без доверенного локального ввода разрешение отсутствует.
- [ ] Программа использует существующий `executeProgram → runProc` с `input: JSON.stringify({ cursor })`, прежней группой, env и таймаутом команды. Для opt-in собирать stdout отдельно через onStdout без обрезки или диагностического форматирования. Предлагаемый предел одного ответа 1 MiB UTF-8, курсора 16 KiB. При переполнении прекратить накопление, отвергнуть страницу целиком. Не писать payload, курсор или сырой stderr в события, trace и итог. Отображать безопасный код ошибки, число записей и ссылку на результат. Обычные stdout/stderr вне режима не меняются.
- [ ] Проверять exit 0, отсутствие timeout, ошибок и остановки, один полный JSON-объект, поля, непустые ID/версии, допустимый JSON value, курсор и уникальность. Ключ через `canonicalStreamKey(project, sourceId, accountId, streamId)`. Тесты на обрывы, многобайтовый ввод у границы размера, повторное значение с конфликтом, повтор курсора и неполный stdout. Никакого продвижения при отказе.
- [ ] Внутренние `openPass(claim, executionId, stream)` и `commitPage(claim, executionId, pageNo, previous, wire)` используют прежние `beginImport` и `page` через общие транзакционные тела. Первый возвращает существующую привязку и checkpoint, второй — PageProof. Привязка включает passId, номер, поколение, digest входа и квитанции. Параллельные этапы даже одного run не разделяют незавершённый проход. Для финала с продвижением выполнить две записи одной транзакцией с proof.

```ts
const advance = { records: wire.records, nextCursor: wire.nextCursor, done: false };
const end = { records: [], nextCursor: null, done: true };
```

- [ ] Передать advance от previous, end от нового курсора. Пустой финал без продвижения записать один раз от previous. При непустом финале без нового курсора отказать. Проверить сбой между двумя записями, повтор того же proof и запрет подмены. Не менять `BackgroundPage` и поведение существующего `page`.
- [ ] Временный Git-проект содержит реальный закоммиченный Python. На первом запуске ожидаются две команды, позиции 3 и 5, пять различных записей. Затем пустой результат от позиции 5. Запускать проверенный абсолютный путь Python с фиксированными аргументами без shell.

```python
import json, sys
start = int(json.load(sys.stdin)["cursor"] or 0)
end = min(start + 3, 5)
rows = [{"id": str(i), "version": "1", "value": i} for i in range(start, end)]
print(json.dumps({"records": rows, "nextCursor": str(end) if rows else None, "done": end == 5}))
```

- [ ] `node --import tsx --test core/src/background-pages.test.ts core/src/harness.test.ts`. Коммит `feat: checkpoint opt-in Python pages through the graph program executor`.

### Зависимость запуска Windows от Task A

На базе `4161685` `killTree` после exit корневого процесса закрывает потоки и завершает ожидание. Обработчик close удаляет корень из `live` и PID-трекера. `killGroup`, `killAll` и `liveCount` работают с этим набором корней. Потомок, закрывший стандартные потоки, может продолжить работу после возврата `run`. Это относится также к успешному естественному выходу Python.

Шаг A, разбор страниц, миграции и транзакционные проверки B выполняются на исходной базе. Перед реальным запуском scheduled-команд в B, продолжением после аварии в C и передачей владения в D оркестратор фиксирует принятый общий SHA с Windows Job Object из Task A и проверенным источником пути и SHA-256 установленного helper. Перенос A/B на этот SHA проходит повторные регрессии. Счётчики P2, Task 1 и 2A сохраняются. Ответы внешнего сервиса остаются в 2C.

- В источнике Task A `030bdd3fbf1bc0d0328ad41599cce67a26dedd1f` `createLocalOwnerPort(dataDir, profileId, binary)` возвращает `LocalOwnerPort`. Для каждой выдачи `prepare()` возвращает `{ binary, target }`. До вызова сохранить `target.ref` (profileId, attemptId, ownerId) вместе с claim, executionId и номером команды. В общий `runProc` передать `mode: 'adapter'`, `owned: { binary, target, beforeSpawn }`, `maxBytes` до 1 MiB, `input` и таймаут команды. Синхронный `beforeSpawn` повторяет gate текущего поколения, остановки, точного grant и SHA непосредственно перед разрешением на запуск целевой программы. Такой путь требуется каждому program-этапу связанного задания. API обычных несвязанных прогонов сохраняется.
- Действующий владелец сверяет собственный `RunResult.localStop` и точную привязку StopRef. `stopReason` и код команды определяют её исход отдельно. `killGroup` запрашивает остановку. Возврат этой функции сам по себе даёт только окончание ожидания. Для восстановления `lookup(ref)` должен дать `verified`. Квитанция подтверждает локальную остановку дерева. Для фиксации страниц нужен также достоверный результат конкретной команды. При утрате одного из доказательств сохранить блокер и удержать claim/stream. Штатный shutdown отвечает успехом и закрывает журнал после завершения писателей и подтверждения остановки всех выданных деревьев. При аварийном выходе ОС освобождает lock, следующий host начинает со сверки.
- На изученном SHA вызовы создания порта находятся в тестах и fixtures. Перед подключением проверить реальный путь поставки binary через доверенный host, связку графа с `beforeSpawn` и поведение текущей принятой версии helper. Если общего SHA или привязки ещё нет, оставить исполнение C/D ожидающим зависимости. Добавить Windows-проверку обычного выхода и ручного stop с потомком, закрывшим stdio. Удерживаемый тестом HANDLE должен перейти в signaled до передачи потока или профиля. При отсутствующей квитанции после аварии ожидать карантин. Для доказательства остановки тест использует HANDLE того же процесса, а не переиспользуемое число PID.

Для отсутствующей зависимости `runScheduleNow` возвращает отказ `OWNER_UNAVAILABLE`, таймер показывает причину ожидания. Проверку готовности выполнить до `claimCurrent`, записи reserved/issued, открытия pass и запуска helper. Курсор, следующий срок, страницы и число прогонов сохраняются. Проверить этот случай на обычной установленной базе без привязанного owner. После появления зависимости разрешить одну свежую выдачу по прежнему сроку. Потеря зависимости после резерва сохраняет исходный claim для сверки. Коммиты A и чистой части B оставляют всю Task 2B в состоянии IN PROGRESS, цикл 1/6. Итоговая приёмка охватывает A–D.

### C. Выдача, остановка и восстановление

Доверенный локальный путь настройки состоит из `previewSchedule(project: string, request: string): Promise<Snapshot>` и `saveLocalSchedule(schedule: BackgroundSchedule, expectedRevision: number | null, preview: Snapshot, hostChoice: 'deny' | 'allowExact'): Promise<void>`. Они остаются внутренними до Task 3. При сохранении заново получить canonical project, чистый HEAD, сохранённый граф и grant. Сравнить с preview, не доверять переданному digest. Для пилотного Python требовать закоммиченный скрипт внутри канонического проекта, фиксировать путь и digest выбранного интерпретатора. Проверять перед каждой командой. Выбор по умолчанию deny. Отдельный `revokeLocalSchedule(id: string, revision: number): Promise<void>` отзывает допуск для дальнейших выдач, включая активный run. Внутренние настройки недоступны агенту, CLI JSON и общему реестру renderer. Сбой между записью доверия и снимка не должен разрешать несовпадающую пару.

- [ ] Добавить узкие внутренние методы HarnessService. `get` уже существует. `recoverClaim` возвращает итог проверки и не вызывает внешних сервисов.

```ts
type Recovery = 'resumed' | 'waiting' | 'passed' | 'paused' | 'quarantined';
interface GraphPort {
  beginClaim(claim: BackgroundClaim, snapshot: Snapshot): Promise<HarnessRun>;
  get(id: string): Promise<HarnessRun | null>;
  stopClaim(claim: BackgroundClaim): Promise<void>;
  recoverClaim(claim: BackgroundClaim, snapshot: Snapshot): Promise<Recovery>;
  inspectClaim(claim: BackgroundClaim): Promise<HarnessRun | null>;
}
interface LocalRuntime {
  recover(): Promise<void>;
  tick(now: number): Promise<void>;
  runScheduleNow(id: string, revision: number): Promise<string>;
  resumeSchedule(id: string, revision: number): Promise<void>;
  stopScheduleRun(id: string, runId: string): Promise<void>;
  suspend(): Promise<void>;
}
```

- [ ] `prepare` принимает внутренний runId claim. Сохранить в run необязательную связь с scheduleId, revision, slot и digest. Проверять её при чтении и до нового эффекта. При повторном begin под `queuedGraph → graphLocked` существующий совпадающий run возвращается без `advanceGraph`. Несовпадение, ошибка чтения, lock или fence исключают создание замены. Все свежие запуски через `graphStep`. Обычные begin/start не принимают чужой ID.
- [ ] В `writeAtomic` добавить опциональную синхронизацию временного файла перед rename для метаданных scheduled-графа. Сохранить исходные fence и lock протоколы. До эффекта записать начальный run, связанный маркер в SQLite, reserved/issued для executionId и номер страницы. Не объявлять JSON и SQLite одной транзакцией. Сбой flush, commit, rename или освобождения lock запрещает дальнейшую выдачу. Уже запущенного ребёнка наблюдать до завершения.
- [ ] Для каждой страницы повторно использовать путь `executeGraphProgram` с проверкой SHA и grant. В последней синхронной секции после await проверить поколение, точный claim, снимок, право и stop. Между записью issued и синхронным spawn нет await. После подтверждённого завершения команды сохранить PageProof, затем ссылку на неё и состояние границы страниц в графе. Следующая команда проходит тот же gate. Счётчик страниц не меняет cycle. Промежуточная страница не завершает этап и не запускает его соседей второй раз.
- [ ] Восстановление выполняется до обычного `get/list`, способного вызвать `inspectGraph`. Внутри прежней очереди и блокировки прочитать валидированный снимок, сверить `graphFenceFault`, storageFault и все активные executionId. Для безопасной границы страницы сохранить маркер между командами без живого ребёнка. Перед `stopForLostGraphOwners` обработать только доказанные границы. Не переопределять прежнее правило неизвестности обычной issued-команды. Недоступный lock даёт `quarantineReason` без записи в граф.
- [ ] `adoptAfterReview` вызывается только внутри проверенного перехода графа. CAS полного исходного claim, активного runId и владельца каждого незакрытого pass в одной транзакции. Передать поколение без изменения slot, revision, cursor и истории. Сверять то же доказательство после сбоя между передачей и записью JSON. Не восстанавливать выдачу только по PID, отсутствию файла или времени ожидания.
- [ ] Реализовать тестовые барьеры в отдельном worker через IPC и локальные перехваты методов. Убивать только созданный тестом core. Считать реальные вызовы Python по синтетическому журналу команд вне Git. Не добавлять production-флаги пропуска проверок.

| Место аварии                                                         | Проверяемый результат                                                                    |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Claim сохранён, создание run ещё не началось                         | Тот же runId при доказанном отсутствии начала, иначе блокировка                          |
| Записан JSON, выдача ещё не подтверждена                             | Сверка обоих хранилищ, ни одного дополнительного run                                     |
| Issued без результата, даже если spawn мог не состояться             | Нет повторного процесса. Блокер и исходная попытка доступны                              |
| После первой страницы, proof и граф сохранены, lock отпущен          | Тот же pass и executionId, продолжение с 3, итог 5, всего два запуска                    |
| После proof до записи графа                                          | Сверить точную команду и отсутствие следующей выдачи. При fence или расхождении карантин |
| После финала до finish                                               | Ни новой страницы, ни нового pass. Подтверждённый итог закрепляется один раз             |
| Повреждённый lock, fence, storageFault или живой неизвестный ребёнок | Только чтение, без удаления файлов, подмены исхода и освобождения активной выдачи        |

- [ ] `stopClaim` немедленно запрещает следующие выдачи, сериализует остановку графа и наблюдает уже выданные процессы. Сохранять реальные исходы. `finish` только после устойчивого терминального результата и проверки детей. Ожидание evidence остаётся активным. Для безопасного отказа закрыть незавершённый pass с сохранением позиции без выдуманного успешного финала. Не освобождать поток при неизвестном исходе.
- [ ] `resumeSchedule` проверяет актуальный проект, ревизию, паузу, устранение блокеров, текущие SHA и grant, отсутствие неизвестных действий и шестого неуспеха. Повторить CAS после await перед вызовом журнала. Не вызывать retry/evidence. Прямые их вызовы для связанного run также не могут обойти блокировку или породить эффект без действующего claim. Использовать participation.observe для локальных причин и снятия после подтверждённой сверки. Сохранённое решение не даёт право исполнения.
- [ ] Таймер ждёт ближайший срок с ограничением длины одного ожидания. Не опрашивать просроченные pending/paused по кругу. Старт, изменение расписания и завершение обновляют срок. На одном задании CAS и один pending. Не удерживать общую очередь на время команды. Проверить два проекта, один в карантине. Проверить гонки timer/manual, disable во время выдачи, отзыв grant перед второй страницей и stale resume после редактирования.
- [ ] `node --import tsx --test core/src/background-runtime.test.ts core/src/background-pages.test.ts core/src/harness.test.ts`. Коммит `feat: recover scheduled graph claims at verified page boundaries`.

### Уточнение интерфейсов общей базы для шагов B–D

На `4161685` `Orchestrator.previewHarnessWorkflow(workflow)` возвращает порядок этапов после validate/compile. Это проверка структуры. Она не подтверждает выбор `allowExact`. Метод `saveHarnessWorkflow` сохраняет существующее доверие графу, но не выдаёт отдельного допуска фоновой программе. В `graphGrant` оставить прежний четырёхэлементный массив программы при отсутствии pageImport. Для opt-in добавить пятый элемент с каноническим кортежем параметров страниц. Для SHA, интерпретатора и области продолжить использовать отдельный проверенный снимок BG3.4.

**Память.** В `core/src/kernel.ts` уже есть `getMemorySessionBroker(loadJob)`, `preflightStrictRoute(): never` и `closeMemoryServices(): void`. Production StrictPort отсутствует. Не создавать job из claim, не вызывать open/delegate, не передавать lease, транскрипт, книги или результат search программе. Не заменять `STRICT_UNAVAILABLE` выбором trusted-host. Проверять отсутствие неподдерживаемой маршрутизации, включая собственное поле `memoryRoute` со значением null, в исходных управляющих данных до нормализации, записи или выдачи. Пользовательские записи `WirePage.records[].value` остаются данными, не интерпретировать их как команды. Доверенный хост не обеспечивает изоляцию файлов памяти от ОС. Если задана такая изоляция, исполнение недоступно.

**Владение профилем.** Предлагаемые внутренние `Orchestrator.openOwned(opts: CoreOptions, mode: 'desktop' | 'cli'): Orchestrator` и `closeOwned(): Promise<void>` обязательны для двух production entry points. Фабрика получает journal до `new Kernel(opts)`, который настраивает глобальный трекер PID и trace. При неудаче сборки закрыть только приобретённые ресурсы. Прежний конструктор без owner для библиотечных клиентов не получает доступа к новому runtime или связанным мутациям. `CoreApi` объявлен явно в `core/src/model/api.ts`. Не добавлять в него, allowlist IPC или CLI JSON методы доверия, adoption, изменения политики и передачи сессий. Для истории достаточно прежних list/get и необязательных полей HarnessRun.

- [ ] В `core-host.ts` подписать события до recover, публиковать `methods = api(core)` после завершения восстановления. Не объявлять невозможность захвата профиля успехом. При shutdown сначала заблокировать новые вызовы и выдачу, затем дождаться подтверждения остановки детей и писателей. Только после этого вызвать `kernel.closeMemoryServices()` и закрыть journal в finally. Идемпотентное закрытие с одним общим Promise. Пока дети или писатели не подтверждены остановленными, не передавать владение другому живому host.
- [ ] В CLI сохранить `waitForSettledRun` для start, evidence и retry. Вынести существующий switch в `dispatch`, сохранить импорт исходников данной worktree. Внутри try обязательно ждать результат до finally. CLI не вызывает общий `engine.recover` и не включает таймер.

```ts
const core = Orchestrator.openOwned(opts, 'cli');
try {
  return await dispatch(core, input);
} finally {
  await core.closeOwned();
}
```

- [ ] В синтетическом профиле проверить, что preview и обычный save не дают scheduled-допуск. Содержимое strict-маршрута не проходит через таймер, историю, stderr или stdin. Конкурент с отказом не перехватывает PID tracker, не закрывает сессии владельца. Проверить ошибку команды CLI и последующее успешное открытие, включая повторный close. Сохранить все проверки strict chat и session broker.

### D. Один владелец и история

До восстановления активного задания делегировать чтение `inspectClaim`. Метод возвращает проверенный снимок без записи, выдачи или автоматической переклассификации безопасной границы как потерянного исполнения. Использовать существующие проверки и карантин графа. Применять этот путь и в коротком CLI-сеансе. Для ручной выдачи по тому же заданию нужен внутренний `runScheduleNow` с существующим допуском. Исполнитель не получает права менять допуск.

- [ ] В общем стартовом пути Orchestrator для desktop и CLI захватить журнал до первой записи профиля. Init и recover идемпотентны. Оставить прежний engine.recover для его собственных прогонов. CLI выполняет только свою явную команду без таймера или запуска посторонних заданий. Для краткого чтения не возобновлять программы. UI-host включает таймер после восстановления. Конкурент получает понятный отказ до изменений. Ошибка восстановления отдельного run сохраняет историю и не отключает остальные задания.
- [ ] В `core-host.ts` запретить вызовы изменяющих методов до готовности. На shutdown сначала запретить выдачу, затем остановить детей и завершить записи, только потом освободить journal. `scripts/harness-run.ts` закрывает журнал в finally после завершения своих операций. Не добавлять через CLI автоматическое доверие командам или owner-контекст внешнего сервиса.
- [ ] Сохранить доступ через `listHarnessRuns` и `getHarnessRun`. История содержит точную попытку, время, число страниц/записей, результат, безопасную ошибку и признак карантина. Без сырых данных и диагностического вывода страниц. В отдельном тестовом профиле офлайн подготовить расписание через настоящий core API с явным локальным выбором. Запустить utility process, проверить отсутствие второго владельца через CLI, закрыть и открыть приложение. Прочитать попытку в существующем экране. При отсутствии принятого UI отметить эту проверку открытой.
- [ ] Проверить на двух чистых профилях одинаковый допуск ручного и автоматического запуска без LLM, OpenSpec и агентных CLI. В тесте таймера `firstDue=60000, now=660001`. Десять старых сроков и последний слот 660000 дают один run, один pass, две страницы, пять записей и nextDue 720000. Повторный tick и чтение истории не создают команд. Следующий срок начинает отдельный проход с позиции 5.
- [ ] Согласовать полные проверки. Сохранить результаты регрессий принятого графа, схем 1–3, участия и памяти. Указать фактические пропуски и SHA. Коммит `feat: share the scheduled workflow owner across desktop and CLI`.

```powershell
node --import tsx --test core/src/background*.test.ts core/src/harness.test.ts core/src/memory.test.ts core/src/memorySession.test.ts core/src/instructions.test.ts core/src/chat.test.ts
npm.cmd run build:core
npm.cmd run check
npm.cmd run test:e2e -w @purpleflow/app -- background-history.spec.ts harness-workflow.spec.ts harness-graph.spec.ts
git diff --check
```

Итог 2B покрывает локальные части ACCEPT-02/11/12. Он не подтверждает автозапуск Windows, внешние операции, UI расписаний, копии или ACCEPT-13. Если потребуется вмешательство в принятые правила карантина, остановить соответствующий переход и передать оркестратору воспроизведение на принятом SHA.
