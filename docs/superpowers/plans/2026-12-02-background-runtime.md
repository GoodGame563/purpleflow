# Harness Background Runtime Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Запускать задания после входа в Windows, сохранять запросы участия, проверять копии и восстанавливать личные данные.

**Architecture:** Единственный Orchestrator внутри существующего utility process владеет заданиями, журналом запросов и общим путём запуска. Electron main обслуживает Windows, каналы доставки, выбор каталогов, публикацию снимков и установку.

**Tech Stack:** TypeScript, Node 22.18, node:sqlite, Electron, React, node:test, tsx, Playwright, Python 3, NSIS.

**Spec:** [P6, версия 1](../../specs/background-runtime.md). Прочитать также AGENTS.md и связанные решения.

## Global Constraints

- База исследования `96bdd24`. Перед началом зафиксировать SHA интеграции P2/P3/P5 и памяти. Имена новых портов ниже локальные, не обещание существующего API.
- Общих ограничений времени задачи, модельных расходов и числа параллельных агентов нет. Шесть циклов части включая первый. Автоповторов после ошибки по умолчанию нет.
- Luna 6 меняет код в отдельной ветке/worktree. Sol 6.1 проверяет SHA, отдельная Astra 6.2 проводит аудит, Terra 6.1 проверяет UI. Каждая итерация получает отдельный протокол по development-process.md. Недоступность роли блокирует приёмку.
- Команды из корня PowerShell, `npm ci` в чистой рабочей копии. Для каждой задачи сначала красный тест на отсутствующее поведение, после реализации та же команда должна пройти. Примеры ниже — тела тестов, `assert` из `node:assert/strict`. Создавать профили, часы и транспорт внутри тестов.
- Перед каждым коммитом `git add -- <точные пути задачи>`, `git diff --cached --check`, `git diff --cached`, `npm run typecheck`. Не включать чужие правки, реальные сообщения, файлы профиля или токены. Не изменять автозапуск пользователя в тестах.

## Разделение работы

1. `core/src/background` хранит расписание, блокировку и курсор.
2. `core/src/harness.ts` и `orchestrator.ts` подключают общий исполнитель, полномочия и журнал решений.
3. `app/src/main` и существующий IPC подключают Windows и редактор заданий.
4. Центр участия связывает устойчивые запросы с GUI и каналами.
5. Участники снимка в core и main обеспечивают хранение, копирование и восстановление.
6. Updater и installer закрывают остальные пути установки. Сквозная приёмка проверяет установленную сборку.

---

### Task 1. Атомарная выдача и страницы

Создать `core/src/model/background.ts`, `core/src/background/store.ts`, `core/src/background/schedule.ts`, `core/src/background/import.ts`, `core/src/background.test.ts`. Экспортировать публичные DTO в `core/src/index.ts`.

- [ ] Зафиксировать интерфейсы. Время в UTC миллисекундах, `stream` — каноническая сериализация четырёх идентификаторов BG1.

```ts
type Claim = { scheduleId: string; revision: number; runId: string; slot: number; generation: string };
type Page = { records: { id: string; version: string; value: unknown }[]; nextCursor: string | null; done: boolean };
interface Journal {
  claim(id: string, now: number, trigger: 'timer' | 'manual'): Claim | null;
  finish(runId: string, outcome: 'passed' | 'paused'): void;
  page(claim: Claim, stream: string, previous: string | null, page: Page): number;
  close(): void;
}
```

- [ ] В `background.test.ts` создать временный Journal `j` с включённым заданием `id`, первый срок 60000, период одна минута. Проверить пропуск и повтор одного события.

```ts
const first = j.claim(id, 660001, 'timer')!;
assert.equal(first.slot, 660000);
assert.equal(j.claim(id, 660001, 'timer'), null);
assert.equal(j.claim(id, 960001, 'timer'), null);
j.finish(first.runId, 'passed');
assert.equal(j.claim(id, 960001, 'timer')!.slot, 960000);
```

- [ ] Запустить `npx tsx --test core/src/background.test.ts`. Ожидается отсутствие Journal.
- [ ] Открывать `owner.sqlite` с `BEGIN EXCLUSIVE` в rollback journal до инициализации хранилищ. Отдельная `background.sqlite` с `foreign_keys=ON`, `synchronous=FULL`, schema version, UUID поколения. Все изменения через `BEGIN IMMEDIATE` и rollback при исключении. Не удалять lock-файл. Проверить на двух дочерних процессах, включая аварийный выход.
- [ ] Хранить таблицы schedules, claims, streams, records. Индекс activeRunId и проверка ревизии внутри транзакции. Новый UUID для ручного запуска до срока без изменения срока. Для наступившего срока использовать формулу, проверяя безопасные целые. Пока занят, оставить старый nextDue и выставить pending.

```ts
const slot = nextDue + Math.floor((now - nextDue) / periodMs) * periodMs;
const next = slot + periodMs;
```

- [ ] `page` сверяет claim и старый курсор, возвращает число вставленных версий. Уникальный ключ `(stream,id,version)`. Разные значения одной версии — конфликт. Пустой финал сохраняет последнюю позицию. Проверить rollback при обрыве, повтор страницы, устаревшее поколение, UTC rollback, DST, выключение во время работы и скачок на год.
- [ ] Повторить команду теста. Коммит `feat: persist schedule claims and import checkpoints`.

