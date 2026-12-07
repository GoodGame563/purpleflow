# Программные адаптеры P3/P5. Implementation Plan

> Для исполнителей действует [процесс Harness](../../specs/development-process.md) и [AGENTS.md](../../../AGENTS.md). Отмечать шаги после проверки. Дополнительные навыки Superpowers не требуются.

**Цель** — подключить локальный сторонний пакет через Windows GUI и восстановить результат записи после потери ответа.
**Архитектура** — Kernel владеет одним AdapterService и журналом профиля. Orchestrator передаёт этот экземпляр HarnessService. Тонкий CLI обращается к работающему desktop, операции выполняются без модели.
**Стек** — TypeScript, Node, Python, Electron utilityProcess, React, node:test, Playwright.
**Спецификация** — [program-adapters.md](../../specs/program-adapters.md), критерии A1–A8. Форматы и пределы здесь — техническое предложение в рамках ADAPT-01–03.

## Общие ограничения

- База плана `96bdd24`. Перед реализацией взять принятый SHA P2a и проверить интерфейсы по `docs/specs/workflow-graph.md`. В базе плана v2 ещё проектируется.
- Не менять старые графы, Forge, MCP, проверки разработки `stages/checks.ts` и правила Git. Внешние сервисы не подключать. P4 и фоновый P6 имеют отдельную приёмку.
- Подготовка Astra 6.2, код Luna 6 в отдельной ветке/worktree, ревью Sol 6.1, аудит другой сессией Astra 6.2, экран проверяет Terra 6.1.
- Для каждой части сохранить SHA, результаты тестов, замечания, номер цикла. После исправлений повторить независимые проверки. Первый цикл входит в шесть. После шестого отказа остановиться с причинами.
- Порядок задач последовательный. Коммитить только явно перечисленные изменённые файлы задачи после просмотра diff. Тесты ядра размещать в корне `core/src` по glob проекта.
- Команды PowerShell из корня worktree. Сначала применить PATH ниже и проверить `node -v` (v22.23.5), `python --version`, `git status -sb` и `npm ci`. Под Node 20 есть сбой glob тестов. Требовать exit 0 кроме ожидаемой красной проверки.
- В блоках тестов `assert` из `node:assert/strict`. Функции стенда определены в задачах 2–4. Все его файлы и профили создавать во временной папке вне репозитория.

```powershell
$env:Path = "$HOME\.codex\tools\node-v22.23.5-win-x64;$env:Path"
function U($name) { npx --no-install tsx --test "core/src/adapter-$name.test.ts" }
function E { npm run test:e2e -w @purpleflow/app -- program-adapters.spec.ts }
```

## Задача 1. Пакет, схема и неизменяемая ревизия

Создать `core/src/model/adapters.ts` (публичные типы), `core/src/adapters/schema.ts` (валидатор), `core/src/adapters/packages.ts` (копии), `core/src/adapter-schema.test.ts`.
Экспортировать типы через `core/src/types.ts` и `core/src/index.ts`. Ни React, ни исполняемый код пакета при регистрации не загружать.

- [ ] Задать красный тест строгого ввода и канонизации. Запустить `U schema`. Ожидать отсутствия валидатора.

```ts
const s = {type:'object', properties:{n:{type:'integer'}}, required:['n'], additionalProperties:false}
assert.equal(validate(s, {n:0}), null)
assert.equal(validate(s, {n:'7'})?.path, '/n')
assert.equal(validate(s, {n:7,x:1})?.path, '/x')
assert.equal(canonical({b:[2,1],a:false}), '{"a":false,"b":[2,1]}')
```

- [ ] Реализовать привязанный к версии протокола манифест. Ниже допустимый минимальный пример. Отсутствие status или отмены явно показывать.

```json
{
  "protocol":1,"id":"sum","version":"1.0.0","title":"Сумма",
  "runtime":"python","entry":"sum.py","files":["sum.py"],"args":[],
  "dependencies":[],"secretNames":[],
  "config":{"type":"object","properties":{},"required":[],"additionalProperties":false},
  "operations":[{
    "id":"add","title":"Сложить","access":"read","capability":"generic.read",
    "input":{"type":"object","properties":{"x":{"type":"integer"},"y":{"type":"integer"}},"required":["x","y"],"additionalProperties":false},
    "output":{"type":"object","properties":{"sum":{"type":"integer"}},"required":["sum"],"additionalProperties":false},
    "secrets":{"preflight":[],"execute":[],"status":[]},
    "timeoutMs":30000,"retry":{"intervalMs":1000,"limit":3},
    "status":false,"events":[],"idempotency":"none","cancelOperation":null,"artifacts":["receipt"]
  }]
}
```

- [ ] `parseManifest(bytes:Uint8Array):Manifest` отклоняет невалидный UTF-8, повтор ключа JSON, лишние поля, неизвестные значения и ссылки на отсутствующие ID. Возвращать код и JSON Pointer без значения.
  `access=read|write`, `idempotency=none|key`, события из задачи 2. Отмена указывает на иной write с обязательным строковым `targetKey`. Проверять принадлежность целевой операции и адресата.
  Обязательная `capability` для read имеет формат `<domain>.read`. Домены `generic, git, site, mail, trade`. Для write допустимы `git.push, git.pr, git.ci, git.merge, trade.submit, trade.cancel` либо `generic.<id>, site.<id>, mail.<id>` кроме read.
  Проверять соответствие access, домена и действия. Для неизвестного сервиса применим generic, для известного доменного действия подмена на generic запрещена. Владелец подтверждает назначение при выдаче доверия. Ложь доверенного процесса о своих действиях программно не исключена.
  `dependencies` — уникальные строковые ID проверок пакета. `timeoutMs` от 100 до 3600000 на процесс, `intervalMs` от 1000 до 60000, `limit` от 0 до 5 дополнительных попыток.
