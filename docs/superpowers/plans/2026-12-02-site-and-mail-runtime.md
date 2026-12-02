# Мастер сайтов и почта Harness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Создавать из GUI проверяемые автоматизации сайтов и собирать вакансии, переписку hh.ru и письма в одну очередь с независимыми правами действий.

**Architecture:** Расширить P3/P5 типизированными шагами и доверенным посредником в host/main. P4 генерирует и ремонтирует пакеты, P6/BG3 хранит расписания и ручные запросы. Импорт и правила работают программно.

**Tech Stack:** Node 22, node:sqlite, TypeScript, WSL2, Electron, React, node:test, tsx, Playwright, IMAP и SMTP поверх TLS.

**Spec:** [P8w/P9](../../specs/site-and-mail-runtime.md), [P3/P5](../../specs/program-adapters.md), [BG1–4](../../specs/background-runtime.md).

## Global Constraints

- База подготовки `1a9be94`. Пути из планов P3–P7 обозначают зависимости. До работы сверить их с SHA принятых частей. Не заменять отсутствующие зависимости собственным оркестратором.
- Luna 6 пишет код в отдельном worktree на ветке `codex/sites/task-N`. Sol 6.1 проверяет каждый законченный коммит, независимая Astra 6.2 проводит аудит, Terra 6.1 проверяет GUI Windows. Не более шести циклов части, включая первый. Отдельный счётчик действует для каждого инцидента ремонта.
- В каждом шаге проверки сначала получить красный тест по заявленной причине. Затем пройти его и регрессии. Примеры ниже — тела тестов node:test с `node:assert/strict`. Каждый стенд создаёт временный профиль, закрывает дочерние процессы и хранит журнал внешних эффектов отдельно от профиля.
- Только вымышленные данные в тестах и Git. Реальные секреты вводит владелец через готовый GUI. Запрещена отправка писем, откликов, сообщений и уведомлений внешним адресатам в рамках обычных проверок.
- Каждая задача завершается просмотром `git diff --cached --check` и `git diff --cached` и отдельным коммитом перечисленных файлов. Записать SHA, команды, exit codes и непройденные живые проверки.

Из корня worktree в PowerShell с Node v22.23.5 выполнить `npm ci`. Команды для шагов ниже

```powershell
function U($name) { npx --no-install tsx --test "core/src/site-$name.test.ts" }
function E($name) { npm run test:e2e -w @purpleflow/app -- "site-$name.spec.ts" }
```

## Карта изменений

| Задача | Результат | Зависимость |
| --- | --- | --- |
| 1 | Доверенное исполнение шагов, сохранение импорта | P3–P6 |
| 2 | Управление отдельным окном Windows | 1, BG3 |
| 3 | Мастер, Git-пакет и автоматический ремонт | 1–2, P4/P7 |
| 4 | Пакет hh.ru и карточки очереди | 1–3 |
| 5 | Почтовый клиент, отправка и распределение | 1, 4 |

## Задача 1. Выполнить пакет и сохранить страницу без потери позиции

[Подзадача 1A](2026-12-02-site-script-schema.md) выделена для независимой реализации и проверки без исполнительных зависимостей. Её закрытая схема определяет формат одного файла на операцию. Пункты ниже про привязку к пакету, посредник и импорт относятся к 1B–1C. Они ожидают приёмки зависимостей, перечисленных в конце плана 1A.

Создать `core/src/model/sites.ts`, `core/src/sites/{script,broker,store}.ts`, `core/src/site-broker.test.ts`, `core/src/sites/testing/fixture.ts`, `app/resources/site-runner.cjs`.
Изменить `core/src/adapters/{schema,packages,transport,policy,service}.ts`, `core/src/model/adapters.ts`, `core/src/{index,kernel,runtime}.ts`, `app/electron-builder.yml`.
В `core/src/background/snapshot.ts` и `app/src/main/backups.ts` включить хранилище в процедуру BG4 согласованного снимка и восстановления.

**Контракт.** Context, Call, Row и Operations берутся из P3/P5. Новый публичный результат ограничить схемой операции. Закрытые типы

```ts
type Item = { kind:string; id:string; revision:string; fields:Record<string,unknown> }
type Batch = { stream:string; seq:number; next:string|null; items:Item[];
  coverage:'partial'|'complete' }
type Lease = { key:string; digest:string; epoch:number }
type StepResult = { kind:'page'; batch:Batch } | { kind:'receipt'; id:string }
  | { kind:'manual'; reason:'login'|'otp'|'captcha'|'identity' }
  | { kind:'drift'|'unknown'|'unsupported'|'forbidden'|'rate-limit' }
interface Broker {
  step(lease:Lease, index:number):Promise<StepResult>
  accept(lease:Lease, page:Batch):'stored'|'replay'|'stale'
}
```

