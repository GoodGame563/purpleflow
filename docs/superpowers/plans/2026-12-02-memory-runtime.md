# P4m Memory Runtime Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Подключить выборочную память, независимую проверку публикаций и разрешение конфликтов инструкций к строгому исполнителю Harness.

**Architecture:** Kernel управляет приватным реестром и допусками сессий. Строгий исполнитель P4 получает только разрешённую выборку через посредника. CoreApi обслуживает отдельно интерфейс владельца.

**Tech Stack:** Node 22.18 (`.nvmrc`), TypeScript, Electron, React, node:test, tsx, Playwright.

**Spec:** [memory-runtime.md](../../specs/memory-runtime.md) v1, [development-process.md](../../specs/development-process.md).

## Global Constraints

- База подготовки `96bdd24`. Перед исполнением зафиксировать SHA интеграции P1/P2/P3/P4 и сопоставить изменившиеся точки подключения. Имена ниже заданы для новой части, наличие адаптера P4 на базе не предполагается.
- Назначения по `AGENTS.md` обязательны. Если вспомогательные навыки недоступны, вести шаги по процессу проекта без установки пакетов и смены моделей.
- Luna 6 пишет в отдельной ветке `codex/memory/worker-N` и worktree. Sol 6.1 проверяет, Astra 6.2 независимо аудирует в других копиях того же SHA. Terra 6.1 проверяет Electron. Раздельные поручения и выбранная память.
- Сохранять номер цикла P4m, включая первый. Максимум шесть. Отказ возвращает замечания в спецификацию, после шестого передать владельцу SHA, историю и открытые критерии.
- Не менять зависимости, не использовать личные данные. Перед каждым коммитом `git add --` только перечисленные изменённые пути, `git diff --cached --check`, `git diff --cached`. Новое основание или исправление требует свежих проверок.
- Команды из корня worktree с подготовленными зависимостями. В модульных примерах использовать `node:assert/strict` и `node:test`. Запускать указанный тест до реализации и после неё. Сначала ожидается отсутствие экспорта или нарушение утверждения, затем успех без пропусков.

## Карта изменений

| Узел | Ответственность |
| --- | --- |
| `core/src/model/memory.ts`, `services/memory.ts` | Формат, ревизии, права, выдача и предложения |
| `core/src/services/instructions.ts` | Снимки документов, вопросы и разрешения |
| `core/src/services/memorySession.ts` | Строгие сессии, посредник, отзыв |
| `core/src/services/curation.ts` | Назначение и фиксация независимой проверки |
| `core/src/model/api.ts`, `orchestrator.ts`, `app/src/shared/ipc.ts` | Команды владельца |
| Экраны чата и Harness | Настройки, предварительный просмотр, решения, история |

---

### Задача 1. Реестр и направленные права

Создать `core/src/model/memory.ts`, `core/src/services/memory.ts`, `core/src/memory.test.ts`.
Изменить `core/src/kernel.ts` и `core/src/store.ts`. Использовать `getChat` из `core/src/services/chat.ts` для разрешённой переписки.
Вход — `opts.dataDir` и проверенные ID. Выход — `Kernel.memory: MemoryRegistry`.

```ts
type Ref = { source: string; kind: 'entry' | 'message'; id: string; version: number; hash: string };
type Grant = { mode: 'deny' | 'saved' | 'transcript' } | { mode: 'selected'; refs: Ref[] };
type Item = { ref: Ref; text: string; origin: Ref[]; requires: Ref[] };
type Lease = { token: string };
interface MemoryRegistry {
  setGrant(rev: number, reader: string, source: string, grant: Grant | null): number;
  select(lease: Lease, query: string, cursor?: string): { items: Item[]; next?: string };
  appendOwn(lease: Lease, ordinal: number, text: string): Ref;
  propose(lease: Lease, target: Ref, text: string): string;
  decideProposal(lease: Lease, id: string, accept: boolean): void;
}
```

- [ ] Начать с теста фильтра вида объекта. `matches` применяется только после проверки пары читатель–источник.

