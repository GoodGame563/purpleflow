# P3/P5. Подключение адаптеров к desktop и графу. Implementation Plan

> Дополнение к [задачам 4–5](2026-12-02-program-adapters.md) и [Windows `4.3–4.4](2026-12-02-windows-process-owner.md). Применять вместе с [локальной спецификацией](../../specs/program-adapters.md), [процессом](../../specs/development-process.md) и [AGENTS.md](../../../AGENTS.md). Приведённые новые интерфейсы — предложение по реализации.

**Цель** — от регистрации стороннего пакета в GUI до восстановления того же ключа после отказа процесса, при одинаковых полномочиях у всех способов запуска.
**Архитектура** — один уполномоченный utilityProcess, один AdapterService и его журнал. Main отвечает за секреты и локальное делегирование. Граф связывает свои этапы с операциями сервиса.
**Стек** — Windows x64, Node 22.23.5, TypeScript, C# ProcessOwner, Electron, React, node:test, Playwright.

## Входные ревизии и условия допуска

| Снимок подготовки | Что разрешено использовать |
| --- | --- |
| `61dae8a`, память `c2af132`, объединение SiteSchema `24754c3` | Проверить финальную базу после переноса. Не считать кандидат объединения принятым по отдельным компонентам. Схема скрипта сайта не заменяет схему адаптера. |
| `50c7169`, standalone `f988753` | Sol и независимая Astra дали PASS в последнем цикле 6/6. Исходники закреплены. После отказа полного прогона `030bdd3` допуск интеграции удерживается до проверки на барьере завершения всего job. |
| Task A `030bdd3` | Полный прогон 5/6 завершился тремя отказами. Последний цикл 6/6 разрешает только `proc.test.ts` и `windows-owner.test.ts`. Требуются полный штатный прогон, PASS Sol и независимой Astra и совпадение закреплённых исходников. |
| Task 3 `e2d67da` | Отказ Sol 3/6, следующая попытка 4/6. Нужен принятый контракт проверки текущих поколений прав при сохранении. До этого не подключать production write. |
| P2a backend `d978766` | PASS Sol + Astra 6/6. Сохранить блокировки, карантин, старые команды и тесты. Новая разновидность этапа принадлежит P3. |
| UI карантина, ветка цикла 4 | Взять только принятую ревизию перед изменением общего экрана. В подготовительной базе ещё нет AdaptersPanel, SchemaForm и adapter-vault. |

- [ ] Записать реальные SHA зависимостей, diff интерфейсов с таблицей и независимые заключения. Устаревший интерфейс уточнить до кода. Нельзя заменять недостающий guard заглушкой, тестовым executor или положительным флагом.
- [ ] Для каждого самостоятельного изменения Luna 6 работает в отдельной ветке, делает проверенный коммит. Sol 6.1 проверяет его независимо, отдельная Astra 6.2 проводит аудит, Terra 6.1 проверяет интерфейс. Предыдущие счётчики не обнуляются. Максимум шесть циклов части.
- [ ] Сначала тест отказа, затем минимальная реализация и повтор проверки. Использовать только временные профили, репозитории и синтетические адресаты. Настройки, токены, бинарники и результаты сборки не включать в Git.

## 1. Единственный владелец профиля, квитанции и сборка

Файлы ядра — `core/src/{runtime,kernel,orchestrator}.ts`, `core/src/adapters/{service,journal,transport}.ts`, `core/src/windows-receipts.ts`, `core/src/{adapter-service,adapter-crash,windows-receipts}.test.ts`.
Main и сборка — файлы из Windows `4.4. Новый внутренний модуль `core/src/adapters/desktop.ts` содержит композицию портов. Не создавать ещё одно хранилище операций.

- [ ] В `app/src/main/index.ts` после single-instance lock передать через внутренний init в `core-host.ts` доверенные dataDir, generation host и OwnerBinary. В CoreOptions добавить необязательный внутренний desktop-порт. Без него Kernel не открывает журнал даже при известном dataDir. Orchestrator передаёт HarnessService только узкий порт графа из шага 4.
- [ ] Проверить существующих предков dataDir, каталоги и перенаправления до первой записи профиля адаптеров и при повторном открытии. Любая `.git`, включая файл worktree, блокирует размещение. Стабильный profileId создать эксклюзивно. Ошибки доступа, повреждённые метаданные и живой другой писатель блокируют сервис.
- [ ] На Windows собрать ресурс и встроить digest в main по `4.4. Проверить бинарник и квитанцию self-test внутри utilityProcess. Не искать исполняемый файл или компилятор в профиле пользователя. Следом открыть единственный `new AdapterService(profileDir, ports)`, внедрив lookup до восстановления в конструкторе AdapterJournal.
  Подписать события до recover. Внешние вызовы допускать после восстановления индекса и полномочий. При ошибке пометить адаптеры недоступными, не выдавать готовность пустого сервиса. Закрытие вызывает `service.close()` и запрещает новые допуски. Перезапуск после выхода прежнего host.
- [ ] В `bd2a906` шестой параметр invoke фактически `localOwner?:LocalOwnerPort`. Сохранить его вместо передачи голого результата prepare из раннего плана. Добавить `AdapterServicePorts.localOwner?:LocalOwnerPort`, использовать `createLocalOwnerPort(dataDir,profileId,binary)`. Взять результат prepare один раз на метод.
  `AdapterAttempt.id = prepared.target.ref.attemptId`. Добавить к существующим mayHaveSent, sendOrdinal и activeAttemptId поля owner, helperDigest, разрешение START и подтверждение localStop. Строгий загрузчик различает старые попытки без доказательства и новые с проверенной связью. Сохранить привязку к исходному cwd.
  В transport передавать одноразовый порт на эту попытку. Второй prepare, использование для чужого ключа или несовпавший ref запрещены. Оба порта invoke и invokeVerified ссылаются на один реальный транспорт. Второй доступен только после принятой проверки владельца. Доверенный реестр повтора write пока пуст.
- [ ] Проверить epoch непосредственно при фиксации каждой записи после асинхронного разрешения, выдачи фактов, получения результата и восстановления. Использовать механизм принятого цикла Task 3. Прежний снимок полномочий, включая совпадение только seq, недостаточен. Поздние сведения после отзыва не дают права начать этап, принять устаревшее решение или открыть закрытый ключ.
  Локальную квитанцию применять к точной попытке. При неизвестном локальном исходе сохранить запрет cwd и эквивалентного write. Независимый status допускается в отдельном cwd. Историческая квитанция не доказывает состояние внешней операции.
- [ ] Проверить падение ядра и помощника, запоздалую квитанцию, рассогласование ref, старый журнал, смену epoch ровно между resolve и commit. После второго рестарта число execute и результатов прежнее. Повторить Windows `4.4 в win-unpacked с чистым профилем без dev-исходников и csc в PATH.

## 2. Подключения, принятие решений и секреты

Создать `core/src/adapters/connections.ts`, `core/src/adapter-connections.test.ts`, `app/src/main/adapter-vault.ts` и `app/src/main/adapter-access.test.ts`. Использовать `core/src/adapters/{packages,schema,policy,repair-trust}.ts` и приватный протокол `app/src/shared/ipc.ts`.

- [ ] Сохранить реальные порты `resolve(ctx,binding):Promise<AdapterServiceConnection>` и `authorizeSpawn(ctx,binding,snapshot):void`. Добавить требуемую принятой версией Task 3 синхронную проверку перед commit. Оба guard читают один актуальный источник прав, ревизий, поколений допуска и vault. Не делать запросы IPC из синхронного guard.
- [ ] Connection store хранит immutable revision, установленную preview, project, destination, config, digest, epoch, режим чтения, rights, доверие, отзыв и ссылки. Политики Git и торговли редактировать через существующий AdapterPolicyStore. Для каждой новой ревизии отдельное доверие. Ремонт закрыт до готовности принятого проверяющего компонента P8w.
- [ ] `inspect` выдаёт короткоживущий previewId и публичный список файлов, runtime, argv, схем и действий. Install заново проверяет данные, не принимает preview или digest как доказательство от renderer. Привязать previewId к проекту и поколению host. Право Automatic допускает новые входы в области, allowedInputs необязателен. Ask по умолчанию для каждого write.
- [ ] Реализовать `secrets(method)` как закрытый запрос host → main с requestId, generation, project, connectionId, revision, operation, method, перечнем ref и их поколений. Проверить точную привязку и разрешённые имена в манифесте. Возвращать только значения этого метода для передачи по stdin. Пароли доступны main при вводе, публичного чтения нет.
- [ ] Main хранит только шифротекст safeStorage в закрытой части профиля. При привязке сначала подготовить неактивную запись. Затем host атомарно меняет refs и epoch, инвалидирует решения и подтверждает новое поколение. Main активирует запись только при совпавшем подтверждении. Незавершённая привязка блокирует использование.
  При отзыве main сначала закрывает выдачу, host фиксирует отзыв и запрещает старые снимки, включая уже получившие значение. Только затем ACK владельцу. Потеря ACK оставляет изменение незавершённым. При рестарте сверить поколения до допуска, не восстанавливать старое право по умолчанию. Уже выданный START учитывается отдельно.
- [ ] Проверить отказ шифрования, отложенный ответ старого host, отзыв между выдачей секрета и START, отказ записи и рестарт до ACK. Искать синтетическую метку в событиях, артефактах, истории, логах и CLI без вывода самой метки.

## 3. Публичный GUI и делегированный CLI

Файлы — `core/src/model/{api,adapters,protocol}.ts`, `core/src/{types,index,orchestrator}.ts`, `core/src/adapters/desktop.ts`, `app/src/main/{index,core-host}.ts`, `app/src/shared/ipc.ts`, `app/src/preload/index.ts`, новые `app/src/main/adapter-pipe.ts`, `app/resources/adapter-cli.cjs` и `core/src/adapter-entry.test.ts`.

- [ ] Добавить `adapterOwner(project:string,command:OwnerCommand):Promise<OwnerReply>` в CoreApi и CORE_METHODS. Проверить доверенное окно/main frame до callHost. Команды перечислены в задаче 4 основного плана. Сделать закрытый discriminated union по kind, со строгой runtime-проверкой каждого поля и размера. Детали и артефакты читать по project/key/id с явной публичной проекцией.
- [ ] Внутренние HostRequest и HostMessage для vault, grant, revoke и delegatedCall не добавлять в CORE_METHODS или универсальный preload. Main формирует principalId и scope. Host формирует AdapterContext. Ни один клиент не выбирает source, host generation или epoch разрешения.
- [ ] AgentCommand допускает только describe разрешённых действий, submit с AdapterCall и get собственного ключа. Локальный канал и срок допуска — по задаче 4. Не передавать секретный token в argv, логи или журнал. Для отзыва дождаться подтверждения host, при перезапуске выдавать новый допуск. Стабильный principalId сохраняет дедупликацию намерений при повторной выдаче.
- [ ] submit, get, decide, reconcile, retry и stop вызывать через существующие методы AdapterOperations. Для проверки подключения добавить read-only `check(ctx,binding)` с журналируемой попыткой preflight, без execute, выдачи согласия и автоматического продолжения. Отличать её от preflight внутри submit в сохранённом назначении записи.
- [ ] Проверить две конкурентные CLI-команды, чужой проект/key, истечение допуска во время READY, попытку decide и подмену source. Канал недоступен — фиксированная ошибка без запуска резервного ядра. Источник schedule только внутренний, проверяется парой одинаковых срабатываний, планировщик остаётся работой P6.

## 4. Новая разновидность checks v2

Файлы — `core/src/model/harness.ts`, `core/src/harness.ts`, `core/src/harness.test.ts`, новый `core/src/adapter-graph.test.ts`, `core/src/adapters/{desktop,service,transport}.ts`, `core/src/{windows-receipts,windows-owner,proc}.ts` и их тесты. В `scripts/harness-run.ts` только явная диагностика ограничения.

- [ ] Добавить в HarnessStage вариант `{kind:'adapter',role:'checks',isolation:'trusted-host',binding:AdapterBinding}` с обычными id, title, timeoutMs. В снапшот и graphGrant включить binding. В результате добавить adapterKey, последнюю применённую seq и фазу ожидания. Проверять эти поля в validateGraphRun. В v1 и project-only отклонять до старта.
- [ ] Передать HarnessService третьим аргументом внутренний порт. Доверенная композиция передаёт в AdapterService ссылку на gate графа, включая после рестарта и решений владельца. Выбор gate определяется сохранённым источником операции, не источником последней команды.
  Предлагаемые типы ниже. runId, executionId, cycle и binding берутся из сохранённого графа. intent равен executionId, principalId равен runId. Контекст включает проект, runId, stageId, executionId и номер прохода.

```ts
type StageRef = Readonly<{project:string; runId:string; stageId:string;
  executionId:string; cycle:number; binding:AdapterBinding}>
interface GraphAdapters {
  submit(ref:StageRef):Promise<AdapterOperationRow>
  find(ref:StageRef):Promise<AdapterOperationRow|null>
  stop(ref:StageRef):Promise<void>
}
type ReadyGate = (issue:()=>void, isLive:()=>boolean)=>Promise<void>
type GraphGate = (ref:StageRef,key:string,method:'preflight'|'execute')=>ReadyGate
```

- [ ] Под graphLocked сохранить reserved и executionId. Запустить submit вне lock. До любой отправки сервис сохраняет intent → key. Для stage с отсутствующим GraphGate отказ. В find использовать индекс намерения и точное совпадение binding, без создания нового ключа.
- [ ] Добавить `withReady?:ReadyGate` как седьмой внутренний параметр transport и поле OwnedLaunch. В Windows wrapper после READY вызвать gate с одноразовым синхронным issue. Прямые вызовы без графа используют прежний синхронный путь. Не делать beforeSpawn асинхронным. Ни один пакет или IPC-клиент не передаёт callback.
- [ ] Gate получает graphLocked после READY. Под lock проверить текущую попытку через существующие inspectGraph, проверку чистоты/baseSha и правил проекта. После последнего await заново загрузить граф. Проверить quarantine/fence/storageFault, stop, grant, cycle, stageId, executionId, допустимую фазу, совпадение key и binding, текущего владельца.
  Перед записью проверить isLive(), который учитывает срок, отмену и состояние канала. Сохранить связь key. Только для execute отметить issued. Сразу вызвать issue под той же блокировкой. Для preflight сохранить этап без признака отправки execute. Ожидание Ask, vault, READY и очереди сервиса никогда не удерживает graphLocked.
- [ ] issue проверяет актуальность вызова, пакет и ресурс. Затем синхронный beforeSpawn сервиса повторно проверяет актуальные полномочия, привязки, поколения, факты, согласие и attemptId. После сохранения dispatching и потребления согласия выполнить проверки Task A и синхронно вызвать stdin.write(START).
  Разделить enqueue и ожидание drain. До выдачи START нет await после финальной проверки. Зафиксировать факт начала записи перед write. Обработчики drain/error готовы заранее. Promise завершения живёт вне lock. После выхода из критической секции дождаться drain и продолжить обмен INPUT, STDOUT/STDERR и DONE. При сбое освобождения lock после START продолжить приём доказательств вне блокировки, граф отправить в карантин.
  Закрыть issue после выхода gate, отмены или истечения срока. Задержавшийся graphLocked не выдаёт поздний START. Повторный issue и возврат без issue запрещены. Порядок ожидания — очередь сервиса → graphLocked. Из graphLocked не ожидать очередь сервиса или IPC.
- [ ] Для status уже выданного ключа разрешить независимую сверку при актуальном read без выдачи нового разрешения этапу. Прекращение графа под lock закрывает новые допуски, затем вне lock останавливает локальные попытки. Авторизация повторной отправки после stop запрещена. Ответ не снимает stop или карантин.
- [ ] При применении результата заново загрузить запись и граф, проверить актуальный commit guard и точный key/executionId/seq. Один переход на итог. Ask, pending, unknown и неподтверждённая локальная остановка не открывают fail/pass, внешнюю evidence или новый цикл. Для остановленного графа историю операции обновлять отдельно.
- [ ] Не переводить существующий kind program на READY. Сохранить синхронный spawn внутри старого lock и текущую обработку kind external. Отдельный Orchestrator в harness-run без desktop-порта не вправе запускать или менять граф с adapter, в том числе через evidence соседнего external, retry, восстановление при get/list или старый шаблон. Для чтения допустима только проверенная проекция без записи. Проверку делать в ядре до мутаций, не ограничиваться CLI.

| Окно отказа | Что проверить после загрузки |
| --- | --- |
| reserved, ключ уже создан, граф ещё не связан | find по сохранённому intent возвращает прежний key. Новый submit с новым intent исключён. |
| issued сохранён, service commit не состоялся | Без выданного START локально блокировать этап. При неясности после аварии сверять обе записи, не считать issued доказательством внешней отправки. |
| dispatching сохранён, ответ потерян | Тот же key, сопоставление StopRef и отдельный status. Никакого повторного execute по одному факту рестарта. |
| succeeded сохранён, переход графа не записан | Применить один раз к текущему executionId после проверок. При конфликте идентичности или карантине отказ без перехода. |

- [ ] Тесты с барьерами. Остановить граф пока помощник ждёт READY, отозвать доступ внутри ожидания lock, изменить revision, вызвать storageFault и просрочить gate. Независимый счётчик execute остаётся нулём. После успешного START сбой unlock сохраняет ровно один эффект.
- [ ] Два реальных процесса harness-run отправляют evidence в смешанный граф во время READY. Оба получают отказ до изменения графа. Параллельно desktop принимает валидный отчёт только для ожидающего external. Отклонить evidence для adapter и устаревший executionId. Повторить исходный двухпроцессный тест чистого external/program графа без изменения поведения.
- [ ] Два CLI submit и повторы GUI не создают второй эквивалентный write при unknown. Пройти четыре окна отказа из таблицы, рестарт Ask, второй рестарт, карантин lock и завершение после stop. Для нового пути графа повторить тесты Windows Owner и все старые проверки Harness.

## 5. Подключение и наблюдение в GUI

Файлы — карта задачи 5 основного плана, включая `app/src/renderer/src/screens/harness/{HarnessScreen,StageEditor,RunDetails}.tsx`. Создать там AdaptersPanel, SchemaForm, OperationDetails и schemaDraft с тестами. E2E — `app/e2e/program-adapters.spec.ts` и `app/e2e/windows-owner.spec.ts`.

- [ ] Взять принятый экран карантина. Сохранить запрет операций над карантинным графом. Добавить вкладку подключений, статический просмотр и доверие, безопасную привязку секрета, права и проверку подключения. При смене проекта или поколения host сбрасывать неподтверждённые формы и игнорировать запоздалые ответы.
- [ ] Разделить типизированный черновик и Json. Сохранить различия отсутствующего значения, пустой строки, 0, false и незаконченного числа. Применить закрытые схемы ядра к config/input и enum. В StageEditor выбор операции создаёт binding с точной revision. Внешние данные выводить текстом.
- [ ] В OperationDetails показать контекст, отправку, подтверждённые события, попытки, внешний ID, доступные ссылки и артефакты, исход и локальную остановку отдельно. Для Ask точный вход и seq. Для unknown причины, доступность status и блокировки. Кнопки менять по новой публичной проекции после ACK. Карантин и запреты сервиса сохраняются при прямом вызове IPC.
- [ ] Проверить A1–A8 из спеки в чистом профиле и сборке. Нужны Python и Node, новая схема без пересборки, независимый внешний журнал, барьер после принятия до ответа, картинка и клавиатурный проход Terra. Не объявлять доступ к реальным сайтам, торговле, P4 или планировщику по тестам стенда.

## Проверки объединённой ревизии

Запустить под Node 22.23.5. Сначала собрать C# ресурс из исходников, затем бандл с его digest. Записать SHA и все пропуски. Для Windows staged-проверок и аварийного E2E пропуск не допускается.

```powershell
$ErrorActionPreference = 'Stop'
npm run build:windows-owner
if ($LASTEXITCODE) { throw 'owner build' }
node --import tsx --test core/src/adapter-service.test.ts core/src/adapter-crash.test.ts core/src/adapter-connections.test.ts core/src/adapter-entry.test.ts core/src/adapter-graph.test.ts core/src/harness.test.ts
if ($LASTEXITCODE) { throw 'integration' }
npm run check
if ($LASTEXITCODE) { throw 'checks' }
npm run dist:dir -w @purpleflow/app
if ($LASTEXITCODE) { throw 'packaging' }
$env:OWNER_UNPACKED_EXE = (Resolve-Path 'app/release/win-unpacked/Harness.exe').Path
npm run test:e2e -w @purpleflow/app -- program-adapters.spec.ts windows-owner.spec.ts harness-workflow.spec.ts core-startup.spec.ts
if ($LASTEXITCODE) { throw 'desktop' }
git diff --cached --check
if ($LASTEXITCODE) { throw 'diff' }
git diff --cached
```

ACCEPT-05 требует полного пути регистрации через GUI и программного вызова. ACCEPT-06 требует независимого подтверждения одного внешнего эффекта и честного unknown при недоступной сверке. Для ACCEPT-11 здесь проверяется только интерфейс адаптеров. Принятие отдельных модулей этих результатов не заменяет.