- [ ] Создать `brokerFixture(t)` с разрешённым read, seed-позицией 0 и методом count по таблице объектов. В `site-broker.test.ts` проверить

```ts
const f = await brokerFixture(t)
const p = {stream:f.stream,seq:0,next:'b',coverage:'partial' as const,
  items:[{kind:'order',id:'9',revision:'1',fields:{}}]}
assert.equal(f.broker.accept(f.lease,p),'stored')
assert.equal(f.broker.accept(f.lease,p),'replay')
assert.equal(f.broker.accept(f.lease,{...p,next:'c'}),'stale')
assert.equal(f.count(),1)
```

- [ ] Выполнить `U broker`. До реализации отсутствует обработчик accept.
- [ ] Применить схему 1A к `scripts/<operation>.json` каждой операции. Отдельно проверить привязки имён к маршрутам, параметрам, полям и признакам достоверно пустой выдачи, окончания страницы и поломки.
- [ ] Зарегистрировать Node runner как закреплённый файл P3. Runner в ограниченной среде P4 запрашивает только следующий номер шага по закрытому каналу. Посредник сам загружает неизменяемый скрипт по digest, проверяет состояние перехода, вход и эффект. Нельзя запустить сайт как произвольный доверенный Windows-пакет или изменить runner. Токены и значения авторизации остаются в доверенном транспорте.
- [ ] Перед каждым внешним изменением атомарно потребить право P5 конкретного намерения. Один необратимый эффект на операцию. На переходе проверять HTTPS, origin, порт, разрешённый маршрут, схемы параметров, IP назначения и redirects. Запретить loopback, private/link-local сети и смену адреса после проверки в production. Стенд использует отдельно внедрённый транспорт.
- [ ] В SQLite профиля хранить потоки по проекту, стабильному аккаунту, операции и digest фильтров. Позиция отделена от ревизии пакета. В одной транзакции проверить поколение и seq, записать digest страницы, upsert сущностей, событие распределения и новую позицию. Повтор того же digest при том же seq допустим. На restore закрыть старые lease и сверять P5 до записи.
- [ ] Повторить `U broker` после остановки дочернего процесса до и после commit. Проверить один результат, недоступность другого проекта, запрет смены сервера, просроченный lease, ложную метку read и отсутствие эха тестового секрета. Пройти `npm test -w @purpleflow/core`.
- [ ] Коммит `feat: execute scoped site scripts and checkpoint imported pages`.

## Задача 2. Передать окно владельцу и безопасно вернуть управление

Создать `app/src/main/site-window.ts`, `core/src/sites/handoff.ts`, `core/src/site-handoff.test.ts`, `app/e2e/site-handoff.spec.ts`.
Изменить `app/src/main/{core-host,index}.ts`, `app/src/shared/ipc.ts`, `app/src/preload/index.ts`, `core/src/model/{api,protocol,sites}.ts`, `core/src/sites/{broker,store}.ts`, `app/src/renderer/src/screens/harness/OperationDetails.tsx`.

**Контракт.** Внутренний IPC main↔host использует Lease из задачи 1. В owner preload доступны только open и release.

```ts
type Ticket = { id:string; revision:number }
interface Handoff {
  pause(lease:Lease, why:'login'|'otp'|'captcha'|'identity'):Promise<Ticket>
  open(ticket:Ticket):Promise<void>
  release(ticket:Ticket):Promise<'resumed'|'waiting'|'reconcile'>
}
```

- [ ] В тесте `handoffFixture(t)` создать активный lease, поддельный main и сохраняемый BG3. Рестарт возвращает экземпляр над тем же профилем.

```ts
const f = await handoffFixture(t)
const q = await f.handoff.pause(f.lease,'captcha')
assert.deepEqual(await f.broker.step(f.lease,0),{kind:'forbidden'})
const g = await f.restart()
assert.equal(await g.handoff.release(q),'waiting')
assert.equal(g.externalWrites(),0)
```