```ts
test('переписка и память разделены', () => {
  const r: Ref = { source: 'B', kind: 'entry', id: 'x', version: 1, hash: '0'.repeat(64) };
  assert.equal(matches({ mode: 'saved' }, { ...r, kind: 'message' }), false);
  assert.equal(matches({ mode: 'transcript' }, r), false);
  assert.equal(matches({ mode: 'selected', refs: [r] }, { ...r, version: 2 }), false);
  assert.equal(matches({ mode: 'selected', refs: [r] }, r), true);
});
```

- [ ] Запустить `node --import tsx --test core/src/memory.test.ts`.
- [ ] Реализовать сравнение точных ссылок и закрытое начальное состояние.

```ts
const key = (r: Ref) => JSON.stringify([r.source, r.kind, r.id, r.version, r.hash]);
function matches(g: Grant | undefined, r: Ref): boolean {
  if (g?.mode === 'transcript') return r.kind === 'message';
  if (r.kind !== 'entry') return false;
  return g?.mode === 'saved' || (g?.mode === 'selected' && g.refs.some(x => key(x) === key(r)));
}
```

- [ ] Реализовать приватную транзакцию с проверкой `rev`. При файловом варианте `memory/v1.json`, эксклюзивный писатель, копия состояния, проверка схемы, запись с flush до rename, публикация в памяти после успеха. Регистрировать инициализацию в состоянии приложения, чтобы потерю файла отличить от первой установки.
- [ ] Хранить `origin` отдельно от обязательных `requires`. Рекурсивно проверять зависимости с обнаружением циклов. `select` фильтрует до поиска, связывает курсор с запросом и ревизией. В `appendOwn` адресат и зависимости выводятся из допуска. Номер урока уникален в попытке.
- [ ] Проверить в временном каталоге A ← B, пустую выдачу C и B ← A, производную B от запрещённого C, совпадение без доступных результатов, отказ прямой записи и принятие предложения только B. Воспроизвести конкурирующую правку, рестарт, удаление, порчу файла и неуспешную фиксацию.
- [ ] Повторить модульный тест и `node --import tsx --test core/src/store.test.ts`. Коммит `feat: persist directed memory grants and versioned proposals`.

#### Регрессия повторной выдачи для цикла 5 из 6

В `core/src/memory.test.ts` на базе `17887fbd` уже есть `trackedRegistry` и `tempDir`. Проверка ниже для варианта с отказом, на этой базе второй вызов не выбрасывает ошибку. Для монотонного объединения заменить проверку отказа утверждением, что второй результат содержит C в обоих множествах.

```ts
test('повторная выдача не стирает источник C', t => {
  const m = { id: 'm1', text: 'B-marker', origin: [] as Ref[], requires: [] as Ref[] };
  const r = trackedRegistry({ dataDir: tempDir(t), readTranscript: () => [m] });
  const c = r.appendOwn(r.openLease('C', 'seed'), 1, 'C-data');
  r.setGrant(r.revision, 'A', 'B', { mode: 'transcript' });
  r.setGrant(r.revision, 'A', 'C', { mode: 'saved' });
  const a = r.openLease('A', 'read');
  m.origin.push(c);
  m.requires.push(c);
  const first = r.select(a, 'B-marker').items[0];
  first.requires[0].source = 'mutated';
  first.origin.length = 0;
  m.origin.length = m.requires.length = 0;
  assert.throws(() => r.select(a, 'B-marker'), /provenance/i);
  m.origin.push(c);
  m.requires.push(c);
  r.appendOwn(a, 1, 'derived');
  const saved = r.select(a, 'derived').items[0];
  assert.ok(saved.origin.some(x => x.kind === 'entry' && x.source === 'C' && x.id === c.id));
  assert.ok(saved.requires.some(x => x.kind === 'entry' && x.source === 'C' && x.id === c.id));
});
```