- [ ] `validate(schema:unknown,value:unknown):Issue|null` проверяет обе структуры по закрытому подмножеству из спеки. Запретить prototype-ключи, небезопасные integer, NaN, Infinity, повтор required, глубину выше 16.
  `canonical(value:Json):string` рекурсивно кодирует отсортированные пары, без localeCompare. В массивах порядок исходный. `Json` — конечное дерево JSON.
- [ ] `inspect(directory:string,runtimePath:string|null):Promise<Preview>` читает статически. `install(preview:Preview):Promise<string>` пересчитывает digest, возвращает его после публикации.
  Preview содержит манифест, directory, runtimePath, хеши файлов, интерпретатора и итоговый digest. Проверять выбранный абсолютный python.exe/node.exe, для native — null и entry пакета.
  Для entry/files запретить абсолютные пути, `..`, ADS, имена устройств и различия только регистром. Для источника и назначения проверять сегменты и открытый файл на reparse points, hardlinks и выход realpath до записи.
  Статические args — строки без U+0000 в пределах размера манифеста. Не нормализовать их как пути. Показать массив до доверия. Изменение меняет digest. Динамический ввод только через stdin. Флаги до entry запрещены пакету, иначе `-c`, `-e` или загрузчик могут заменить код.
- [ ] Читать ограниченно, максимум 256 КиБ manifest, 256 файлов и 64 МиБ копии. Зафиксировать digest как SHA-256 канонического массива хешей manifest, runtime с путём и пар [путь, хеш] по порядку путей.
  Публиковать в `dataDir/adapters/packages/<digest>`. При совпадении идентификатора повторно проверить готовую копию. Каталог не должен находиться внутри репозитория.
- [ ] В `packages.ts` сохранить при проверке пути снимок корня, каждого сегмента и файла через `lstatSync(path,{bigint:true})`, включая тип, `dev` и `ino`. Проверить realpath и отсутствие перенаправлений. Передать снимок в `readCheckedFile` для manifest, файлов пакета, runtime и установленной копии.
  До чтения сравнить `fstatSync(fd,{bigint:true})` с исходным файлом по `dev,ino`. Требовать обычный файл, `nlink===1n` и соблюдение лимита. Несовпадение или недостоверный идентификатор блокирует чтение. Читать ограниченно через тот же fd.
  После чтения повторить fstat, проверки типа, identity и nlink. Сверить размер, число прочитанных байтов, mtimeNs и ctimeNs файла. Повторно проверить путь и идентичность всей цепочки. При расхождении — `PACKAGE_CHANGED` без результата. В finally закрыть fd.
  В install записывать только полученные этим способом байты с проверенным хешем через `wx`. Не переоткрывать источник по имени через copyFile. Создать уникальный временный каталог в защищённой части профиля. Проверить цепочку назначения перед созданием, записью и публикацией. До rename проверить всю копию. Очистка допустима только для своего подтверждённого каталога.
- [ ] Регрессия F4 в `U schema` на Windows. Повторить стенд Sol с двумя временными файлами одинаковой длины и перенаправлением подкаталога только на время открытия. Исходный путь уже восстановлен к моменту fstat. Проверить `PACKAGE_CHANGED` до чтения чужих байтов, отсутствие preview и опубликованной копии. Вернуть тестовые подмены в finally. Обычная установка после снятия подмены проходит.
- [ ] Проверить смену кода между просмотром и установкой, junction, неизвестное поле схемы, optional false, пустой enum, отсутствующий runtime, эквивалентные объекты и разные массивы.
- [ ] `U schema` и `npm run typecheck -w @purpleflow/core` проходят. Проверить `git diff --cached --check` и `git diff --cached`. Коммит `feat: validate and pin local adapter packages`.

## Задача 2. Однократный CLI/JSON вызов с ограничением вывода

Создать `core/src/adapters/transport.ts`, `core/src/adapter-transport.test.ts`, `core/src/adapters/testing/fixture.ts`.
Изменить `core/src/proc.ts`, `core/src/proc.test.ts`. Создать `examples/program-adapter/adapter.json`, `examples/program-adapter/sum.py`, `examples/program-adapter/README.md`.
Модуль стенда не экспортировать в публичный API. README описывает доверие, протокол, запуск и расшифровку ошибок.

- [ ] Создать `fixture(t, runtime:'python'|'node')`. Он копирует пример во временную папку или генерирует эквивалентный Node CLI, устанавливает копию и предоставляет `invoke(method,input)` для add, используя транспорт ниже.
  Начать с двух реальных процессов, `U transport` должен упасть до реализации обмена.

```ts
for (const lang of ['python','node'] as const) {
  const f = await fixture(t, lang)
  assert.equal((await f.invoke('preflight', {x:3,y:4})).state, 'ready')
  const r = await f.invoke('execute', {x:3,y:4})
  assert.ok(r.state === 'succeeded')
  assert.deepEqual(r.output, {sum:7})
  assert.equal(r.artifacts.receipt, '7')
}
```

- [ ] Определить типы передачи в `model/adapters.ts`. Словарь секретов хранится только в памяти транспорта. Подключение обязательно, даже при пустом config. Status использует тот же key и исходный input.