#### Task 1. Уточнение для цикла 4/6

- [ ] В `core/src/background.test.ts` на `efefc94` воспроизвести оба отказа BG1.1 на отдельных профилях. Использовать существующие `journal()` и `schedule()`.

```ts
for (const outcome of ['passed', 'paused'] as const) {
  const j = journal();
  j.addSchedule(schedule());
  const claim = j.claim('id', 120001, 'timer')!;
  j.finish(claim.runId, outcome);
  j.updateSchedule({ ...schedule(), revision: 2, timeZone: 'UTC' });
  assert.equal(j.claim('id', outcome === 'passed' ? 120001 : 180001, 'timer'), null);
}
```

- [ ] В `core/src/background/store.ts` читать старые сроки и состояние внутри транзакции правки. При замене сетки вычислить `maxSlot` запросом `SELECT MAX(slot) FROM claims WHERE schedule_id=?`. При наличии истории использовать `dueSlot(firstDue, periodMs, maxSlot)?.nextDue ?? firstDue`. Добавить `resumeSchedule(id: string, revision: number): void` с предикатами BG1.1 и проверкой изменения одной строки.
- [ ] Проверить pending после изменения зоны и отката часов, смену периода с совпадающим выданным слотом, отключение и включение обоими API, паузу после правки периода, устаревший и успешный resume. Сохранить тест импорта старым активным claim. Повторить `npx tsx --test core/src/background.test.ts`, проверки и независимые оценки того же SHA. Коммит `fix: preserve schedule progress and require explicit resume`.

#### Task 1. Уточнение для цикла 5/6

На `e5ddf958` после положительных оценок цикла 4 интеграционная проверка обнаружила незакрытое соединение при ошибке `PRAGMA journal_mode=DELETE` до `BEGIN EXCLUSIVE`. Предыдущий тест завершал процесс конкурента до проверки удаления файлов. Счётчик части продолжается.

- [ ] В `core/src/background.test.ts` создать отдельный `dir` через `fs.mkdtempSync`. В одном процессе воспроизвести отказ, проверить работоспособность владельца и удаление именно этого каталога в Windows.

```ts
const owner = new SqliteBackgroundJournal(dir, 0);
owner.addSchedule(schedule());
const active = owner.claim('id', 60000, 'timer')!;
assert.throws(() => new SqliteBackgroundJournal(dir, 0));
owner.finish(active.runId, 'passed');
owner.close();
const reopened = new SqliteBackgroundJournal(dir, 0);
assert.equal(reopened.claim('id', 60000, 'timer'), null);
reopened.close();
fs.rmSync(dir, { recursive: true, maxRetries: 2, retryDelay: 50 });
```

- [ ] В `core/src/background/store.ts` защищать обе операции открытия и всю настройку одним блоком обработки ошибок. Локальные ссылки присваивать сразу после успешного открытия. Вложенный `finally` обеспечивает закрытие владельца даже при ошибке очистки второй базы. Сохранить идемпотентность штатного `close`.
- [ ] Изолированным перехватом в тесте поочерёдно вызвать отказ первого открытия, PRAGMA владельца, блокировки, второго открытия, настроек журнала, проверки версии, BEGIN, миграции, смены поколения и COMMIT. Проверить закрытие каждого полученного соединения по идентичности и отсутствие чужих закрытий. После снятия отказа проверить исходные данные, повторное открытие и ограниченную очистку. Отдельно проверить ошибку отката и закрытия второй базы. Вернуть перехваты в `finally`. Сохранить межпроцессный тест.
- [ ] Повторить `npx tsx --test core/src/background.test.ts` и интеграционное воспроизведение. Коммит `fix: release journal connections on partial initialization`. Получить свежие проверки, ревью и аудит кандидата.

### Task 2. Общий путь запуска и решения

#### Task 2A. Устойчивые запросы без запуска действий

Начать на `2aa5550` с уточнением BG3.1. Task 1 остаётся принятой на цикле 5/6. 2A добавляет новые таблицы и внутренний API. Дефекты прежнего контракта отдельно возвращать оркестратору. Для 2A не требуются граф, сервис, таймер, IPC, GUI или транспорт.

Создать `core/src/background/participation.ts` и `core/src/background-participation.test.ts`. Изменить `core/src/background/store.ts`, `core/src/model/background.ts`. Публичные DTO экспортировать через `core/src/index.ts` только при необходимости. Не менять смысл методов BackgroundJournal.

- [ ] Определить внутренний `SqliteBackgroundJournal.participation: ParticipationStore`. Реализация получает существующие db, transaction и проверку currentGeneration от владельца. Никаких публичных SQL, конструктора второго журнала или выдачи разрешений.