- [ ] Запустить `node --import tsx --test core/src/memory.test.ts`. Проверить отдельно изменение только `origin`, только `requires`, снятие зависимости перед `appendOwn/propose` без нового `select`, вложенное сообщение и порядок результатов X → Y → X для одного ключа. Изменённые метки не вытесняют прежние. Перестановка одинакового множества допустима.
- [ ] В `select` подготовить отдельные копии страницы и транзитивных зависимостей. После всех callback сверить ревизию, допуск и актуальные снимки, затем синхронно зарегистрировать всю выдачу. Не заменять прежний снимок последним ответом. Вложенные ссылки хранить отдельно от непосредственно выданных.
- [ ] После сохранения и рестарта проверить двух читателей A с доступом к переписке B. При отсутствии права на C урок скрыт даже после очистки меток в callback B. При исходных метках и действующих правах на C он доступен. Добавить A неиспользованный источник D и проверить, что читателю не нужен D. Исправление учитывается в текущем цикле Task 1.

#### Заключительная регрессия Task 1, цикл 6 из 6

Основание — независимый аудит `81a910c`. В `core/src/services/memory.ts` дополнить `assertCurrentOperation` проверкой поколения раскрытия либо защитить все четыре операции от повторного входа по допуску. Внешняя операция не должна перезаписывать изменения вложенной. Проверки текущей ревизии и живого допуска сохранить.

- [ ] Добавить в `core/src/memory.test.ts` однократный вложенный вызов. На `81a910c` внешняя запись завершается после выдачи C с прежним набором зависимостей. Пример для проверки поколения, включая успешную явную повторную попытку.

```ts
test('новая выдача в callback отменяет запись с прежним происхождением', t => {
  let hook: (() => void) | undefined;
  const r = trackedRegistry({ dataDir: tempDir(t), readTranscript: () => {
    const once = hook;
    hook = undefined;
    once?.();
    return [{ id: 'm', text: 'first', origin: [], requires: [] }];
  } });
  r.appendOwn(r.openLease('C', 'c'), 0, 'second');
  r.setGrant(r.revision, 'A', 'B', { mode: 'transcript' });
  r.setGrant(r.revision, 'A', 'C', { mode: 'saved' });
  const a = r.openLease('A', 'a');
  assert.equal(r.select(a, 'first').items.length, 1);
  const rev = r.revision;
  let delivered = false;
  hook = () => { delivered = r.select(a, 'second').items.length === 1; };
  assert.throws(() => r.appendOwn(a, 0, 'result'), /exposure/i);
  assert.equal(delivered, true);
  assert.equal(r.revision, rev);
  assert.equal(r.select(a, 'result').items.length, 0);
  r.appendOwn(a, 0, 'result');
  assert.deepEqual(r.select(a, 'result').items[0].requires.map(x => x.source).sort(), ['B', 'C']);
});
```

- [ ] Для запрета повторного входа проверять конкретную ошибку вложенного вызова и `delivered === false`. Если callback перехватил отказ, внешняя запись может завершиться с B. Проверить освобождение блокировки после исключения и успешное последующее чтение C.
- [ ] В `propose` выбрать запись другого чата и сообщение B, затем вызвать вложенное чтение C во время перепроверки B. При выдаче C не создаётся предложение. После явного повтора оно содержит C. В `decideProposal` вызвать вложенное чтение на допуске владельца при проверке авторской зависимости. При выдаче сохранить `pending` и прежнюю версию цели.
- [ ] В `select` воспроизвести вложенное чтение через обязательную зависимость сообщения. При успешной вложенной выдаче внешняя страница отклонена без частичных снимков. Проверить независимый допуск, отсутствие переноса между ними, сохранение запрета на C у следующего читателя и отсутствие автоматических повторов.
- [ ] Запустить `node --import tsx --test core/src/memory.test.ts core/src/store.test.ts`. Передать новый SHA Sol и независимой Astra. При отрицательном результате шестого цикла остановить эту часть и передать владельцу историю и открытые критерии. Независимая работа продолжается.

### Задача 2. Снимок инструкций и блокировка действия