```ts
type Method = 'preflight'|'execute'|'status'
type Envelope = { protocol:1; method:Method; key:string; operation:string }
type Request = Envelope & { destination:string; config:Json; input:Json;
  externalId?:string; facts?:Facts; secrets:Record<string,string> }
type TradeTarget = {account:string; instrument:string}
type Facts = {destination:string; capability:string; trade?:TradeTarget & (
  {units:string; priceCeiling:string; currency:string; margin:boolean; short:boolean} |
  {orderId:string})}
type Reply = Envelope & {externalId?:string; url?:string} & (
  {state:'ready'; checked:string[]; facts?:Facts} | {state:'unavailable'; reason:'dependency'|'access'|'unsupported'} |
  {state:'succeeded'; output:Json; artifacts:Record<string,string>} |
  {state:'pending'|'rejected'|'absent'|'unknown'})
type Notice = {id:string; key:string; kind:'sent'|'accepted'|'started'; externalId?:string; url?:string}
```

- [ ] `invoke(preview,request,group,onEvent,beforeSpawn):Promise<Reply>` принимает установленную копию, Request, строку и синхронный callback для Notice и обязательный синхронный допуск перед spawn. В тесте транспорта допуск пустой. Перед запуском сверить digest и runtime. Отдельный cwd внутри `dataDir/adapters/work/<connectionId>` передаётся в составе установленной копии.
  Preflight допускает только ready с полным checked либо unavailable. Execute допускает succeeded, pending, rejected, unknown. Status дополнительно допускает absent. Rejected означает подтверждённый конечный отказ. Обычный пропуск поиска — unknown.
- [ ] Расширить run опциональным `maxBytes?:number` и строгим UTF-8. Для Windows выполнить [дополнение о Job Object](2026-12-02-windows-process-owner.md), в том числе тест detached-потомка. Байты проверять до накопления. Разделять код ошибки и подтверждение остановки. Старые callers без опции не менять.
  Использовать существующие group/PID, timeoutMs и input. Для адаптера формировать отдельный env с SystemRoot, TEMP/TMP рабочего каталога, PYTHONUTF8=1 и PYTHONDONTWRITEBYTECODE=1. Не изменять process.env. Проверить реальный child env на Windows, в том числе отсутствие маркеров из родительских PATH, PYTHONPATH и NODE_OPTIONS.
  Python получает `['-B','-E','-s','-X','utf8',absoluteEntry,...args]`, Node — `[absoluteEntry,...args]`, native — только args. Проверить реальные argv с пробелом, URL, `../data`, `--output=C:\data` и `-e` после entry. В Python импортировать соседний модуль в двух запусках, повторная проверка копии проходит без __pycache__.
- [ ] Проверять 1 МиБ отдельно на stdin, stdout, stderr. Буферизовать до полной строки `@harness `, обрабатывать CRLF и хвост. Иные строки stderr отбрасывать. Проверять envelope, заявленные события, output, artifact ID и URL до публикации.
  Сверять декодированные строки и ключи с выданными секретами, включая percent-decoding URL. Диагностика только из локального словаря кодов. Ошибка записи события прерывает вызов, оставляет журнал для сверки.
- [ ] Матрица ошибок `SPAWN, RUNTIME, DEPENDENCY, ACCESS, EXIT, TIMEOUT, LIMIT, JSON, SCHEMA, ARTIFACT, SECRET_ECHO, EVENT_CONFLICT`. Проверить повреждённый UTF-8, фрагментацию префикса и Unicode, неверный key, exit 1 при корректном ответе, эхо и поток без перевода строки.
- [ ] `U transport`, `npx --no-install tsx --test core/src/proc.test.ts` проходят. Проверить staged diff и пробелы. Коммит `feat: run bounded adapter protocols through process tracking`.

## Задача 3. Сохранённое намерение, одноразовое разрешение и сверка

Создать `core/src/adapters/journal.ts`, `core/src/adapters/service.ts`, `core/src/adapters/policy.ts`, `core/src/adapter-service.test.ts` и `core/src/adapter-crash.test.ts`.
Дополнить `core/src/model/adapters.ts`, `core/src/adapters/testing/fixture.ts`. Для процесса стенда создать `core/src/adapters/testing/worker.ts`.

- [ ] `ledgerFixture(t)` создаёт временный профиль, установленный пакет и доверенное подключение с read и write по умолчанию. `owner` — внутренний контекст владельца. `call` — заявка write. `effects()` читает журнал независимого адресата.
  `settled(key)` ждёт прекращения работы очереди по ключу с конечным дедлайном теста. `U service` красный до реализации сервиса.

```ts
const f = await ledgerFixture(t)
const [a,b] = await Promise.all([f.service.submit(f.owner,f.call), f.service.submit(f.owner,f.call)])
assert.equal(a.key,b.key)
assert.equal(a.state,'ask')
assert.equal(f.effects(),0)
await f.service.decide(f.owner,a.key,a.seq,true)
assert.equal((await f.settled(a.key)).state,'succeeded')
await assert.rejects(f.service.decide(f.owner,b.key,b.seq,true))
assert.equal(f.effects(),1)
```

- [ ] Зафиксировать публичные типы и сигнатуры AdapterService. Context строится вызывающей доверенной границей, отсутствует в публичном JSON.