```ts
type Source = { project: string; kind: 'adapter' | 'graph' | 'schedule'; id: string };
type Link = { runId: string; cycle: number; stageId: string; executionId: string; attempt: number };
type Blocker = {
  link: Link | null;
  scheduleId: string | null;
  reason: 'ask' | 'auth' | 'access' | 'evidence' | 'unknown' | 'conflict' | 'limit' | 'interrupted';
  bindingDigest: string;
  policyHash: string | null;
  expiresAt: number | null;
};
type Answer = 'allowOnce' | 'deny' | 'stop' | 'recheck';
type RequestState = 'open' | 'applying' | 'uncertain' | 'resolved' | 'superseded' | 'expired';
type RequestRef = { id: string; project: string; version: number; sourceSeq: number; bindingDigest: string };
type DecisionRef = { requestId: string; decisionId: string; generation: string; version: number };
type Outcome = 'applied' | 'notApplied' | 'unknown';
interface ParticipationStore {
  observe(source: Source, seq: number, blocker: Blocker | null, now: number): NeedsParticipation | null;
  list(project: string, now: number): NeedsParticipation[];
  reserve(ref: RequestRef, ownerId: string, currentPolicyHash: string | null, answer: Answer, now: number): DecisionRef;
  settle(ref: DecisionRef, outcome: Outcome, now: number): void;
  confirm(ref: RequestRef, decisionId: string, outcome: Exclude<Outcome, 'unknown'>, now: number): void;
}
```

`NeedsParticipation` содержит ref, source, blocker, state, createdAt, updatedAt, историю решений (ID, ownerId, answer, время, outcome либо null) и три строки канала со статусом `queued`. Это отдельно прочитанные DTO. `confirm` только для сверки uncertain из актуального поколения по доказательству источника. Он ничего не исполняет. В uncertain запретить любой reserve. Команда сверки в 2C получает факты, затем вызывает confirm. `applied` означает подтверждённое применение команды, не успешное завершение операции. Подтверждённые allowOnce, deny и stop завершают запрос в resolved. Снятие блокера без подтверждения ответа сохраняет unknown в истории решения. Если после сверки блокер сохраняется, `recheck` возвращает open по правилам срока. Никогда не считать применение ответа доказанным по одному изменению seq.

- [ ] В первой проверке `j` — реальный SqliteBackgroundJournal в отдельном временном каталоге. `src` — синтетический adapter key, `ask` — Blocker с reason ask, непустым SHA-256 policyHash и expiresAt 100. `now` задаётся тестом.

```ts
const p = j.participation;
const a = p.observe(src, 7, ask, 10)!;
assert.equal(p.observe(src, 7, ask, 11)!.ref.id, a.ref.id);
const d = p.reserve(a.ref, 'local-owner', ask.policyHash, 'allowOnce', 12);
assert.throws(() => p.reserve(a.ref, 'local-owner', ask.policyHash, 'deny', 12));
p.settle(d, 'unknown', 13);
assert.equal(p.list(src.project, 14)[0].state, 'uncertain');
```

- [ ] `npx tsx --test core/src/background-participation.test.ts` должен выявить отсутствие метода. Затем добавить схему 3 в существующую транзакцию миграции с поддержкой пустой БД, схем 1, 2 и повторного открытия 3. Проверить user_version и наличие обязательных структур. Сбой новой миграции сохраняет исходные таблицы, данные и версию. Текущую смену поколения расширить переводом applying старого поколения в uncertain с outcome unknown. Не менять старые claims и passes в 2A.
- [ ] Таблицы `participation_heads` (кортеж источника, seq, hash всей нормализованной проекции, текущий ID либо null), `participation_requests`, `participation_decisions` и `participation_deliveries`. PK, FK, уникальность источника и seq запроса, requestId и channel, decisionId. Применять BG3.1 в транзакции с проверкой текущего поколения. Для списка подтвердить проект, выдать и историю. Разрешить только валидированные DTO с ограниченными ID, конечными безопасными целыми, SHA-256 в lowercase hex и фиксированными перечислениями. Не сохранять неизвестные поля. Локальные ID запросов и решений генерировать randomUUID.
- [ ] `reserve` сравнивает ref, актуальный head, open, policyHash и срок атомарно. Null hash запрещает allowOnce. Для истёкшего open фиксировать expired в observe/list/reserve. Возвращать отказ после commit, чтобы исключение не отменило истечение. Ответ, уже переданный источнику, нельзя объявить неисполненным по истечению срока. Возврат в open после notApplied проверяет актуальность и срок. `settle` требует текущие decisionId, generation и version состояния applying. Поздний результат для superseded отклонить, сохранить историю и неизвестность ранее начатого ответа. Никаких изменений нового запроса.
- [ ] Проверить конфликт одного seq, старый seq после снятия, подмену проекта/попытки, hash и срока, отсутствие прав в DTO, точную границу срока и откат часов. Проверить конкурентные ответы, отзыв между чтением и reserve, unknown без права одобрить, повтор settle, reopen после reserve и отказ старого callback. Доказать отсутствие дублей трёх строк и сохранность блокера независимо от будущего выбора каналов.
- [ ] Внедрить отказ на вставке второго канала, сохранении решения и миграции 2 → 3. Проверить полный rollback и повторное открытие. Сохранить прежний импорт, курсор и активный claim. Выполнить `npx tsx --test core/src/background-participation.test.ts core/src/background.test.ts`, `npm run build:core` и проверки части. Коммит `feat: persist participation requests and fenced decision attempts`. Ревью и аудит подтверждают только хранилище.

#### Task 2A. Исправления цикла 2/6

Ревью Sol на `6f7613dc` выявило 11 отказов в 31 независимой проверке. Штатные 57 проверок журнала и участия и 30 памяти прошли. Task 1 остаётся принятой на 5/6. Исправление ограничить `core/src/background/participation.ts` и `core/src/background-participation.test.ts`. Схему и API оставить прежними.