Создать `core/src/services/instructions.ts`, `core/src/instructions.test.ts`.
Изменить `core/src/model/memory.ts`, `core/src/services/memory.ts`, `core/src/model/harness.ts`, `core/src/harness.ts`.
Вход — документы из приватного реестра и выбор этапа. Выход — ID неизменного снимка в попытке и состояние допуска действия.

```ts
type Level = 'stage' | 'project' | 'global';
type Rule = { doc: string; level: Level; key: string; scope: string; value: string };
type Doc = { id: string; version: number; hash: string; source: string; level: Level; text: string; rules: Rule[] };
type Choice = { enabled: string[]; disabled: string[]; extra: string };
type Action = { attempt: string; snapshot: string; orderHash: string; effectHash: string };
type Gate = { state: 'ready' | 'denied' } | { state: 'waiting'; question: string };
```

- [ ] Написать тест `strongest(group: Rule[]): Rule[]` на одну непустую группу ключа и области.

```ts
test('порядок ввода не определяет приоритет', () => {
  const g: Rule = { doc: 'g', level: 'global', key: 'format', scope: 'report', value: 'txt' };
  const s: Rule = { ...g, doc: 's', level: 'stage', value: 'md' };
  assert.deepEqual(strongest([s, g, { ...g, level: 'project' }]), [s]);
});
```

- [ ] Запустить `node --import tsx --test core/src/instructions.test.ts`.
- [ ] В `compile(docs: Doc[], choice: Choice): { active: Doc[]; rules: Rule[] }` отклонить неизвестные ID и пересечение списков. Добавить `extra` как документ этапа. Для каждой группы сохранить максимальный уровень и все основания выбора.

```ts
function strongest(group: Rule[]): Rule[] {
  const rank = { global: 0, project: 1, stage: 2 };
  const best = group.reduce((n, r) => Math.max(n, rank[r.level]), -1);
  return group.filter(r => rank[r.level] === best);
}
```

- [ ] В реестре реализовать `gate(action: Action): Gate` и `answer(rev: number, question: string, allowOnce: boolean): number`. Хеши вычислять в ядре из сохранённого приказа и нормализованного действия. Сопоставлять реальные параметры с действующими правилами. Смысловую проверку поручения и плана строгим адаптером привязать к хешам снимка, поручения и плана. Новое действие вне проверенного плана требует повторной проверки. Для каждого найденного расхождения проверить цитату и версию документа, записать затронутые действия. Разные значения одного уровня в применимой области также требуют уточнения.
- [ ] При корректной пустой выборке расхождений и соблюдении формальных правил вернуть `ready` без вопроса. Проверить в тесте совместимую текстовую инструкцию и два последовательных действия без ответа человека. При конкретной неоднозначности вернуть `waiting` только для зависимых действий. Ошибка адаптера или неверная цитата приостанавливает проверку с возможностью повтора.
- [ ] В снимке сохранить версии, тексты и выбор. В P2 переводить только затронутый узел в ожидание без расхода повторной попытки. Состояние `ready` перепроверять и погашать атомарно перед исполнением вместе с проверкой прав в задаче 3.
- [ ] Тестировать сохранение совместимого ключа, выключение документа, изменение шаблона, молчание и перезапуск, отказ, повтор ответа и смену аргументов. Счётчик спорного эффекта остаётся 0, независимого равен 1, после согласия спорный равен 1 даже при повторной доставке.
- [ ] Повторить модульный тест и `node --import tsx --test core/src/harness.test.ts`. Коммит `feat: snapshot stage instructions and gate conflicting actions`.

#### Исправления Task 2 после ревью `5c7cd24`, цикл 2 из 6

Основание — запись оркестратора по итоговому сообщению Sol. Принятая Task 1 (`90b22c`, цикл 6) остаётся без изменения статуса. В Task 2 проверить модульные контракты инструкций и порта внешних данных. Доступность инструментов в реальном исполнителе и обязательные ограничения ядра проверяет P4. Нового обязательного поля выбора документов не требуется.