```ts
type Mode = 'forbidden'|'ask'|'automatic'
type Source = 'owner'|'agent'|'stage'|'schedule'
type Context = {project:string; source:Source; principalId:string;
  runId?:string; stageId?:string; executionId?:string; attempt?:number}
type Binding = {connectionId:string; revision:string; operation:string; input:Json}
type Call = Binding & {intent:string}
type State = 'queued'|'ask'|'blocked'|'denied'|'dispatching'|'pending'|
  'unknown'|'absent'|'succeeded'|'rejected'|'failed'
type Row = {key:string; seq:number; state:State; call:Call; context:Context;
  code?:string; externalId?:string; url?:string; output?:Json; artifactIds:string[]}
interface Operations {
  submit(ctx:Context, call:Call):Promise<Row>
  get(ctx:Context, key:string):Promise<Row>
  decide(ctx:Context, key:string, seq:number, approve:boolean):Promise<Row>
  reconcile(ctx:Context, key:string):Promise<Row>
  retry(ctx:Context, key:string, seq:number):Promise<Row>
  stop(ctx:Context, key:string):Promise<Row>
}
```

- [ ] Расширить запись на диске хешем входа, snapshot конфигурации, digest, policyEpoch, отпечатком согласия, событиями, попытками и nextAt. UUID ключа создаёт ядро. Публичную Row собирать явной проекцией.
  Использовать `writeAtomic` из `core/src/store.ts` для `adapters/operations/<key>.json` и `adapters/connections/<uuid>.json`. Ревизии и отзыв хранить вместе в файле подключения. Секретных значений в файлах нет.
- [ ] Сканировать журнал до допуска запросов, проверить формат, имена, ссылки, seq и уникальность. При повреждении неизвестной области закрыть весь запуск. Писатель доступен только основному desktop-host, без разрешающей зависимости в CoreOptions сервис недоступен.
  Профиль с другим живым host не открывать на запись. После выхода прежнего host восстановить локальные попытки и подтверждения остановки по дополнению о Job Object. `localStop:'unverified'` блокирует повтор даже после внешней сверки. Не считать сбой чтения пустой историей.
- [ ] Резервировать синхронно на весь профиль. Индекс намерения — проект, источник, стабильный principalId и intent. Прежний Binding возвращает ту же запись, другой — `INTENT_CONFLICT`.
  До создания записи write искать незавершённый эквивалент по адресату, capability и canonical(input) во всём профиле. Для generic добавить ID пакета и операции. Проверить конфликт одинакового доменного действия двух пакетов. Вернуть `CONFLICT` без данных чужого проекта.
  Привязка адресата — проверенная владельцем идентичность контура/аккаунта. Произвольные алиасы, разные семантически эквивалентные входы и самостоятельная отправка вне Harness этой проверкой не покрываются.
- [ ] До preflight проверить project, scope, доверие, revision, схему и права. При write в ready обязательно Facts. Сверить destination и capability с привязкой владельца, передать те же facts в execute. Пакет обязан отказаться до отправки при изменении условий.
  Область права — проект, подключение, revision, destination, operation и capability. Внутри неё Automatic допускает любой новый валидный вход. Необязательный `allowedInputs?:Json[]` дополнительно сужает область, пустой список запрещает все входы.
  Независимые действия Git получают режим проекта по D-03, торговые — режим сценария по D-07. Для сайта и почты действует режим операции подключения. Применимые режимы пересекаются, forbidden сильнее ask, ask сильнее automatic. По умолчанию каждый write — ask.
  Хранить проектные правила и торговые сценарии с epoch в одном `adapters/policies/<projectHash>.json` через writeAtomic. Если в интеграционной базе уже есть проектные правила, использовать их единственный источник. Отсутствие области блокирует запуск.
  Согласие связывает key, inputHash, назначение, revision, все применимые epoch и номер отправки. Для торговли до Ask получить facts, показать их и привязать хеш. После решения повторить preflight. При изменении фактов запросить новое решение.
- [ ] Для `trade.submit` требовать в input поля account, instrument, units, priceCeiling и currency. Для `trade.cancel` требовать account, instrument и orderId. Сопоставить их с facts.trade по текущим данным подключения, при отмене проверить принадлежность реальной заявки. Пустые или несовпадающие факты блокируют вызов.
  Правило сценария `{account,instruments,maxOrderAmount:{value,currency},submit,cancel,marginOptIn}`. Для обоих действий проверить счёт, инструмент, полноту настроек и отдельный режим. Снимок правил включить в запись, актуальные правила проверить до spawn.
  Для отправки на стенде сравнить `units × priceCeiling ≤ maxOrderAmount.value` в валюте лимита через масштабированные BigInt из положительных десятичных строк. units выражено в штуках. Непроверяемая верхняя цена или валюта блокирует отправку. Реальные типы заявок требуют отдельной методики P10.
  При текущем margin либо short требовать сохранённый marginOptIn. По умолчанию false. Включение отдельной подтверждённой owner-командой с проверкой epoch. После выключения нужно новое подтверждение, при рестарте и перед каждой заявкой повторять его не нужно.
- [ ] В `U service` подключить пакеты стенда по одному контракту. Для site.reply в Automatic без списка два новых ID дают два эффекта, site.apply остаётся Ask. Список из одного входа блокирует другой. Запрет git.merge проекта действует и для второго пакета.
  На торговом стенде проверить сумму ровно на пределе и на 0.01 выше, иную валюту, счёт, инструмент, отсутствие фактов, чужую отмену, смену правил после preflight, margin и short до и после включения. В каждом отказе счётчик execute не меняется.