- [ ] На отдельных профилях для каждой из семи причин вне Ask проверить отказ deny и allowOnce без записи, затем успешные stop и recheck. Для Ask проверить принятие deny с совпадающим хешем, включая null, и отказ allowOnce при null. Для всех команд проверить отказ при подмене хеша.
- [ ] Воспроизвести обе ветви сверки с существующими помощниками теста. Срок 100, ответы в 99 и ровно в 100. Сначала запустить на исходном кандидате, убедиться в ошибочном resolved.

```ts
for (const uncertain of [false, true]) {
  for (const at of [99, 100]) {
    const p = journal().participation;
    const b = blocker({ expiresAt: 100 });
    const q = p.observe(source, 1, b, 10)!;
    const d = p.reserve(q.ref, 'owner-a', b.policyHash, 'recheck', 11);
    if (uncertain) {
      p.settle(d, 'unknown', 12);
      p.confirm(p.list(source.project, 13)[0].ref, d.decisionId, 'applied', at);
    } else p.settle(d, 'applied', at);
    const row = p.observe(source, 1, b, at)!;
    assert.equal(row.state, at === 100 ? 'expired' : 'open');
    assert.equal(row.decisions[0].outcome, 'applied');
    assert.equal(row.deliveries.length, 3);
    assert.equal(row.ref.version, uncertain ? 4 : 3);
  }
}
```

- [ ] В обоих SELECT решения читать `answer`. Использовать общую функцию перехода по BG3.2 после проверки head, seq, ref, последнего решения и поколения. Проверить снятие и замену блокера до callback и после успешной сверки, перезапуск из applying, поздние callback, повтор confirm и сохранение expired при откате часов.
- [ ] В `validateHash` проверять `typeof value === 'string' && value.length === 64 && HASH_PATTERN.test(value)`. Подать строку и массив с этой строкой для policyHash, bindingDigest, currentPolicyHash и digest в ref. Проверить null только там, где он допустим. Проверить подмены типов и лишние поля в Source, Link, Blocker и обеих ссылках. После неверного observe правильный ввод с прежним seq должен создать один запрос и три канала. После неверного ответа неизменны история и версия.
- [ ] Повторить 31 независимую проверку на новом SHA в новых временных профилях. Сохранить миграции 1/2 → 3, откат частичной записи, повторное открытие и запрет старого поколения. Запустить команды ниже. Требовать прохождения всех прежних 87 целевых тестов и новых регрессий. Не подключать 2B/2C.

```powershell
node --import tsx --test core/src/background.test.ts core/src/background-participation.test.ts core/src/memory.test.ts
npm.cmd run typecheck -w @purpleflow/core
npm.cmd run build:core
npm.cmd run check
git diff --check
```

- [ ] Коммит `fix: validate participation answers and preserve unresolved rechecks`. Зафиксировать результаты на точном SHA, передать Sol и независимому аудитору.

#### Task 2A. Исправление цикла 3/6

Sol подтвердил устранение F1–F3 на `565a6d0`. Все 99 штатных целевых проверок прошли. Из 51 независимой проверки четыре выявили один дефект F4 при чтении сохранённого JSON null. Task 1 принята на 5/6. API и схема 3 неизменны.

- [ ] В `core/src/background-participation.test.ts` подготовить синтетические запросы в состояниях `open, applying, uncertain, resolved, expired, superseded` через обычные методы. Для каждого состояния подставить в собственную временную SQLite поочерёдно JSON null, массив, строку, число, boolean, неполный объект, массив вместо хеша и синтаксически неверный JSON. Перед вызовом закрыть соединение, использованное для подмены. Проверить точный код ошибки и неизменность файла данных после отказа. Для примера `file` — путь к `background.sqlite` текущего теста, `p` — его ParticipationStore.

```ts
const before = fs.readFileSync(file);
assert.throws(() => p.list(source.project, 13), {
  code: 'PARTICIPATION_BLOCKER_CORRUPT',
});
assert.deepEqual(fs.readFileSync(file), before);
```

- [ ] В `core/src/background/participation.ts` отделить обработку `observe(..., null, ...)` от `parseBlocker(json): ParticipationBlocker`. Парсить в unknown. Проверить ненулевой объект, затем применить общий строгий валидатор BG3.2. Явная ошибка с code `PARTICIPATION_BLOCKER_CORRUPT` и безопасным сообщением о повреждённом blocker относится только к разбору сохранённого значения. Не маскировать ошибки SQLite. Приведение типа и случайный TypeError при доступе к expiresAt не удовлетворяют контракту.
- [ ] Применить проверку до возврата записи из `findRequest` и при чтении списка, включая завершённые вопросы. В `core/src/background/store.ts` перед первой записью при повторном открытии схемы 3 проверить тем же парсером строки, затрагиваемые восстановлением applying/uncertain. При отказе сохранить поколение и закрыть соединения по BG1.2. Миграции 1/2 не требуют чтения ещё не созданных таблиц.
- [ ] На повреждённом текущем вопросе проверить повтор observe, снятие и замену на большей seq, reserve для open, settle для applying, confirm для uncertain. Проверить rollback списка с другим истекающим вопросом. Сопоставить байты файла и строки четырёх таблиц до и после отказа. При повреждении applying проверить отказ рестарта до смены поколения. Восстановить исходные байты поля только в тесте и подтвердить штатное восстановление.
- [ ] Положительная пара — объект с допустимыми nullable-полями, затем снятие на большей seq, повтор снятия, перезапуск и чтение исторического объекта с теми же тремя каналами. Проверить новый вопрос после снятия и отсутствие изменений прежней истории. Для снятия во время ответа сохранить неизвестность его применения.
- [ ] Выполнить `node --import tsx --test core/src/background.test.ts core/src/background-participation.test.ts core/src/memory.test.ts`. Сохранить 99 прежних проверок, добавить регрессии и повторить 51 независимую проверку в новых профилях. Согласовать с оркестратором очередь полной проверки. Коммит `fix: reject corrupt stored participation blockers before use`, затем свежие ревью и аудит точного SHA. Исполнение и подключение 2B/2C остаются за рамками исправления.