- [ ] В `core/src/services/memory.ts` применять `validateDependency` к обеим коллекциям `transcriptFor` после копирования. В `core/src/memory.test.ts` дать A доступ к переписке B с внешним X в обоих множествах. С разрешением на X сообщение выдаётся, урок наследует X. При отзыве сообщение и урок скрыты.
- [ ] В `select` и методах записи перенести финальную локальную проверку за все внешние вызовы. Контрольная последовательность для одного контекста ниже. При двух контекстах обе внешние проверки предшествуют локальной.

```ts
assertExternalRevision(externalContext, policyRevision);
assertCurrentOperation(lease, session, operationRevision);
```

- [ ] Из последнего `externalPolicy.revision` изменить A ← B на `deny`, вернув прежнюю строку поколения. Ожидать отказ до выдачи B, без нового снимка. Проверить закрытие допуска и повторный вход `recordRead` через тот же callback.
- [ ] До первого callback скопировать входные ссылки и зависимости. В `allowed` и `revision` выдавать отдельные копии контекста на каждый вызов. При проверке X изменить в callback читателя A на B, попытку и ресурс. Для следующего Y, разрешённого только B, ожидаются исходная пара A/попытка и отказ без регистрации. Проверить также изменение массива входных зависимостей через замыкание.
- [ ] В `core/src/services/instructions.ts` захватить проверенную частную копию действия и ключ до `evaluate`. После анализа не вычислять ключ из исходного аргумента. В `core/src/instructions.test.ts` анализатор меняет `action.effect` через замыкание и свой вход. При разрешении исходного действия изменённое не может оказаться погашенным. Повтор с изменёнными аргументами проходит собственную проверку, в том числе после рестарта. Проверить отказ при изменении ревизии в анализаторе.
- [ ] Запустить `node --import tsx --test core/src/memory.test.ts core/src/instructions.test.ts core/src/store.test.ts` и `npm run typecheck -w @purpleflow/core`. Сохранить результаты и передать новый SHA на независимые проверки.

### Задача 3. Сессия, потомок и отзыв

Создать `core/src/services/memorySession.ts` и `core/src/memorySession.test.ts`.
Изменить `core/src/services/{memory,chat,projects,agents}.ts`, `core/src/model/{chat,memory}.ts`, `core/src/kernel.ts`, `core/src/harness.ts`.
Вход — реестр, `Action` и проверенный адаптер P4. Выход — локальные функции посредника.

```ts
type ChildInput = { order: string; selected: Ref[] };
interface SessionBroker {
  open(chat: string, attempt: string, snapshot: string): Promise<Lease>;
  delegate(parent: Lease, input: ChildInput): Promise<Lease>;
  dispatch(lease: Lease, action: Action): Promise<Gate>;
  invalidate(source: string): Promise<void>;
}
```

- [ ] Написать тест запрета позднего ответа. `receive` проверяет допуск после ожидания и применяет синхронную транзакцию.

```ts
test('отзыв между вызовом и ответом исключает запись', async () => {
  let live = true;
  const saved: string[] = [];
  const done = receive(Promise.resolve('marker'), () => live, s => { saved.push(s); });
  live = false;
  await assert.rejects(done, /STALE/);
  assert.deepEqual(saved, []);
});
```

- [ ] Запустить `node --import tsx --test core/src/memorySession.test.ts`.
- [ ] Применить проверку к завершению и каждому фрагменту потока. В `live` проверить состояние попытки, поколение, цепочку родителей и ссылки.

```ts
async function receive<T>(reply: Promise<T>, live: () => boolean, commit: (value: T) => void) {
  const value = await reply;
  if (!live()) throw new Error('STALE');
  commit(value);
}
```