- [ ] Не держать блокировку прав в ожидании процесса, секрета или владельца. После последнего await внутри invoke, непосредственно до spawn, вызвать синхронный `beforeSpawn():void`. Он передаётся пятым аргументом транспорта.
  Повторно проверить актуальный доступ и отзыв. Для execute атомарно записать dispatching, счётчик и потребление решения. На Windows точка выдачи разрешения на spawn — отправка START проверенному владельцу job. Между записью и выдачей разрешения нет await. При ошибке сохранения разрешение не выдавать.
- [ ] Для каждой попытки сохранять время начала/окончания, метод, событие с временем наблюдения и код завершения. Дедупликация по key + id. Несовпадение externalId или содержания дубля блокирует результат.
  Сохранить текстовые артефакты атомарно в `adapters/artifacts/<uuid>` до перехода в succeeded. При повторном завершении сверить seq, не создавать второй результат.
- [ ] `recover():Promise<void>` восстанавливает индексы и очередь. Ask остаётся ожидающим, потерянная очередь до dispatching требует явного возобновления через retry и новой проверки прав.
  Ошибка до dispatching — blocked/failed. После dispatching при потере доказательств — unknown. Подтверждённые pending и unknown сверять только через status. Отзыв, смена адресата, отсутствие status оставляют объяснение и блокировку.
- [ ] Для read/status резервировать попытку и nextAt до вызова. Задержка `intervalMs * 2 ** retries`, общий лимит `1 + limit` на метод по ключу. После лимита ручной status с соблюдением интервала.
  Автоповтор read только при временном сбое и актуальном доступе. Write не повторять автоматически. Ответ absent произвольного пакета трактовать как unknown.
  `retry` после возможной отправки разрешать владельцу лишь по внедрённому доверенному контракту для точного digest, адресата и операции, при key-idempotency и новом status absent непосредственно перед повтором. В production реестр изначально пуст. Ask повторить, key сохранить.
- [ ] В отдельном worker запустить реальный сервис с пакетом, который создаёт файл принятия по key с флагом wx вне профиля, дописывает каждый execute в отдельный журнал и ждёт без ответа. Status читает файл по key.
  `crashFixture(t)` возвращает worker после барьера принятия, key, счётчики и `restart()`, который дожидается выхода дерева и запускает восстановление того же профиля. `U crash` должен выявить потерю результата без recover.

```ts
const h = await crashFixture(t)
h.worker.kill('SIGKILL')
const row = await h.restart()
assert.equal(row.key,h.key)
assert.equal(row.state,'succeeded')
assert.equal(h.executes(),1)
assert.equal(h.effects(),1)
```

- [ ] Повторить с недоступным status, отзывом read, аварией до spawn, испорченным JSON, отказом rename, повторной загрузкой результата и рестартом во время backoff. Доверенный тестовый контракт разрешает один ручной повтор при absent, поддельный флаг manifest — ни одного.
### Внутренний порт ремонта P8w

RepairVerifier внедряется при создании host. verify завершается успешно только после сверки всех свидетельств и границ. probe читает завершённый результат контролируемого чтения. Отсутствующие, поддельные и чужие результаты дают ошибку. current возвращает действующий мандат с актуальным seq только внутреннему координатору. Возвращаемая историческая квитанция не выдаёт полномочий. Каждый запуск проверяет текущее доверие и права.

Создать `core/src/adapters/repair-trust.ts` и `core/src/adapter-repair-trust.test.ts`. Подключить порт в AdapterService отдельно от Operations. В P3/P5 реализовать хранение, проверки, переходы и стенд. Пока в host нет доверенного проверяющего P8w, создание и применение мандата недоступны.

```ts
type Pin = { revision:string; digest:string; manifestHash:string;
  runtimeHash:string; gitSha:string }
type Bounds = { project:string; automationId:string; packageId:string;
  connectionId:string; destination:string; accountId:string;
  configHash:string; operationsHash:string; secretsHash:string;
  epochHash:string; verifierPolicyHash:string }
type Mandate = { id:string; seq:number; root:Pin; head:Pin; bounds:Bounds }
type RepairRef = { mandateId:string; seq:number; incidentId:string; cycle:number;
  base:Pin; candidate:Pin; evidenceId:string }
type Receipt = { id:string; ref:RepairRef; state:'probing'|'active'|'rolled-back'|'blocked' }
interface RepairVerifier {
  verify(mandate:Mandate, ref:RepairRef):Promise<void>
  probe(receipt:Receipt, probeId:string):Promise<'passed'|'failed'>
}
interface RepairTrust {
  current(mandateId:string):Promise<Mandate|null>
  grant(owner:Context, previewId:string):Promise<Mandate>
  revoke(owner:Context, mandateId:string, seq:number):Promise<void>
  activate(ref:RepairRef):Promise<Receipt>
  lookup(incidentId:string, cycle:number):Promise<Receipt|null>
  finish(receiptId:string, probeId:string):Promise<Receipt>
}
```

- [ ] Создать `repairTrustFixture(t)` с выданным мандатом, проверенными свидетельствами и неразрешённой записью P5. Внешний журнал effects уже содержит один принятый write. `restart` возвращает тот же профиль, `probePassed` сохраняет успешный результат контрольного чтения. Получить красный `U repair-trust`.