**Порядок 2B.** Для локального исполнения применять [подробный план от 03.12](2026-12-03-background-local-runtime.md) и BG3.4. Они уточняют порты, формат финальной страницы и проверки восстановления. Следующий общий раздел содержит также будущую работу 2C. Порты владельца внешних операций и AdapterService не входят в 2B.

#### Task 2B и 2C. Подключение после приёмки зависимостей

Создать `core/src/background/runtime.ts`, `core/src/background/participation.ts`, `core/src/background-runtime.test.ts`. Изменить `core/src/model/background.ts`, `core/src/harness.ts`, `core/src/model/harness.ts`, `core/src/orchestrator.ts`, `core/src/proc.ts`, `core/src/store.ts`, `scripts/harness-run.ts`. Сохранить принятые контракты графа.

- [ ] 2B зависит от принятого графа P2 и 2A. 2C дополнительно требует принятых AdapterService, P5 и проверенного native-исполнителя для записей. Закрепить фактические SHA перед работой. Внутренние порты ниже предложены для интеграции. Тип `BackgroundClaim` и методы журнала взять из `core/src/model/background.ts`. Названия и сигнатуры P3 сверить с принятым `core/src/model/adapters.ts`.

```ts
type AdapterPort = AdapterOperations & { recover(): Promise<void>; close(): Promise<void> };
type ScheduleSnapshot = { project: string; request: string; workflow: HarnessWorkflow; digest: string };
interface SchedulePort {
  snapshot(id: string, revision: number): ScheduleSnapshot;
  activeClaims(): BackgroundClaim[];
  adoptAfterReview(expected: BackgroundClaim): BackgroundClaim;
}
interface GraphPort {
  beginClaim(claim: BackgroundClaim, snapshot: ScheduleSnapshot): Promise<HarnessRun>;
  get(id: string): Promise<HarnessRun | null>;
  stopClaim(claim: BackgroundClaim): Promise<void>;
}
interface OwnerPort {
  requireOwner(project: string): AdapterContext;
}
interface Runtime {
  recover(): Promise<void>;
  tick(now: number): Promise<void>;
  resumeSchedule(id: string, revision: number): Promise<void>;
  decide(id: string, version: number, answer: 'allowOnce' | 'deny' | 'stop' | 'recheck'): Promise<void>;
  suspend(): Promise<void>;
}
```

- [ ] SchedulePort расширяет тот же журнал. Сохранять снимок вместе с ревизией задания. `adoptAfterReview` внутренний, с CAS всех полей старой выдачи и проверкой принадлежащих ей проходов по BG3.1. GraphPort реализует HarnessService. `get` использовать с учётом его восстановления после прерывания. Для снимка до восстановления добавить внутреннее чтение под существующим lock. Не заменять проверки графа восстановлением из расписания.
- [ ] OwnerPort связан с проверенным отправителем текущей команды, недоступен таймеру и агенту. Для 2B локально проверить ownerId и проект без импорта непринятых типов сервиса. Для 2C получить отдельный контекст с `source='owner'`. В `AdapterServicePorts` использовать существующие `authorizedHost, resolve, authorizeSpawn, repairTrust, trustedRetry, invokeVerified`. Пустой реестр доверенного повтора запрещает повтор.
- [ ] Добавить в сам сервис, если отсутствуют, внутренние read-only `findIntent(ctx: AdapterContext, intent: string): Promise<AdapterOperationRow | null>` и `inspectParticipation(ctx: AdapterContext, key: string): Promise<{ row: AdapterOperationRow; blocker: Blocker | null }>`. Поиск по точному кортежу S8. Сервис вычисляет хеши из собственной записи и текущей политики, при изменении блокера увеличивает seq. Изменения передавать после commit и восстанавливать сканированием при старте. Не предоставлять доступ к приватному журналу, секретам или произвольному контексту.
- [ ] Для `decide` получить fresh projection, проверить связь с цепочкой и идентичность, зарезервировать ответ в 2A. Для Ask вызвать `adapter.decide(ownerCtx, key, sourceSeq, approve)`. Для сверки `adapter.reconcile`, для остановки `adapter.stop`. Новое значение seq само по себе не доказывает исполнение. При потере ответа после reserve не пересылать approve. Проверить seq, состояние, fingerprint в сервисе и отзыв прямо перед spawn. Пока нет принятого порта, заблокировать соответствующее действие.

- [ ] В тесте `runtime` использовать журнал из задачи 1 и реальный чистый временный Git-проект. Подменить только внешний транспорт. У заранее отправленного `operationId` сверка возвращает unknown. `sends` считает реальные вызовы двойника.