- [ ] Привязать токен к каналу P4 в ядре. Проверить изоляцию и новую сессию до передачи контекста. Без адаптера вернуть `STRICT_UNAVAILABLE`. Зарегистрировать раскрываемые источники перед отправкой. Проверить инструкцию, доступ и лимиты также перед каждым инструментом и выдачей файла.
- [ ] Развести пути `turn`, `historyBlock`, `compactChat`, `nameChat`, `chatToTask` и `learn`. Убрать неявные знания проекта. Для строгих сессий исключить все варианты resume и доступ к `readChatFile` владельца. Метки хранить с сообщением, отсутствие меток закрывает повторную передачу. В результате хода принимать `lessons: string[]` и сохранять через `appendOwn`.
- [ ] При изменении политики фиксировать поколение в той же транзакции. `invalidate` останавливает затронутые процессы и ожидает подтверждения. Рестарт без подтверждённой очистки среды запрещает новый запуск. При удалении чата сначала аннулировать источник.
- [ ] В тестовом адаптере записать фактические входы. Проверить маркеры родителя, выбранной и невыбранной записи, отзыв во время генерации и вложенное делегирование. Следующая попытка получает новый ID. Проверить запрет старой сводки и позднего эффекта, отсутствие маркеров в логах и публичном `run.json`.
- [ ] Повторить тест и `node --import tsx --test core/src/chat.test.ts core/src/agents.test.ts core/src/services.test.ts`. Коммит `feat: bind strict sessions to revocable memory access`.

#### Порт данных для Task 2 и P4

В `core/src/model/memory.ts` расширить тип элементов `origin/requires` до `MemoryDependency`, сохранив `Ref` для чатовых объектов и `Grant`. В `services/memory.ts` использовать существующие транзакции, учёт выдач и проверку замыкания. Миграция сохраняет все прежние ссылки. Старый читатель схемы должен отклонять неизвестные виды.

```ts
type ExternalRef = {
  kind: 'external'; source: string; account: string; resource: string;
  version: string; hash: string;
};
type MemoryDependency = Ref | ExternalRef;
type ExternalAccessContext = { reader: string; attempt: string };
interface ExternalPolicy {
  revision(context: ExternalAccessContext): string;
  allowed(context: ExternalAccessContext, ref: ExternalRef, purpose: 'read' | 'publish', recipient?: string): boolean;
}
interface ExternalExposure {
  recordRead(lease: Lease, ref: ExternalRef, requires?: MemoryDependency[]): void;
}
```

- [ ] `Kernel` связывает `ExternalPolicy` с действующей политикой подключения/инструмента и областью задания. ID непрозрачны, без секретов. При отсутствии актуального удостоверенного решения вернуть отказ. Запросить обновление у адаптера вне транзакции, перед выдачей сверить поколение. Не применять к внешним ссылкам исключение для своего чата.
- [ ] `dispatch` проверяет правила Task 2 до действия. Посредник P4 проверяет право до запроса, получает ссылку с хешем фактического результата от доверенного адаптера, вызывает `recordRead` до выдачи каждого результата. Метод сверяет права, версию и снимки. Ошибка подавляет выдачу. Агент и IPC владельца не задают метки. Изменить обработку `requires` в сообщениях, предложениях и публикациях, включая проверку исходной политики при чтении и переносе.
- [ ] В `core/src/memorySession.test.ts` использовать синтетический ресурс X и доступный, но непрочитанный Y. После чтения X урок требует X, не требует Y. Право на чат без X не открывает урок, при праве на X урок доступен. Проверить отзыв между запросом и ответом, смену аккаунта, отсутствие адаптера и обратный порядок завершения двух чтений. Без разрешения на перенос X кандидат остаётся приватным.

### Задача 4. Публикация через независимого куратора

Создать `core/src/services/curation.ts` и `core/src/curation.test.ts`.
Изменить `core/src/model/memory.ts`, `core/src/services/{memory,memorySession}.ts`, `core/src/kernel.ts`.
Вход — сохранённый `Ref`, текущий мандат, проверенный каталог и отдельная сессия P4.

```ts
type Assignment = { candidate: string; version: number; digest: string; policy: number;
  nonce: string; authorSession: string; reviewerSession: string; model: string };
type Verdict = { decision: 'approve' | 'reject'; reason: string };
type Outcome = 'blocked' | 'published' | 'rejected' | 'stale' | 'unavailable';
interface Curation {
  nominate(lease: Lease, lesson: Ref, evidence: Ref[]): string;
  review(candidate: string): Promise<Outcome>;
  retract(rev: number, publication: Ref): number;
}
```