- [ ] Выполнить `U handoff`. До реализации pause отсутствует.
- [ ] Создать в main выделенный BrowserWindow с `persist:site-<opaque-id>`, sandbox и contextIsolation, без Node/preload. Не использовать partition BrowserPane, chatWebTab или глобальный CDP. Следовать [рекомендациям Electron](https://www.electronjs.org/docs/latest/tutorial/security) по проверке senderFrame, разрешениям, окнам и навигации.
- [ ] Main назначает webContents и поколение сам. Посредник контролирует запросы окна, включая подресурсы и redirects. Неуправляемые каналы и workers блокировать. Для шага с изменением проверить ожидаемый запрос и адресата до отправки. Если нельзя проверить эффект, вернуть unsupported. Не предоставлять API произвольного клика программе.
- [ ] При pause закрыть очередь команд и отозвать lease до показа ручного управления. Сохранить блокировку, позицию и один BG3. Работу в полёте сверять через P5. При ручном входе разрешить согласованные переходы авторизации, запретить сбор данных формы и снимков. Рестарт восстанавливает ожидание, но не прежние полномочия.
- [ ] После release проверять авторизованную идентичность, состояние объекта и права заново. Не продолжать при несовпадении. Подключить «Открыть и продолжить» к BG3 и настройкам каналов P6. Отказ доставки, закрытие окна и старый Ticket сохраняют ожидание.
- [ ] Пройти `U handoff` и `E handoff` на Windows. Два окна разных аккаунтов, вызов из чужой страницы, отзыв Ask, клик в полёте, закрытие Electron, ручная отправка до возврата, повтор release. Проверить один эффект по независимому серверному журналу.
- [ ] Коммит `feat: hand isolated Windows site sessions to the owner`.

## Задача 3. Создать и восстановить автоматизацию из GUI

Создать `core/src/sites/{builder,repair}.ts`, `core/src/site-builder.test.ts`, `app/src/renderer/src/screens/harness/SiteWizard.tsx`, `app/e2e/site-builder.spec.ts`.
Изменить `core/src/{harness,orchestrator}.ts`, `core/src/model/{api,sites}.ts`, `core/src/sites/{broker,store}.ts`, `core/src/adapters/{packages,policy}.ts`, `app/src/renderer/src/screens/harness/{HarnessScreen,AdaptersPanel}.tsx`, `app/src/renderer/src/styles/harness.css`.

**Контракт.** Методы вызываются с Context, созданным ядром. begin возвращает executionId разработки.

```ts
type Brief = { url:string; goal:string; data:string[]; origins:string[];
  params:Record<string,unknown> }
interface Builder {
  begin(ctx:Context, brief:Brief):Promise<string>
  drift(ctx:Context, automationId:string, digest:string):Promise<string>
  reserve(incident:string):number|null
}
```

- [ ] Создать `repairFixture(t)` с методом fail, фиксирующим завершение неуспешного цикла. Проверить дедупликацию инцидента и лимит

```ts
const f = await repairFixture(t)
const start = () => f.builder.drift(f.ctx,f.id,f.digest)
const [a,b] = await Promise.all([start(),start()])
assert.equal(a,b)
for(let i=1;i<=6;i++) {
  assert.equal(f.builder.reserve(a),i)
  assert.equal(f.builder.reserve(a),null)
  await f.fail(a,i)
}
assert.equal((await f.restart()).builder.reserve(a),null)
```

- [ ] Выполнить `U builder`. До реализации нет сохраняемого инцидента.
- [ ] Собрать мастер из формы Brief, выбора профиля, экрана возможностей и ограничений, просмотра Git diff, результатов проверок, прав и расписания. Отклонять URL с credentials, чувствительными query/fragment, пустую цель и непроверенное расширение origins.
- [ ] Создавать задачу штатного графа P4/P7 с ролями владельца и отдельным worktree. Через ограниченные dynamic tools выдать структуру и синтетические примеры, разрешить запись файлов пакета. До запуска проверить запрет встроенных инструментов и внешнего доступа WSL2. В Git включить script, adapter.json, схемы, runner и тесты. Сверить Git tree и digest P3.
- [ ] Выполнить проверки синтетических ответов, активные ревью и аудит, затем защищённый read-прогон. Показать владельцу результаты до первого подключения. Писать только по отдельной явно выбранной операции и политике P5.
- [ ] В `core/src/sites/repair.ts` подключить [RepairTrust задачи 3 P3/P5](2026-12-02-program-adapters.md) из `core/src/adapters/repair-trust.ts`. Через проверенный owner GUI показать границы preview, выдать grant и предоставить revoke. В host реализовать проверку evidenceId и probeId по журналам P4/P7 и посредника. Внешние команды принимают только ID намерения владельца, без утверждений о прохождении проверок.
- [ ] В одной транзакции сохранить единственный открытый инцидент и номер запуска до вызова агента. Записать executionId, исходный Pin и seq мандата. Получить успешные независимые checks, review и audit точного кандидата. Сохранить RepairRef и evidenceId до activate. Не изменять действующий digest напрямую.
- [ ] Между SQLite инцидентов и файлом подключения P3 нет общей транзакции. При восстановлении прочитать квитанцию до резервирования следующего цикла. Продолжать только при совпадении сохранённой заявки с квитанцией. probeOnce ниже читает сохранённый результат по receiptId или выполняет разрешённую контрольную read-пробу с прежней позиции. Сверить аккаунт и сохранить результат с probeId. Если запуск прерван, допускается повтор только доказанного чтения.

```ts
async function recoverRepair(port:RepairTrust, ref:RepairRef,
  probeOnce:(receipt:Receipt)=>Promise<string>):Promise<Receipt> {
  const prior = await port.lookup(ref.incidentId,ref.cycle)
  const r = await port.activate(ref) // также проверяет совпадение повторной заявки
  if (prior && prior.id !== r.id) throw new Error('REPAIR_CONFLICT')
  if (r.state !== 'probing') return r
  return port.finish(r.id,await probeOnce(r))
}
```

- [ ] При active идемпотентно завершить инцидент, привязать будущие опросы этой автоматизации к новому head. Существующие Binding, ключи P5 и произвольные узлы графа не переписывать. При rolled-back сохранить попытку и продолжить тот же инцидент по свежему seq. При blocked приостановить до решения владельца. Не запускать ремонт при потере входа, CAPTCHA, 429 или недоступном методе.
- [ ] В `site-builder.test.ts` прервать восстановление между каждыми двумя сохранениями и повторить с исходным RepairRef. Проверить одну квитанцию, прежний счётчик, отсутствие повторной отправки и запросов доверия на каждый digest. Подмена evidenceId чужим Git SHA и отзыв между пробой и finish исключают автоматическое продолжение.
- [ ] Пройти `U builder` и `E builder`. Два разных сайта стенда, включая заказы без вакансий. Проверить изменение DOM, расширение прав, отмену, успешный ремонт, rollback и рестарт шестого цикла. Счётчик вызовов модели при повторном опросе равен нулю.
- [ ] Коммит `feat: build and repair versioned site packages from the desktop`.

## Задача 4. Подключить hh.ru и распределить события по карточкам

Создать `examples/sites/hh/{adapter.json,scripts/<operation>.json,checks.json,README.md}`, `core/src/sites/{queue,rules}.ts`, `core/src/site-jobs.test.ts`, `app/src/renderer/src/screens/harness/JobsPanel.tsx`, `app/e2e/site-jobs.spec.ts`.
Изменить `core/src/model/{api,sites}.ts`, `core/src/sites/{broker,store}.ts`, `app/src/renderer/src/screens/harness/{HarnessScreen,SiteWizard}.tsx`, `app/electron-builder.yml`.
Публиковать пример с общим runner как проверенный шаблон для мастера. Он не даёт полномочий до подключения.

**Контракт.** События вакансии, отклика, сообщения и письма передаются как Item задачи 1. Сопоставление ограничить проверенными ссылками внутри проекта.

```ts
type Candidate = { card:string; basis:'thread'|'vacancy-url'|'manual' }
type Link = { card:string|null; evidence:Candidate[] }
function link(candidates:Candidate[]):Link {
  const ids = [...new Set(candidates.map(x=>x.card))]
  return {card:ids.length===1 ? ids[0]! : null,evidence:candidates}
}
```

- [ ] Написать тест с конкурирующими основаниями. Запустить `U jobs`. До реализации отсутствует link.

```ts
const a:Candidate = {card:'vac-1',basis:'thread'}
const b:Candidate = {card:'vac-2',basis:'vacancy-url'}
assert.deepEqual(link([a,b]),{card:null,evidence:[a,b]})
assert.equal(link([a,a]).card,'vac-1')
assert.equal(link([]).card,null)
```

- [ ] Проверить текущие условия и обновить матрицу операций по публичной схеме HH из спеки. В шаблон включить поиск, чтение переписки, просмотр откликов, ответ и подачу отклика. Для каждого способа указать требуемую роль, статус поддержки, отсутствие/наличие проверки записи, изменяющие побочные эффекты и способ сверки.
- [ ] Для API закрепить разрешённые фильтры, User-Agent по правилам HH, верхнюю границу выдачи и тип авторизации. Упорядочивать проход с перекрытием, сообщать о пропусках. Для разрешённого браузерного пути задавать шаги на основании доступного интерфейса и валидировать ID, отправителя, вакансию и выбранное резюме. Не придумывать API подачи отклика.
- [ ] Сохранять идентификаторы переговоров и чатов раздельно, связывать только по подтверждённому внешнему ID. Сверять результат ответа по серверному сообщению, отклика по паре резюме/вакансия и серверному статусу. Не считать истечение времени или совпавший текст подтверждением.
- [ ] Реализовать link, ручную привязку с историей и обратимым снятием, фильтры по источнику, статусу и компании, приоритет и категорию правил. Сохранять решение по ID события и версии правила. Повтор импорта не переотправляет действие. Историю распределения показывать отдельно от серверных подтверждений.
- [ ] В JobsPanel вывести поля карточки из JOB-02, последнюю синхронизацию каждого потока, источник, ссылку, основания и вопросы владельцу. Экспортировать чтение очереди через P3 CLI/JSON с правами проекта и маской доступных полей. Отправку и отклик проводить только через Operations.submit.
- [ ] Пройти `U jobs` и `E jobs`. Две страницы с повтором, новый ответ в старой ветке, чат без вакансии, одинаковая компания, 403, пустая страница и исчезнувший селектор. После принятия записи оборвать ответ, переключить транспорт и проверить отсутствие повторного эффекта. Внешний журнал стенда должен отличать отметку просмотра от получения истории.
- [ ] Коммит `feat: connect HeadHunter jobs and conversations to the rule queue`.

## Задача 5. Подключить почтовые ящики и действия

[Этап 5A](2026-12-03-mail-read.md) разрешает отдельно разработать закрытую библиотеку чтения и локальный TLS-стенд. До приёмки host, vault и хранилища результатов библиотеку не подключать. Для 5A использовать частную установку зависимостей по отдельному плану. Привязка страницы к Batch, GUI и почтовые изменения остаются в следующем этапе.

Создать `core/src/sites/{mail,mail-sync}.ts`, `core/src/site-mail.test.ts`, `app/src/main/{mail-client,mail-auth,mail-client.test}.ts`, `app/src/renderer/src/screens/harness/MailAccounts.tsx`, `app/e2e/site-mail.spec.ts`.
Изменить `app/package.json`, `package-lock.json`, `app/src/main/{core-host,index,adapter-vault}.ts`, `app/src/shared/ipc.ts`, `app/src/preload/index.ts`, `core/src/model/{api,sites}.ts`, `core/src/adapters/{policy,transport}.ts`, `core/src/sites/{queue,store}.ts`, `app/src/renderer/src/screens/harness/{HarnessScreen,JobsPanel}.tsx`.

**Контракт.** Закрытый встроенный транспорт P3 привязан к доверенному коду main. Модель и пакет сайта не получают IMAP-команды или SMTP-соединение. Публичные операции почты входят в обычный реестр подключений.

```ts
type Position = { folder:string; validity:string; uid:number }
function mailId(account:string,p:Position):string {
  return JSON.stringify([account,p.folder,p.validity,p.uid])
}
type MailAction = 'mail-read'|'mail-label'|'mail-draft'|'mail-send'
type Acceptance = { accepted:string[]; rejected:string[]; receipt:string }
```

- [ ] Создать тест смены поколения папки. Выполнить `U mail`. До реализации отсутствует mailId.

```ts
const p = {folder:'INBOX',validity:'41',uid:1}
const k = mailId('one',p)
assert.equal(k,mailId('one',{...p}))
assert.notEqual(k,mailId('two',p))
assert.notEqual(k,mailId('one',{...p,validity:'42'}))
assert.notEqual(k,mailId('one',{...p,folder:'Archive'}))
```

- [ ] Закрепить совместимые версии [ImapFlow](https://imapflow.com/docs/api/imapflow-client/) и [Nodemailer](https://nodemailer.com/smtp) с lockfile. Запретить протокольное логирование, внешние файлы и URL в письме, произвольные заголовки и передачу секретов без проверенного TLS.
- [ ] В GUI дать выбор нескольких ящиков, папок, серверов, портов, авторизации и независимых операций. Первая проверка выполняет только LIST/EXAMINE и чтение. Для SMTP отдельно проверять возможность авторизации без отправки. До получения подтверждения не показывать готовность.
- [ ] Привязать ссылку vault к аккаунту, провайдеру, серверу и назначению. При смене сервера требовать повторное подключение. Для OAuth2 зарегистрировать desktop client по правилам выбранного провайдера, проверить state, PKCE S256, redirect, issuer, scopes и идентичность. Обновлять токен под блокировкой аккаунта с учётом ротации. Отзыв возвращает BG3 для входа.
- [ ] В mail-sync применить mailId и Batch. Ограничить чтение диапазоном UID до зафиксированного UIDNEXT, проверить пустой диапазон перед FETCH. Смену UIDVALIDITY обрабатывать пересканированием с сохранением истории. Использовать серверные mod-sequences при поддержке или периодически сверять флаги и состав папки. Сбои не удаляют объекты.
- [ ] Выводить безопасный текст MIME с ограничением размера без загрузки изображений, HTML-скриптов и вложений. Для связи с вакансией использовать явную каноническую ссылку или подтверждённую ветку. При дубликате Message-ID сохранять отдельные экземпляры. Непроверенный адрес отправителя не даёт права на автоматическое действие.
- [ ] Для ярлыка сверить capabilities и повторно прочитать флаги. Для черновика проверить папку Drafts и серверный UID. До SMTP показать From, To, Cc, Bcc, тему и содержание, закрепить их digest и стабильный Message-ID. Успех фиксировать по финальному принятию DATA и результату каждого адресата. При частичном принятии не повторять весь список. Потеря финального ответа сохраняет unknown P5.
- [ ] Пройти `U mail`, `npm test -w @purpleflow/app` и `E mail`. Локальный TLS-стенд проверяет реальные команды и отсутствие Seen, отклоняет чужой сертификат, меняет UIDVALIDITY и токен, принимает DATA перед разрывом. При рестарте второй DATA отсутствует. Canary-секрет не появляется ни в артефактах, ни в ошибке.
- [ ] Коммит `feat: sync selected IMAP accounts and gate mail actions independently`.

## Выпуск и доказательства

- [ ] На общем SHA из корня пройти регрессии с exit 0

```powershell
npm run build:core
npm run check
npm run build
npm run test:e2e -w @purpleflow/app -- site-handoff.spec.ts site-builder.spec.ts site-jobs.spec.ts site-mail.spec.ts program-adapters.spec.ts harness-workflow.spec.ts
```

- [ ] Sol проверяет входы GUI/CLI/графа, эффекты и границы доступа. Astra независимо воспроизводит аварийное завершение и восстановление. Terra проверяет в Windows клавиатуру, фокус при передаче окна, длинные адреса, смену проекта, разные состояния подключения и недоступные каналы.
- [ ] Выполнить отдельные живые проверки ниже. Хранить только обезличенные квитанции, SHA, версии, счётчики, транспорт и причину пропуска. Запросить недостающую авторизацию через рабочий GUI.

| Проверка | Что необходимо получить |
| --- | --- |
| P4 и мастер | Настоящий Desktop app-server создаёт и ремонтирует пакет для контролируемого сайта. Подтверждены запрет встроенных инструментов, WSL2, отдельные роли и Git SHA. Два повторных опроса обходятся без модели. |
| ACCEPT-17, hh.ru | Владелец задаёт цель, аккаунт, права и проходит доступный ручной вход в Windows. После возврата и рестарта мастер продолжает с прежней позиции. Отдельно записать фактически доступные способы и ограничения. Не провоцировать CAPTCHA. |
| ACCEPT-09 | Реальные вакансия, сообщение рекрутера и письмо получены через зарегистрированные операции. Агент читает разрешённый результат. Видны правило, неоднозначность при наличии и новый ответ в ветке. Повтор и расписание не создают дублей и не вызывают модель. |
| Почтовая авторизация | Владелец выбирает провайдера и папки. Проверить фактически выбранный способ, повторный вход и права. Непроверенные способы и провайдеры перечислить отдельно. |
| Изменения | Отдельная явная санкция на точное живое действие и адресата. Сверить каждую разрешённую операцию HH, ярлык, черновик и SMTP по ответу сервиса. При отсутствии санкции живую запись не выполнять. |
| Каналы D-12 | Проверить выбранные владельцем каналы отдельно. Telegram требует подключения и выбора адресата. Ошибка доставки сохраняет нерешённый запрос. |

- [ ] Для каждой строки отметить «прошло», «не прошло» или «не проверено». Отсутствие разрешённого пути к переписке соискателя блокирует соответствующий критерий. Успешный стенд не закрывает живые проверки.