```ts
await runtime.recover();
await runtime.tick(Date.now());
assert.equal(sends, 0);
await assert.rejects(runtime.decide(requestId, 1, 'allowOnce'));
assert.equal(sends, 0);
```

- [ ] Запустить `npx tsx --test core/src/background-runtime.test.ts core/src/harness.test.ts`. Ожидается отсутствие восстановления.
- [ ] Вынести назначение ID из `prepare` во внутренний путь. `beginClaim` проверяет снимок, чистую ревизию, trust и claim под блокировкой запуска. Сохранять JSON с flush до разрешения эффекта. Для графа v2 использовать `graphStep` и `executeGraphProgram`, для v1 сохранить прежнюю совместимость. Связать finish с окончательным исходом, включая evidence и retry. `tick` ждёт выдачи, не завершения всех программ. Исключать pending, paused и отключённые задания из выбора следующего таймера.
- [ ] Восстанавливать пару claim/run по BG1. Тестировать kill после claim, JSON, маркера эффекта и receipt. Скриптовый CLI того же профиля обязан получить тот же lock или отказ. Независимые проекты и несколько одновременных стадий работают при одном заблокированном.
- [ ] Добавить явный opt-in для постраничного чтения. Общий исполнитель передаёт `JSON.stringify({ cursor })` в stdin, выделяет отдельно ограниченный JSON stdout, проверяет Page и вызывает `j.page`. Сырые страницы в логи не писать. Тестовый Python для пяти записей по две за ответ:

```python
import json, sys
start = int(json.load(sys.stdin)["cursor"] or 0)
end = min(start + 2, 5)
print(json.dumps({"records": [{"id": str(i), "version": "1", "value": i}
                              for i in range(start, end)],
                  "nextCursor": str(end), "done": end == 5}))
```

- [ ] Проверить ручной запуск и запуск после десяти пропусков на свежих профилях без агентных CLI. При обрыве после страницы 1 восстановить пять уникальных записей с позиции 2. Стандартный режим программы не меняется.
- [ ] Для импорта применять `beginImport(claim, stream)` и `page(claim, stream, passId, previous, page)`. Проверить обрыв после последней страницы до завершения этапа и невозможность изменить проход из старого поколения. Коммит 2B `feat: connect scheduled imports to the shared workflow graph` после реального Python и независимых проверок.
- [ ] В 2C использовать таблицы 2A и действующий сервис. Тестировать конкурентные ответы, отзыв между выбором и отправкой, чужой проект, невозможность разрешить запрет, отсутствие P5, шестую неудачу и восстановление после сохранения ответа. Проверить сбой до сохранения key после submit, отсутствие нового intent, неизвестный write после status absent и запрет отправки при resume.
- [ ] Повторить тесты. Коммит `feat: run scheduled workflows through shared authorization and recovery`.

### Task 3. Windows и редактор заданий

Создать `app/src/main/background.ts`, `app/src/renderer/src/screens/harness/Schedules.tsx`, `app/e2e/background.spec.ts`. Изменить `app/src/main/index.ts`, `app/src/main/core-host.ts`, `app/src/main/settings.ts`, `app/src/shared/ipc.ts`, `app/src/preload/index.ts`, `app/src/renderer/src/screens/harness/HarnessScreen.tsx`, `app/src/renderer/src/screens/settings/AppTab.tsx`, `core/src/orchestrator.ts`.

- [ ] В `model/background.ts` определить публичные поля. `ScheduleView` расширяет draft полями `id, revision, nextDue, activeRunId, pending, pauseReason, workflowDigest` по BG1. История читается через сохранённую связь run → schedule.

```ts
type ScheduleDraft = { projectPath: string; request: string; minutes: number; timeZone: string; firstDue: number; enabled: boolean };
interface ScheduleApi {
  listSchedules(projectPath: string): Promise<ScheduleView[]>;
  saveSchedule(draft: ScheduleDraft, existing?: { id: string; revision: number }): Promise<ScheduleView>;
  runScheduleNow(id: string, revision: number): Promise<string>;
  resumeSchedule(id: string, revision: number): Promise<void>;
  stopScheduleRun(id: string, runId: string): Promise<void>;
}
```

- [ ] По образцу `app/e2e/harness.ts` запустить Electron с тестовым профилем. В Windows проверить закрытие через ElectronApplication `desktop`.

```ts
await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
expect(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(false);
```

- [ ] `npm run build:core`, затем `npm run test:e2e -w @purpleflow/app -- background.spec.ts`. На старом пути Electron завершится.
- [ ] Использовать `app.setLoginItemSettings` и readback через `getLoginItemSettings` с теми же path/args. Сохранить предпочтение отдельно от состояния ОС. Выделить background launch отдельно от HIDDEN для тестов. Хранить ссылку на Tray, обработать second-instance, close, before-quit, session-end и powerMonitor resume. В main отправлять пробуждение существующему host. Запуск runtime после recover, остановка таймера до shutdown.

```ts
if (trayReady && !quitting && process.platform === 'win32') {
  event.preventDefault();
  win.hide();
}
```

- [ ] Добавить только ScheduleApi в allowlist. Проверять вход и связь ID с проектом в core. На сохранении читать проверенный сценарий в core. GUI показывает область прав P3, версию, время с зоной, историю, остановку и последствия выключения. Не перезаписывать stale revision. Раскрыть режим страниц в `app/src/renderer/src/screens/harness/StageEditor.tsx`.
- [ ] Проверить файл результата Python до открытия окна, повторный запуск приложения, явный выход, отказ ОС, восстановление host. Повторить E2E. Коммит `feat: keep the Windows scheduler available after window close`.

