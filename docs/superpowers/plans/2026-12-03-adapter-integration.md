# P3/P5. Подключение адаптеров к desktop и графу. Implementation Plan

> Дополнение к [задачам 4–5](2026-12-02-program-adapters.md) и [Windows `4.3–4.4](2026-12-02-windows-process-owner.md). Применять вместе с [локальной спецификацией](../../specs/program-adapters.md), [процессом](../../specs/development-process.md) и [AGENTS.md](../../../AGENTS.md). Приведённые новые интерфейсы — предложение по реализации.

**Цель** — от регистрации стороннего пакета в GUI до восстановления того же ключа после отказа процесса, при одинаковых полномочиях у всех способов запуска.
**Архитектура** — один уполномоченный utilityProcess, один AdapterService и его журнал. Main отвечает за секреты и локальное делегирование. Граф связывает свои этапы с операциями сервиса.
**Стек** — Windows x64, Node 22.23.5, TypeScript, C# ProcessOwner, Electron, React, node:test, Playwright.

## Входные ревизии и условия допуска

| Снимок подготовки | Что разрешено использовать |
| --- | --- |
| Общая ветка `891aa18c778c4499403567edd7db3ea3eccc91e8` | Включает принятый P2 и память. Перенос P1 backend остановлен на техническом ограничении. Для состава P3 брать существующие исходники этой ревизии. |
| Основа адаптеров `50c71694d7308995e4c8b2396c0daee4757b8145` | Принята в цикле 3. Является предком сервиса `1d8c5f4`. |
| Task 3 `1d8c5f41750a4cabe5e43baac60fbb4ba5c1baae` | PASS Sol и независимой Astra в цикле 5/6 для локального контракта сервиса. В отчётах `adapters-task3-cycle5-sol.md` и `adapters-task3-cycle5-astra.md` зафиксирована граница приёмки. |
| Standalone `f988753148f7c8ceddc101200571e56b996cd106` | PASS Sol и независимой Astra 6/6. Сохранить исходники принятого помощника и прямого wrapper. |
| Task A `030bdd3fbf1bc0d0328ad41599cce67a26dedd1f` | Полный прогон 5/6 завершился тремя отказами. Последний цикл 6/6 меняет только тесты. Перед допуском сохранить точный итоговый SHA, штатный полный прогон и отдельные PASS Sol и Astra. |
| P6, документ `dde440f` в составе `891aa18` | Windows-этапы расписания требуют установленный ProcessOwner, сохранённый StopRef и синхронный beforeSpawn в общем пути выдачи команды. |

- [ ] Записать реальные SHA зависимостей, diff интерфейсов с таблицей и независимые заключения. Устаревший интерфейс уточнить до кода. Нельзя заменять недостающий guard заглушкой, тестовым executor или положительным флагом.
- [ ] Для каждого самостоятельного изменения Luna 6 работает в отдельной ветке, делает проверенный коммит. Sol 6.1 проверяет его независимо, отдельная Astra 6.2 проводит аудит, Terra 6.1 проверяет интерфейс. Предыдущие счётчики не обнуляются. Максимум шесть циклов части.
- [ ] Сначала тест отказа, затем минимальная реализация и повтор проверки. Использовать только временные профили, репозитории и синтетические адресаты. Настройки, токены, бинарники и результаты сборки не включать в Git.

## 0. Сборка исходников до допуска исполнения

- [ ] В отдельной интеграционной worktree от общей базы составить ведомость путей через `git ls-tree`, `git merge-base` и `git diff --name-status`. У `1d8c5f4` и `030bdd3` общий предок `6d75b30`. Получить из `1d8c5f4` полный набор принятых изменений адаптеров и тестов, включая manifest/schema/packages, artifacts/connections/journal/policy/repair-trust/service и model/adapters. Проверить импорты, экспорты и связанные файлы основы. Для P1 действует отдельный остановленный перенос.
- [ ] До результата A6 допустимы офлайн-компиляция схем и сервиса, unit-тесты во временном профиле, подготовка сборочного ресурса и проверка его хеша. Для примерки путей взять `030bdd3`, а окончательный тестовый набор — из принятой ревизии A6. Флаг authorizedHost и публичную команду запуска в такой сборке держать выключенными. Положительные тестовые порты имеют область только файлов тестов.
- [ ] Зафиксировать исходные Git blobs `connections.ts d732f579e1edf6feb8084f9739f926c77eac6248`, `journal.ts 91a625da5f45faf4091433e63408c4a34f1e4eed`, `service.ts e9b34cb3e7477032196b7613eb4c1ad3cf5b9804`. Исходный `transport.ts` сервиса имеет blob `d6cb7f446036599e3a0442413feee931b60fa6cf`. Все четыре пути находятся в `core/src/adapters/`.
  Исходник помощника `core/native/windows/ProcessOwner.cs` имеет blob `ce035d157083003fe171c369d5d56bd44e5cfe5d`. В `core/src/` закреплены `windows-owner.ts 1f33fa0eaba31ffbf22bb83dff6ccf6502e7449e`, `windows-receipts.ts fbdf0394edbf5b6d5cdf07b57f105737ba13d0fb` и `proc.ts d54ac6ed17326885e365df905c053e756cc2328d`. Источник `adapters/transport.ts` для A6 — `43ca1f4ab4dd13d356385943200ec8ed34656991`. Проверить blobs и в конечной ревизии A6.
- [ ] После приёмки A6 отдельно объединить обе версии `transport.ts`. Из сервиса взять ранний запрет `request.method === 'status' && !operation.status → ACCESS`, из Task A — строгий протокол и шестой параметр `localOwner?:LocalOwnerPort`. В `1d8c5f4` invoke принимает только пять параметров. На новом общем SHA проверить отказ до prepare/spawn, положительный status, declared package/rights, Node/Python, ошибки каналов и восстановление. Записать новый blob согласованного transport как результат интеграции.
- [ ] В отчёте каждого этапа указать основание ветки, файлы и различия с принятыми исходниками. Для нового общего SHA требуются штатные проверки, независимые Sol и Astra. Следующие изменения для graph READY, упаковки и поверхности CLI имеют отдельные диффы и свидетельства.

## 1. Единственный владелец профиля, квитанции и сборка

Файлы ядра — `core/src/{runtime,kernel,orchestrator}.ts`, `core/src/adapters/{service,journal,transport}.ts`, `core/src/windows-receipts.ts`, `core/src/{adapter-service,adapter-crash,windows-receipts}.test.ts`.
Main и сборка — файлы раздела 4.4 плана Windows ProcessOwner. Новый внутренний модуль `core/src/adapters/desktop.ts` собирает порты одного AdapterService.

- [ ] В `app/src/main/index.ts` использовать уже выбранный Electron userData и существующий `dataDir=path.join(app.getPath('userData'),'data')`. Привязка учитывает `app/src/main/profile.ts` и прежние профили. После single-instance lock передать через внутренний init в core-host точные dataDir, поколение процесса и OwnerBinary. Kernel в обычном Orchestrator сохраняет отключённый desktop-порт. Перед заменой host завершить предыдущего писателя и дождаться освобождения журнала.
- [ ] Проверить существующих предков dataDir, каталоги и перенаправления до первой записи профиля адаптеров и при повторном открытии. Любая `.git`, включая файл worktree, блокирует размещение. Стабильный profileId создать эксклюзивно. Ошибки доступа, повреждённые метаданные и живой другой писатель блокируют сервис.
- [ ] Сборка Windows вычисляет SHA-256 фактического exe и встраивает его в доверенный main-бандл. Electron builder включает тот же файл в `process.resourcesPath/native/ProcessOwner.exe`. Внутренний init передаёт `{exe,sha256}`. UtilityProcess проверяет файл, создаёт `createLocalOwnerPort(dataDir,profileId,binary)` и проходит self-test запуска и точной квитанции во временной области. Проверить каждый production вход на отсутствие fallback к пути из исходников, PATH или renderer. Затем `new AdapterService(dataDir,ports)` открывает единственный журнал и использует внедрённый lookup до восстановления.
  Подписать события до recover. Внешние вызовы допускать после восстановления индекса и полномочий. При ошибке пометить адаптеры недоступными, не выдавать готовность пустого сервиса. Закрытие вызывает `service.close()` и запрещает новые допуски. Перезапуск после выхода прежнего host.
- [ ] В `bd2a906` шестой параметр invoke фактически `localOwner?:LocalOwnerPort`. Сохранить его вместо передачи голого результата prepare из раннего плана. Добавить `AdapterServicePorts.localOwner?:LocalOwnerPort`, использовать `createLocalOwnerPort(dataDir,profileId,binary)`. Взять результат prepare один раз на метод.
  `AdapterAttempt.id = prepared.target.ref.attemptId`. Добавить к существующим mayHaveSent, sendOrdinal и activeAttemptId поля owner, helperDigest, разрешение START и подтверждение localStop. Строгий загрузчик различает старые попытки без доказательства и новые с проверенной связью. Сохранить привязку к исходному cwd.
  В transport передавать одноразовый порт на эту попытку. Второй prepare, использование для чужого ключа или несовпавший ref запрещены. Оба порта invoke и invokeVerified ссылаются на один реальный транспорт. Второй доступен только после принятой проверки владельца. Доверенный реестр повтора write пока пуст.
- [ ] Для обычной диспетчеризации использовать `authorizeSpawn(ctx,binding,snapshot):void` с текущими правами и поколениями. Для применения результата в desktop и графе повторно загрузить состояние и проверить key, seq, executionId, закрытие и актуальное право публикации. Для делегированного ремонта механизм принятого Task 3 точнее: `RepairTrustPorts.commitAuthority?.epochNow(bounds):string|null` вызывается синхронно под общей властью над изменениями проекта, vault и подключения до публикации CAS. При отсутствии такой гарантии ремонт остаётся недоступным.
  Локальную квитанцию применять к точной попытке. При неизвестном локальном исходе сохранить запрет cwd и эквивалентного write. Независимый status допускается в отдельном cwd. Историческая квитанция не доказывает состояние внешней операции.
- [ ] Проверить падение ядра и помощника, запоздалую квитанцию, рассогласование ref, старый журнал и смену полномочий между resolve и публикацией. После второго рестарта число execute и результатов прежнее. Повторить проверки раздела 4.4 Windows в win-unpacked с отдельным профилем, ресурсом из process.resourcesPath и PATH без csc. Включение production команд требует принятого источника A6 и успешных проверок проекта, ресурса, поколения, хранилища и закрытого IPC в этом профиле.

## 2. Подключения, принятие решений и секреты

Использовать существующий `core/src/adapters/connections.ts` из `1d8c5f4`. Добавить тесты host-привязки в `core/src/adapter-connections.test.ts` и создать `app/src/main/adapter-vault.ts` с `app/src/main/adapter-access.test.ts`. Использовать `core/src/adapters/{packages,schema,policy,repair-trust}.ts` и приватный протокол `app/src/shared/ipc.ts`.

- [ ] Состав `AdapterServicePorts` на принятом SHA — authorizedHost, resolve, authorizeSpawn, optional repairTrust, trustedRetry, invokeVerified, invoke, clock. Связать реальный `resolve(ctx,binding):Promise<AdapterServiceConnection>` с одним `AdapterConnectionStore(dataDir)`. В `authorizeSpawn` синхронно сверять актуальные project, connection, revision, digest, destination и поколения. Порт localOwner, подготовка конкретной попытки и внедрение journal.lookup в разделе 1 — работа интеграции.
- [ ] Использовать `read/list/create/replace/update` существующего connection store. Поля подключения включают gitSha, accountId, configHash, operationsHash, epoch, policyEpoch, trustEpoch, rights, secretRefs и repair. Публикация через `replace(record,expectedEpoch)` либо `update(id,expectedEpoch,mutate)`. В `secrets(method)` передавать актуальные ссылки в закрытый vault Main. Политики Git и торговли использовать из AdapterPolicyStore. Для новой ревизии закреплять собственное доверие. Ремонт требует принятого проверяющего компонента P8w.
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
- [ ] Проверить две конкурентные CLI-команды, чужой project/key, истечение допуска во время READY и попытку decide. При недоступном канале вернуть фиксированную ошибку. Для источника schedule заложить отдельный тип внутреннего вызова. Два одинаковых срабатывания должны находить одну операцию.
- [ ] Перед передачей P6 по `dde440f` предъявить результат запуска установленной сборки с действительным OwnerBinary, profileId и `prepare()/lookup(ref)`. Для каждой связанной program-команды P6 сохраняет ref вместе с claim, executionId и номером команды до START. В общий runProc передать mode=adapter, owned с теми же binary, target и синхронным beforeSpawn, maxBytes до 1 МиБ, input и timeout. Прямо перед START проверить stop, поколение, grant и SHA.
  Проверить обычный выход и ручной STOP с потомком, закрывшим stdio. До передачи профиля/потока подтвердить выход того же HANDLE. При восстановлении проверить lookup и результат конкретной команды. Недостающая квитанция или утраченный результат удерживают claim в карантине. При штатном shutdown дождаться писателей и подтверждений. До готовности общей сборки и host-порта исполнение частей C/D P6 остаётся ожидающим зависимости.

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