- [ ] Проверить отдельность фактической сессии. Совпадение модели допустимо.

```ts
test('куратор обязан работать в отдельной назначенной сессии', () => {
  assert.equal(independent('a', 'a', 'a'), false);
  assert.equal(independent('a', 'b', 'c'), false);
  assert.equal(independent('a', 'b', 'b'), true);
});
```

- [ ] Запустить `node --import tsx --test core/src/curation.test.ts`.
- [ ] Проверить идентичность канала по данным ядра. Не брать роль, ID и модель из JSON вердикта.

```ts
function independent(author: string, assigned: string, actual: string): boolean {
  return !!author && !!assigned && assigned === actual && author !== actual;
}
```

- [ ] `nominate` принимает собственный урок, включая производный, и доступные автору свидетельства. Ядро вычисляет транзитивные `origin` и `requires`. `review` проверяет доступ автора, мандаты всех источников и разрешённую выборку куратора. При запрещённом переносе вернуть `blocked`, сохранить приватного кандидата и не отправлять его модели. При разрешённом зафиксировать назначение до вызова. Сверять провайдера и модель с каталогом. Нет выбора в каталоге — `unavailable` без замены. Ответ валидировать по точной схеме с непустым ограниченным основанием.
- [ ] Под транзакцией сравнить полное назначение, действующие права, версию и хеш кандидата со свидетельствами. Погасить nonce и атомарно записать решение с публикацией. В публикации сохранить все `origin` и `requires`. При чтении проверить состояние публикации, подключение общего источника, действующие мандаты, запрет на исходный чат и права читателя на все заимствованные зависимости.
- [ ] Проверить урок A со свидетельством B, зависящим от C. Читатель с подключённой общей памятью и правами на B и C получает урок. Без доступа к C поиск, сводка и файл не раскрывают урок. При закрытом мандате C кандидат остаётся приватным даже при одобрении.
- [ ] В тестах проверить недоступное свидетельство, самопроверку, отклонение, таймаут, смену модели, редакцию урока, отзыв мандата между вызовом и ответом, дубль и рестарт. До одобрения общий поиск пуст, после одобрения одна запись, после отзыва снова пуст. Отключение ревью сценария не меняет результат.
- [ ] Повторить модульный тест и `node --import tsx --test core/src/memory.test.ts`. Коммит `feat: require independent version-bound approval for shared lessons`.

### Задача 5. Управление владельца и проверка в Electron

Создать `app/src/renderer/src/screens/MemoryPanel.tsx`, `app/src/renderer/src/screens/harness/InstructionPanel.tsx` и `app/e2e/memory.spec.ts`.
Изменить `core/src/model/{memory,api}.ts`, `core/src/orchestrator.ts`, `core/src/index.ts`, `app/src/shared/ipc.ts`, `app/src/renderer/src/screens/Chat.tsx` и `app/src/renderer/src/screens/harness/HarnessScreen.tsx`.
Проверить существующий мост `app/src/main/index.ts` и `app/src/preload/index.ts`.
Вход — методы задач 1–4. Выход — типизированные команды только доверенного окна.

```ts
type OwnerCommand =
  | { op: 'grant'; reader: string; source: string; grant: Grant | null }
  | { op: 'mandate'; source: string; enabled: boolean }
  | { op: 'curator'; provider: string; model: string }
  | { op: 'retract'; publication: Ref }
  | { op: 'answer'; question: string; allowOnce: boolean }
  | { op: 'document'; id: string; source: string; level: Level; text: string; rules: Rule[] };
type OwnerView = {
  rev: number;
  grants: { source: string; grant: Grant }[];
  effective: Ref[];
  docs: Doc[];
  curator: { provider: string; model: string; available: boolean };
  mandate: boolean;
  questions: { id: string; order: string; quote: string; source: string; difference: string; scope: string }[];
  history: { id: string; status: string; detail: string; sources: Ref[] }[];
};
interface MemoryOwnerApi {
  memoryView(chat: string): Promise<OwnerView>;
  memoryChange(rev: number, command: OwnerCommand): Promise<number>;
  memoryPage(source: string, cursor?: string): Promise<{ items: Item[]; next?: string }>;
  instructionPreview(stage: string, choice: Choice): Promise<{ rev: number; active: Doc[]; rules: Rule[] }>;
}
```