### Task 4. Центр и каналы

Создать `app/src/main/notifications.ts`, `app/src/main/notifications.test.ts`, `app/src/renderer/src/screens/harness/Participation.tsx`, `app/e2e/participation.spec.ts`. Изменить `core/src/background/participation.ts`, `core/src/model/background.ts`, `core/src/orchestrator.ts`, `app/src/main/index.ts`, `app/src/main/settings.ts`, `app/src/shared/ipc.ts`, `app/src/preload/index.ts`, `app/src/renderer/src/App.tsx`, `app/src/renderer/src/screens/settings/AppTab.tsx`, `app/src/renderer/src/screens/harness/RunDetails.tsx`.

- [ ] Добавить `listParticipation(projectPath?: string): Promise<NeedsParticipation[]>` и `decide` из Runtime. DTO содержит поля BG3, version, state, timestamps, deliveries. Решения только из авторизованного локального UI. Внутренние методы доставки недоступны renderer.

```ts
type Notice = { code: string; kind: 'participation' | 'passed' | 'failed' | 'backupFailed' };
type Delivery = 'disabled' | 'unconfigured' | 'sending' | 'accepted' | 'failed' | 'unknown';
function publicText(n: Notice): string {
  return 'Harness · ' + n.kind + ' · ' + n.code;
}
```

- [ ] Проверить, что лишние приватные поля не попадают наружу.

```ts
const raw = { code: 'A1B2C3', kind: 'failed' as const, body: 'private fixture' };
assert.equal(publicText(raw), 'Harness · failed · A1B2C3');
```

- [ ] `npx tsx --test app/src/main/notifications.test.ts`. Ожидается отсутствие publicText.
- [ ] Проверять enum и формат локально созданного кода до форматирования. Доставка claim → sending → результат с проверкой поколения настроек. После crash sending → unknown. Учесть реальный отказ Windows и отсутствие подтверждения чтения. Заменить параллельную рассылку прежнего notify для тех же событий.
- [ ] Telegram только исходящий HTTPS к фиксированному API, запрет redirect, проверка ответа сервиса, без журналирования URL и тела ошибки. Секрет только через отдельный setter, очистить поле после ввода. Возвращать флаг настройки. Двойники отказа шифрования, смены адресата и timeout проверяют отсутствие автоматического повтора.
- [ ] Клик Windows и поиск кода открывают сохранённую попытку. В RunDetails показать события BG2, раздельные длительности, фильтры, ссылки и обезличенный экспорт по разрешённым полям. В E2E выключить все каналы, перезапустить, найти запрос, проверить ожидание, отказ и историю.
- [ ] Повторить unit и `npm run test:e2e -w @purpleflow/app -- participation.spec.ts`. Коммит `feat: preserve participation requests independently of notification delivery`.

### Task 5. Ежедневная копия и восстановление

Создать `core/src/background/snapshot.ts`, `core/src/snapshot.test.ts`, `app/src/main/backups.ts`, `app/src/main/backups.test.ts`, `app/e2e/backups.spec.ts`. Изменить `core/src/store.ts`, `core/src/storage.ts`, `core/src/services/projects.ts`, `core/src/services/chat.ts`, `core/src/harness.ts`, `core/src/orchestrator.ts`, `app/src/main/core-host.ts`, `app/src/main/index.ts`, `app/src/main/settings.ts`, `app/src/main/profile.ts`, `app/src/shared/ipc.ts`, `app/src/preload/index.ts`, `app/src/renderer/src/screens/settings/StoragePanel.tsx`.

- [ ] Определить внутренний контракт. `snapshot` выполняется в main. `preUpdate` допускается только под барьером задачи 6. GUI передаёт ID выбора системного диалога, без произвольных путей для записи.

```ts
type Purpose = { kind: 'daily' | 'manual' } | { kind: 'preUpdate'; target: string };
type Verified = { id: string; purpose: Purpose; manifestHash: string; completedAt: number };
interface Backups {
  snapshot(purpose: Purpose): Promise<Verified>;
  stageRestore(selectionId: string, key: Uint8Array): Promise<string>;
  activateRestore(profileId: string): Promise<void>;
}
```

- [ ] В тестовом профиле сохранить чат с вложением, книгу с запретом на чтение и результат. В `backups.test.ts` удалить единственный обязательный объект `artifact` после успешного снимка.

```ts
const good = await backups.snapshot({ kind: 'daily' });
await fs.promises.unlink(artifact);
await assert.rejects(backups.snapshot({ kind: 'daily' }));
assert.equal(lastSuccess().id, good.id);
```