```ts
const f = await repairTrustFixture(t)
const r = await f.port.activate(f.ref)
assert.equal(r.state,'probing')
const g = await f.restart()
assert.deepEqual(await g.port.lookup(f.ref.incidentId,f.ref.cycle),r)
assert.deepEqual(await g.port.activate(f.ref),r)
const id = await g.probePassed(r.id)
assert.equal((await g.port.finish(r.id,id)).state,'active')
assert.equal((await g.service.get(g.owner,g.unknownKey)).state,'unknown')
assert.equal(g.ownerPromptsAfterGrant(),0)
assert.equal(g.effects(),1)
```

- [ ] grant/revoke вызываются только проверенным owner-путём P8w. Одноразовый previewId указывает на рассчитанные host границы уже доверенного подключения. Пакет, CLI и owner JSON не задают Pin, Bounds, результаты проверок или полномочия на активацию. Установить в host внутренний проверяющий компонент, который по evidenceId читает неизменяемые записи графа и по probeId — результат посредника. За пределы host не экспортировать activate, lookup, finish.
- [ ] Хешировать канонические структуры с версией схемы. runtimeHash охватывает runner, интерпретатор, изоляцию, аргументы и полный набор зависимостей. operationsHash включает ID, capability, read/write, режимы, allowedInputs с различением отсутствия и пустого списка, схемы, маршруты, эффекты и ограничения адресатов. secretsHash охватывает только ID ссылок vault, назначения, методы и поколения. epochHash — отсортированные области и поколения проекта, подключения, доверия, привязок и делегирования. Проверять также неизменность политики обязательных свидетельств.
- [ ] Для автоматического пути требовать равенства Bounds и runtimeHash, одного packageId и фиксированного runner. Разрешить изменение версии, проверяемой логики разбора и тестов. Сверить manifestHash с каноническим манифестом и ограничить его diff версией и хешами разрешённых файлов. Остальные изменения требуют обычного доверия. Подтвердить destination и accountId через защищённый read до активации и при пробе.
- [ ] Привязать свидетельства к root, base, candidate, Bounds, мандату, seq, инциденту и циклу 1–6. Сверить реальный Git tree и байты P3. Нужны успешные checks доверенного исполнителя, независимые review и audit разных запусков и исполнителей, отличных от автора. Обязательны доказательства неизменной области эффектов, совместимости позиции и все дополнительные включённые проверки. Отчёт самого кандидата не является свидетельством.
- [ ] После асинхронных проверок под общей блокировкой изменения подключения и политик заново сверить поколения, действительность ссылок и мандата, head = base, seq и неизменяемую копию. При изменении вернуть `REPAIR_STALE`, при недоказанной границе или свидетельстве — `REPAIR_UNPROVEN`. Отзыв в main немедленно блокирует выдачу по ссылке независимо от состояния host.
- [ ] В одном writeAtomic файла подключения сохранить новое доверие с происхождением, точные права и ссылки, активный указатель в состоянии probing и Receipt. Один незавершённый переход на подключение. Повтор идентичной заявки возвращает квитанцию без активации, конфликт в том же цикле — `REPAIR_CONFLICT`. Пропускать только указанный контрольный read и доступную сверку старых операций. Проверять права на каждом шаге, включая выдачу секрета.
- [ ] finish требует сохранённого результата для receiptId и точного кандидата. Повторить сверку поколений. Успех атомарно фиксирует active и новый head. Ошибка возвращает указатель на base и фиксирует rolled-back. При отзыве или смене привязки записать blocked, не менять чужую новую ревизию и не восстанавливать прежние права. Увеличить seq, инвалидировать старые согласия Ask. Собственные переходы цепочки меняют seq, внешние правки полномочий меняют epoch и требуют нового мандата. Повтор finish с тем же probeId возвращает сохранённый результат.
- [ ] Повторить `U repair-trust`. Проверить обычное обновление без доверия, подмену runtime/manifest, чужой проект, неподтверждённый аккаунт, новый write, расширение allowedInputs, доступ к другой ссылке, отсутствие проверяющего, устаревший audit и совпадение автора с reviewer. Во всех случаях активаций и новых эффектов ноль.
- [ ] Прервать процесс до и после обеих атомарных записей. Проверить гонку отзыва с activate/finish, неуспешную пробу, два последовательных ремонта, блокировку второго write через другую версию и сохранение независимых Forbidden/Ask/Automatic. Новый допустимый вход Automatic не требует общего подтверждения обновления. Старый Ask не действует на новую revision.

- [ ] `U service`, `U crash`, `U transport` зелёные. Проверить staged diff и пробелы. Коммит `feat: persist adapter decisions and reconcile uncertain operations`.

## Задача 4. Один сервис для desktop, графа, CLI и будущего расписания

Для задач 4–5 применять [план интеграции от 03.12.2026](2026-12-03-adapter-integration.md). Он уточняет сигнатуры на фактических ревизиях и порядок допуска START под блокировкой графа.

Изменить `core/src/kernel.ts`, `core/src/runtime.ts`, `core/src/orchestrator.ts`, `core/src/harness.ts`, `core/src/model/{api,protocol,harness,adapters}.ts`.
Изменить `app/electron-builder.yml` (включить CLI в extraResources), `app/src/shared/ipc.ts`, `app/src/preload/index.ts`, `app/src/main/{index,core-host}.ts`.
Создать `app/src/main/adapter-vault.ts`, `app/src/main/adapter-pipe.ts`, `app/resources/adapter-cli.cjs`, `core/src/adapter-entry.test.ts`, `app/src/main/adapter-access.test.ts`.

- [ ] Дополнить ledgerFixture внутренними контекстами `sources` с одинаковой областью. Начать `U entry` с отказа делегированному источнику в подтверждении.