- [ ] Написать сценарий первого открытия с теми же `launch`, `makeSandbox` и `quit`, что в `app/e2e/chat.spec.ts`.

```ts
test('новый чат показывает изоляцию до отправки', async () => {
  const l = await launch(makeSandbox());
  try {
    const p = l.page;
    await p.getByRole('button', { name: 'Создать', exact: true }).click();
    await p.getByRole('menuitem', { name: /Чат/ }).click();
    await p.getByRole('button', { name: 'Память', exact: true }).click();
    await expect(p.getByText('Только память этого чата', { exact: true })).toBeVisible();
  } finally {
    await quit(l);
  }
});
```

- [ ] Запустить `npm run build:core` и `npm run test:e2e -w @purpleflow/app -- memory.spec.ts`. Ожидается отсутствие кнопки.
- [ ] Экспортировать DTO и расширить CoreApi. В `CORE_METHODS` включить только четыре команды. Проверить доверенный sender/frame, явный список методов и точные схемы аргументов в ядре. Отклонить неизвестные поля, пути вместо ID, чужой токен, недопустимый режим, слишком большие списки и устаревшую ревизию.

```ts
const memoryMethods = {
  memoryView: true, memoryChange: true, memoryPage: true, instructionPreview: true,
} satisfies Record<keyof MemoryOwnerApi, true>;
```

- [ ] В панели показать направление, три режима, точные версии, запрет, отзыв, итог, историю предложений и ссылку на источник. Раздельно настроить постоянную политику переноса для каждого источника и модель. Показать причину блокировки кандидата без запроса ручного одобрения урока. Показать фактический исход остановки и предупреждение о ранее отправленном контексте.
- [ ] Выбор `Choice` сохранять в профиле этапа через действующий API сценария. До запуска показать документы, версии и приоритет. Если ревизия просмотра изменилась, запросить новый просмотр. Вопросы и историю читать из ядра, без оптимистического снятия блокировки.
- [ ] Расширить e2e до A/B/C, перезапуска, изменения документа, отказа и разового ответа, смены куратора и недоступной строгой среды. Проверить отказ вызова команд владельца из недоверенного содержимого и отсутствие API самоодобрения.
- [ ] Повторить сборку и e2e, затем `npm run check`. Коммит `feat: expose memory policy and instruction decisions in Electron`.

## Приёмка интеграционного SHA

- [ ] Выполнить `git diff --check 96bdd24..HEAD`, `npm run build`, `npm run check` и `npm run test:e2e`. Записать коды завершения, прежние сбои и пропуски отдельно.
- [ ] На реальном P4 создать тестовые A/B/C с разными маркерами. Проверить запрет чтения через поиск, сводку, файловый инструмент, копию данных и соседний каталог. Отозвать доступ при активном вызове. Проверить остановку и чистый следующий запуск. Повторить с потомком и соседним этапом.
- [ ] С тестовым производным уроком и разрешённым переносом провести реальную проверку выбранной модели. Записать ID разных сессий, модель, версию, результат, наличие публикации только при одобрении. Сравнить выдачу читателям с доступом к зависимости и без него. Отозвать мандат зависимости и проверить исчезновение урока из обеих выборок. При отсутствии среды или модели указать непроверенный критерий.
- [ ] Terra проверяет в Electron русские подписи, управление клавиатурой, длинную цитату, переключение чата, ширину окна, состояние ожидания после рестарта и независимую ветку. Сохранить снимки с искусственными данными.
- [ ] Sol и отдельная Astra сопоставляют свидетельства с таблицей приёмки спецификации. В отчётах указать P4m, цикл, SHA, версии спеки и адаптера, вердикты и пути артефактов. Передать оркестратору незакрытые критерии.