- [ ] `lastSuccess` читает сохранённый статус из временного профиля. `npx tsx --test core/src/snapshot.test.ts app/src/main/backups.test.ts` сначала не найдёт Backups.
- [ ] Реестр BG4 обязан перечислять версии всех участников. Включить игнорируемые проектные сценарии и нужные настройки из renderer. Удалить усечение сохранённых lessons до 40 в projects, сохранить предел выборки для промпта. Проверить 41 запись, удаление временных данных и открытие старого результата без исходного worktree.
- [ ] Под барьером собрать локальный снимок, SQLite через `VACUUM INTO` вне транзакции. Удерживать объекты от удаления до конца публикации. Не замораживать на время копирования внешнюю операцию, сохранять её журнал. Тест с конкурентным изменением допускает целиком старую либо целиком новую версию.
- [ ] `randomBytes, hkdfSync, createCipheriv` из node:crypto. Ключ восстановления 32 случайных байта. Отдельный производный ключ на UUID снимка, уникальные 96-битные nonce для AES-256-GCM по номеру объекта, отдельный номер для manifest. Привязать тип, номер и UUID через AAD. Снаружи только номера объектов и служебный заголовок. Ограничить размеры до выделения памяти. Проверить теги, SHA-256 и связи повторным чтением.

```ts
await verifyStagedSnapshot(staging);
await fs.promises.rename(staging, published);
await saveSuccess(receipt);
```

- [ ] Здесь `verifyStagedSnapshot` проверяет весь набор BG4, `saveSuccess` атомарно сохраняет Verified. После сбоя между rename и статусом проверить опубликованный ID. Восстановление принимает только зарегистрированные типы и уникальные относительные имена. Отклонять traversal, reparse points, ADS, регистровые коллизии, неверный ключ, отсутствующую ACL и повреждённый manifest.
- [ ] Переключать указатель профиля атомарно после закрытия host. Проверить откат, более поздний отзыв прав и запрет повторной отправки. GUI показывает время, путь, результат, место, проверку ключа и изолированное восстановление. Проверить сутки через внедрённые часы, отсутствие папки и ENOSPC.
- [ ] Повторить unit и `npm run test:e2e -w @purpleflow/app -- backups.spec.ts`. Коммит `feat: publish verified personal snapshots and restore into a separate profile`.

### Task 6. Установка и приёмка

Изменить `app/src/main/updater.ts`, `app/src/main/index.ts`, `app/src/main/backups.ts`, `app/src/shared/update.ts`, `app/src/shared/update.test.ts`, `app/src/renderer/src/lib/update.ts`, `app/e2e/update-install.spec.ts`, `app/e2e/update-recovery.spec.ts`, `installer/src/main/application.ts`, `app/electron-builder.yml`. Создать `app/build/update-gate.nsh` и `docs/acceptance/background-runtime.md`.

- [ ] В тесте управляемой установки внедрить spies, собирающие `events`. При отказе снимка проверить отсутствие установки и возврат host.

```ts
await requestInstall();
assert.deepEqual(events, ['freeze', 'stop', 'snapshot-failed', 'resume']);
```

- [ ] `requestInstall` вызывает существующий `update:install` через тестовый desktop bridge. `npm run test:e2e -w @purpleflow/app -- update-install.spec.ts update-recovery.spec.ts` должен выявить отсутствие барьера.
- [ ] Отключить установку при выходе, убрать обещание установки «позже» при выходе. Сохранить обработку таймаута и resumeAfterInstallFailure. Барьер исключает изменение настроек и новый запуск host. Принудительный kill или ошибка остановки не подтверждают согласованность. После получения lock сверить поколение данных и завершить копию.

```ts
autoUpdater.autoInstallOnAppQuit = false;
const receipt = await backups.snapshot({ kind: 'preUpdate', target: update.version });
const current = updateState();
if (current.kind !== 'ready' || current.version !== update.version) throw new Error('Версия изменилась');
await armInstaller(receipt);
installUpdate();
```

- [ ] `armInstaller(receipt: Verified): Promise<void>` создаёт одноразовое локальное разрешение, привязанное к профилю, поколению, версии пакета и manifestHash. В NSIS до удаления старой версии вызвать проверяющий режим установленного приложения без миграций. Погасить разрешение и сохранить квитанцию для первого старта. Другие писатели заблокированы на время передачи. Отозвать разрешение при сбое или возврате к записи. Вспомогательный installer при обнаруженной установке направляет в обновление приложения. Старые версии без проверяющего режима требуют отдельного проверенного снимка до замены, иначе отказ. Чистая установка без профиля проходит отдельно.
- [ ] До стартовой миграции сверить квитанцию с фактической версией и профилем. Проверить обычный выход, прямой запуск NSIS поверх приложения, смену версии, параллельный install, недоступный каталог, отказ установки, восстановление и повторный старт.

```powershell
npm run build
npm run check
npm run test:e2e -w @purpleflow/app -- background.spec.ts participation.spec.ts backups.spec.ts update-install.spec.ts update-recovery.spec.ts harness-workflow.spec.ts
npm run dist:win -w @purpleflow/app -- --publish never
git diff --check
```

- [ ] В отдельной Windows VM поставить сборку, закрыть окно, усыпить, перезагрузить и войти. Проверить один свежий запуск, все записи, трей, второй процесс, отказ автозапуска, уведомление и копию перед обновлением между двумя версиями. Открыть восстановленный профиль без исходных артефактов. Terra проверяет читаемость и доступность всех действий при масштабировании.
- [ ] Коммит `feat: require a verified snapshot before installing Harness updates`. Протокол с SHA кандидата, версиями, критериями ACCEPT-02/11/12/16, результатами и пробелами фиксировать отдельно. Реальный Telegram проверять только при явном разрешении на конкретную отправку. Отсутствие доступа отмечать как непроверенное. Получить независимое ревью и аудит кандидата перед интеграцией.