```ts
for (const source of ['agent','stage','schedule'] as const) {
  const f = await ledgerFixture(t)
  const ctx = f.sources[source]
  const row = await f.service.submit(ctx,f.call)
  assert.equal(row.state,'ask')
  await assert.rejects(f.service.decide(ctx,row.key,row.seq,true))
  assert.equal(f.effects(),0)
}
```

- [ ] Передать `Kernel.adapters` в HarnessService третьим необязательным параметром. В recover Orchestrator сначала восстановить журнал, затем выполнять восстановление графов. Существующую обработку PID в engine согласовать с моментом старта очереди.
  CoreApi и CORE_METHODS дополняются `adapterOwner(project:string, command:OwnerCommand):Promise<OwnerReply>`. Проверять закрытый union на входе, канонический зарегистрированный проект, отправителя main frame и актуальную область.
- [ ] Контракт команд ниже. Reply для изменяющих операций — актуальная публичная сущность, для list — подключения и история, для detail — Row, события и попытки, для artifact — текст. Preview хранить в host, GUI получает идентификатор и публичные сведения.
  `settings` содержит destination, config, read, scenarioId для торговли и права `{operation,capability,mode,allowedInputs?}`. Смена привязки или config создаёт новую ревизию без доверия и секретов. `policy` меняет только read и права с проверкой epoch.
  `projectPolicy` редактирует режимы Git и торговые сценарии без права включать marginOptIn. Для включения `margin` main запрашивает отдельное подтверждение владельца, привязанное к сценарию и epoch.

```text
list | inspect(directory,runtimePath) | install(previewId,settings,connectionId?)
trust(connectionId,revision,digest) | revoke(connectionId,revision)
policy(connectionId,revision,epoch,read,rights) | preflight(binding)
projectPolicy(epoch,git,scenarios) | margin(scenarioId,epoch,enabled)
submit(call) | detail(key) | artifact(key,id) | decide(key,seq,approve)
reconcile(key) | retry(key,seq) | stop(key)
```

- [ ] Main предоставляет отдельные методы выбора каталога/runtime, `bindSecret(project,connectionId,revision,name,value)`, удаления ссылки и выдачи/отзыва допуска CLI.
  Закрытый запрос host → main связывает key, метод, операцию, проект, подключение, ревизию и имена. Проверить все привязки перед расшифровкой. Хранить шифротекст вне Git, plaintext не возвращать в renderer.
  При смене значения увеличить epoch, отозвать решения. Запретить запасное хранение открытым текстом, включая тестовую настройку Electron. Отключить логирование payload. Закрыть запрос при выходе host.
- [ ] CLI читает один JSON stdin и пишет публичный JSON stdout. Через локальный Windows named pipe передать `{token,command}`, максимум 1 МиБ. Допуск на 15 минут из 32 случайных байтов выдаёт main для выбранных операций и одного principalId.
  Main хранит hash, scope, expiry в памяти, проверяет отзыв перед отправкой. Передать token через stdin, без аргументов, постоянного файла и журнала. Для ручного запуска показать владельцу один раз в GUI, для этапа P4 передать закрытым каналом.
  Передать host идентификатор допуска, область и срок по закрытому каналу. Отзыв подтверждать после обновления host. Перед spawn проверить действующий допуск агента, после рестарта требовать новый для отправки. Сверка уже отправленного выполняется от сервиса с действующим read.
  Ограничить pipe текущим пользователем и локальным компьютером. Не публиковать сетевой порт. При отсутствии безопасного канала отключить CLI с явной ошибкой. Профиль доверенного Windows-кода не защищает от других процессов владельца.
  AgentCommand принимает только `describe`, `submit(call)` и `get(key)` своих намерений. В main отдельный закрытый канал к host без доступа к owner-командам. При ошибке CLI завершается с exit 1 и безопасным кодом.
- [ ] В checks v2 добавить вариант `kind:'adapter'` с Binding и `isolation:'trusted-host'`, отклонять любой иной режим. Валидация узла проверяет роль checks, неизменяемую revision и схему. В графе intent равен executionId, principalId равен runId. Резервирование узла сохраняется до submit.
  Под блокировкой графа связывать результат по executionId и key. После сбоя между файлами найти намерение по executionId. Повторное применение succeeded не продвигает граф дважды. Ожидание и unknown не активируют fail-переход или внешний отчёт.
  Проверить отсутствие сервиса при запуске через `scripts/harness-run.ts`. Второй писатель запрещён. Для P6 закрепить principalId задания и intent сохранённого срабатывания. Сервис не создаёт собственный планировщик.
- [ ] Проверить реальные CLI stdin/stdout, чужой проект/key, истечение и отзыв допуска, попытку owner-команды, отказ vault, граф после аварии между двумя записями, два одинаковых срабатывания. Событие `adapterChanged` содержит только project и key для обновления UI.
- [ ] `U entry`, `npm test -w @purpleflow/app`, `npm test -w @purpleflow/core` проходят. Проверить staged diff и пробелы. Коммит `feat: route desktop and delegated adapter calls through one host`.

## Задача 5. Подключение из интерфейса и сквозная проверка

В `app/src/renderer/src/screens/harness/` создать `AdaptersPanel.tsx`, `SchemaForm.tsx`, `OperationDetails.tsx`, `schemaDraft.ts`, `schemaDraft.test.ts`.
Там же изменить `HarnessScreen.tsx`, `StageEditor.tsx`, `RunDetails.tsx`, `draft.ts`, `draft.test.ts`.
Изменить `app/src/renderer/src/styles/harness.css`, создать `app/e2e/program-adapters.spec.ts`. Использовать существующий запуск Electron из `app/e2e/harness.ts` в отдельном профиле.

- [ ] В E2E через диалог выбора подставить путь к копии пакета из задачи 2 и абсолютный путь python. Регистрацию, доверие и разрешения выполнить обычными контролами UI. После выбора add проверить следующий сценарий. `E` красный без панели.

```ts
await page.getByLabel('x', {exact:true}).fill('3')
await page.getByLabel('y', {exact:true}).fill('4')
await page.getByRole('button',{name:'Проверить подключение'}).click()
await expect(page.getByText('Подключение готово',{exact:true})).toBeVisible()
await page.getByRole('button',{name:'Запустить операцию'}).dblclick()
await expect(page.getByTestId('adapter-operation-row')).toHaveCount(1)
await expect(page.getByTestId('adapter-result')).toContainText('7')
await page.getByRole('button',{name:'receipt',exact:true}).click()
await expect(page.getByTestId('adapter-artifact')).toHaveText('7')
```

- [ ] Добавить вкладку «Подключения» текущего проекта. Отобразить шаги выбора папки, проверки файлов и runtime, ввода настроек, адресата, доверия Windows-коду, привязки секретов, настройки прав, preflight и запуска.
  Не предлагать project-only. Очищать поля секретов. Показать действие, адресата, область, итоговый режим и источник ограничения. Точный список входов включается отдельно, по умолчанию выключен.
  Дать владельцу редактировать режимы Git проекта, права каждой операции сайта и почты, торговый сценарий и допуск маржи/шортов. Пройти в E2E регистрацию второго доменного пакета без пересборки и отправку новых входов в Automatic.
- [ ] `SchemaForm({schema,value,onChange})` строит вложенные fieldset, список с добавлением и удалением, select для enum, boolean checkbox, число и строку. Обязательность проверять отдельно от значения.
  `decodeDraft(schema,draft)` возвращает Json либо Issue с путём. Optional имеет переключатель присутствия. Ошибки у поля, фокус на первой ошибке. Названия и текстовые артефакты выводить как текст.
- [ ] Зафиксировать один owner intent до первой отправки кнопкой. Повтор после потери IPC использует тот же intent. Новая операция требует явного отдельного действия. Смена проекта сбрасывает формы и игнорирует запоздавшие ответы.
  В StageEditor сохранять Binding, в RunDetails показывать ссылку на OperationDetails по key. Обновлять детали при adapterChanged и перечитывать list после открытия окна.
- [ ] Для Ask показать конкретный вход, область, адресата, источник и кнопки подтверждения/отказа. Добавить историю попыток, данные из OBS, время ожидания, результат, артефакты и внешнюю ссылку с повторной проверкой в main.
  Для unknown показать «Исход неизвестен», причину, «Сверить» и условие разблокировки. Различать остановку локального процесса и запрос внешней отмены. Не выводить успех отмены из факта отправки запроса.
- [ ] Поменять схему внешнего пакета и зарегистрировать новую ревизию без пересборки. Проверить новое поле и отсутствие старых разрешений. Открыть старый результат после рестарта.
- [ ] Запустить write стенда через GUI, CLI и checks v2. Проверить два независимых write, два подключения, смену прав во время preflight, рестарт Ask, потерю status и последующую ручную сверку.
  В E2E после барьера принятия завершить именно тестовый utilityProcess, дождаться его выхода, перезапустить профиль и подтвердить один execute по независимому журналу. Сохранить доказательства для обоих исходов A5–A6.
- [ ] Поискать уникальный синтетический секрет в публичных ответах и событиях, DOM после отправки, истории, логах, файлах проекта, Git и диагностическом отчёте. Не печатать значение при падении проверки.
- [ ] Прогнать команды ниже. При регрессии вернуть часть исполнителю. Проверить staged diff. Коммит `feat: manage adapter connections and recovery from Harness UI`.

```powershell
npm run build:core
npm run check
npm run build
E
npm run test:e2e -w @purpleflow/app -- harness-workflow.spec.ts core-startup.spec.ts
git diff --cached --check
git diff --cached
```

## Закрытие части

| Критерий | Проверяемое свидетельство |
| --- | --- |
| ACCEPT-05, A1–A4, A7 | Задачи 1–5. Каталог вне repo, форма из схемы, preflight, результат Python и Node, разные ошибки, отсутствие эха и общие правила входов. |
| ACCEPT-06, A5–A7 | Задачи 3–5. Внешний журнал, исходный ключ, один execute, один эффект, отсутствие второго результата после рестарта, честный unknown. |
| Часть ACCEPT-11, A7–A8 | Задачи 4–5. История по executionId, события, возврат после сбоя, скриншоты Windows и проход клавиатурой. |

- [ ] Sol 6.1 проверяет код и сценарии отказов. Terra 6.1 проверяет реальный UI, длинные значения, смену проекта, права, фокус, закрытие и повторное открытие.
- [ ] Независимая Astra 6.2 повторяет критические проверки на том же SHA и сверяет выводы с журналом внешнего стенда. Отдельно указать любые недоказанные условия.
- [ ] Перед передачей P4/P6 перечислить проверенные интерфейсы, ограничения доверенного Windows-кода и неподтверждённые живые интеграции. Полную готовность продукта по этим тестам не объявлять.
