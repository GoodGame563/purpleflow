# T-Invest P10 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Показать проверяемый рублёвый результат и дать владельцу управление мониторингом, отправкой и отменой заявок.

**Architecture:** Чистый Python рассчитывает отчёт по снимку. Встроенный доверенный пакет T-Invest преобразует вызовы P3/P5 в проверенные MCP-операции. GUI, граф и мониторинг используют одно ядро, политику и журнал PurpleFlow.

**Tech Stack:** Windows, Python 3.12 stdlib/Decimal/unittest, Node 22.23.5, TypeScript, Electron, React, Playwright.

**Spec:** [P10 v1](../../specs/investment-runtime.md), [общий контракт](2026-12-02-program-adapters.md), [фоновое исполнение](2026-12-02-background-runtime.md), [процесс](../../specs/development-process.md).

## Global Constraints

- База подготовки 1a9be94. Задачи 1–2 последовательны и независимы от общих движков. Начать их параллельно с разработкой P3/P5.
- Перед задачей 3 взять проверенную интеграцию P3/P5. Сверить реальные экспортируемые типы с планом. При расхождении исправить план, не создавать второе ядро, журнал, Ask, CLI, хранилище секретов или планировщик.
- До банковского отображения нужен отчёт discovery владельца. До сквозной задачи 5 нужны граф, P6 и общий фоновый сервис. Недоступное подключение не мешает испытаниям стенда.
- Код каждой задачи пишет Luna 6 в отдельной ветке/worktree. На точном SHA в отдельных сессиях и копиях работают Sol 6.1 (ревью), независимая Astra 6.2 (аудит), Terra 6.1 (визуальная приёмка GUI).
- Считать устойчиво до шести циклов части, включая первый. После отказа вернуть причины исполнителю. После шестого передать основания, SHA и открытые критерии владельцу.
- При потере доступа один повтор discovery вручную после восстановления, без пробных записей. Технический блокер фиксировать отдельно. Не передавать секреты в терминал, окружение или агента.
- В тестах только вымышленные данные и изолированный профиль. Контрольный сервер доступен только из тестовых зависимостей. Реальное чтение отдельно через GUI. Никаких боевых торговых вызовов при разработке.
- Перед каждым коммитом выполнить проверки задачи, затем `git add --` только перечисленных изменённых файлов, `git diff --cached --check`, `git diff --cached`. Коммит только после просмотра.

Команды PowerShell из корня worktree. Для задач 3–5 дополнительно проверить Node и выполнить `npm ci`.

```powershell
$env:Path = "$HOME\.codex\tools\node-v22.23.5-win-x64;$env:Path"
git status -sb
python --version
function P($part) { python -B -m unittest discover -s tests/invest -p "test_$part.py" -v }
function U($part) { npx --no-install tsx --test "core/src/invest-$part.test.ts" }
function E { npm run test:e2e -w @purpleflow/app -- investment.spec.ts }
```

Проверять exit code после каждой команды. Зелёный прогон требует ненулевого числа тестов.

## Задача 1. История, правила точности и ревизии

Создать `adapters/tinvest/history.py`, `tests/invest/test_history.py`, `tests/invest/fixtures/partial.json`.
Первые два модуля Python импортируются из корня как namespace package. Входные DTO ниже записаны в нотации TypeScript.
Файл partial.json содержит снимок I4 с отдельными строками расходов и подтверждёнными остатками.

```ts
type D = string
type Ref = {id:string, source:string, effective:string, received:string, digest:string}
type Event = {ref:Ref, account:string, sequence:string, currency:string,
  kind:'fill'|'dividend'|'coupon'|'fee'|'tax'|'fund'|'withdraw'|'transfer'|
       'fx'|'securityTransfer'|'unsupported',
  cash:D, uid?:string, quantity?:D, price?:D, shortConfirmed?:boolean,
  link?:string, supersedes?:string}
type Rate = {ref:Ref, date:string, currency:string, nominal:D, value:D}
type Boundary = {at:string,
  cash:{ref:Ref,account:string,currency:string,amount:D}[],
  positions:{ref:Ref,account:string,uid:string,quantity:D}[],
  marks:{ref:Ref,uid:string,currency:string,price:D}[],
  bankNav:{ref:Ref,account:string,currency:string,amount:D}[]}
type Snapshot = {schema:1, normalizer:string, env:'sandbox'|'live',
  accounts:string[], a:Boundary,b:Boundary, events:Event[],rates:Rate[],
  coverage:{ref:Ref,account:string,stream:string,from:string,to:string,
    complete:boolean,opened?:string}[], issues:string[]}
```

- [ ] Написать красный тест. Загрузить fixture в `s` через json.loads и pathlib из каталога теста.

```python
from adapters.tinvest.history import dec, canonical, normalize
self.assertEqual(str(dec("0.000000001")), "1E-9")
for wrong in [1.1, "NaN", "1e3", "12,34", "01", "-0"]:
    with self.assertRaises(ValueError):
        dec(wrong)
self.assertEqual(canonical(normalize(s)), canonical(normalize(
    dict(s, events=list(reversed(s["events"])) + s["events"]))))
```

- [ ] Запустить `P history`. Ожидать ошибки импорта.
- [ ] Реализовать `dec(value:str)->Decimal`, `canonical(value:dict)->bytes`, `normalize(snapshot:dict)->dict`.
  Проверять полное совпадение строки и предел I3 до преобразования. Выход без экспоненты, хвостовых дробных нулей и отрицательного нуля.

```python
pattern = r"-?(0|[1-9][0-9]*)(\.[0-9]{1,18})?"
def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False,
                      separators=(",", ":"), allow_nan=False).encode("utf-8")
```

- [ ] Разбить банковский ID на стабильные идентификаторы компонентов в ref.id. supersedes указывает digest прежней версии. Проверить источник и цепочку исправлений.
  Канонизировать массивы по предметному ключу, события по UTC и числовому sequence. При спорном порядке сохранить проблему, запретить итог. Проверить монотонность границ и членство счетов.
- [ ] Для fill потребовать UID, цену, количество со знаком и подтверждённый валовой cash. Проверять cash = −quantity × price. Расход имеет отрицательный cash, возврат положительный с link. Для transfer, fx и securityTransfer требовать связанную пару или доказанную внешнюю классификацию.
- [ ] Добавить точные проверки конфликта версий, повторной страницы, разрыва покрытия и события на границе. `P history` проходит.
- [ ] Коммит `feat: define reproducible investment history and evidence`.

## Задача 2. FIFO, отчёт и независимая сверка

Создать `adapters/tinvest/ledger.py`, `report.py` в том же каталоге, `tests/invest/test_report.py`.
В `tests/invest/fixtures/` добавить `window.json`, `fx.json`, `transfer.json`, `short.json`, `correction.json`, `gap.json`, `expected.json`.
Работать только с нормализованным Snapshot и I3. Выход `report.calculate(snapshot:dict)->dict`.

```ts
type Metric = {value:D|null,formula:string,refs:string[],issues:string[]}
type Report = {method:'fifo-rub-1',snapshotHash:string,allTime:boolean,
  totalRub:D|null,metrics:Record<string,Metric>,issues:string[],
  holdings:{account:string,uid:string,currency:string,quantity:D,
    basisRub:Metric,marketRub:Metric,openRub:Metric}[]}
```

- [ ] Переписать вручную колонки I4 в expected.json. В тесте `load(name)` читает файл name.json рядом с тестом из fixtures.
  Сравнить каждую колонку, включая деньги и оставшиеся партии. Независимые обязательные проверки:

```python
from adapters.tinvest.report import calculate
for name, total in [("partial","158"),("window","148"),("fx","280"),
                    ("transfer","0"),("short","30"),("correction","156"),("gap",None)]:
    self.assertEqual(calculate(load(name))["totalRub"], total)
self.assertEqual(calculate(load("fx"))["metrics"]["cashFx"]["value"], "90")
self.assertEqual(calculate(load("window"))["metrics"]["openStart"]["value"], "10")
```

- [ ] `P report` должен упасть на импорте.
- [ ] Реализовать `ledger.replay(snapshot:dict)->dict` с очередью партий каждого счёта/UID. Хранить ссылки на вход и выход. Внутри обработки противоположных количеств:

```python
size = min(abs(lot.quantity), abs(remaining))
side = 1 if lot.quantity > 0 else -1
closed += size * side * (execution_rub - lot.unit_rub)
lot.quantity -= size * side
remaining += size * side
```

- [ ] Убрать нулевую партию, продолжить до исчерпания противоположных партий. До начала периода накапливать базу, затем обнулить суммы периода. К концу сохранять количества, базу и ссылки. Отдельно проиграть денежные проводки.
- [ ] В calculate выполнить normalize, SHA-256 canonical, replay и независимую оценку Boundary по I3. Вычисления внутри localcontext с prec=160 и traps[Inexact]=True. При недостающем значении распространять null по зависимостям.

```python
detail = closed + open_end - open_start + dividends + coupons - fees - taxes + cash_fx
control = nav_end - nav_start - funding + withdrawals
delta = detail - control
```

- [ ] Ключи metrics — closed, openStart, openEnd, dividends, coupons, fees, taxes, cashFx, navStart, navEnd, funding, withdrawals, detail, control, delta. Для каждого перечислить ref.id с квалификацией счёта и источника. Для allTime дополнительно проверить начало периода и открытие счетов.
- [ ] CLI `python -B -m adapters.tinvest.report` читает один UTF-8 Snapshot из stdin, пишет canonical(Report) в stdout. Прогнать дважды subprocess.run с одинаковыми байтами, сравнить stdout. Запретить сеть в тесте.
- [ ] Проверить отсутствие комиссии в базе, нетто-дивиденд, возврат налога, обмен, номинал 100, выходной, границу московской даты, потерю цены, передачу партии, смену состава, неизвестное событие и неполную историю с нулевой разницей. Нет искусственного балансирования.
- [ ] `P history`, `P report` проходят. Коммит `feat: reconcile exact ruble FIFO reports against independent balances`.

## Задача 3. Discovery, изолированное чтение и версии данных

Создать в `adapters/tinvest/` файлы `adapter.json`, `main.py`, `mcp.py`, `bindings.py`, `rates.py`.
Создать `tests/invest/{server.py,test_mcp.py}`, `core/src/model/invest.ts`, `core/src/invest/snapshots.ts`, `core/src/invest-read.test.ts`.
Изменить `app/electron-builder.yml`, `app/src/main/adapter-vault.ts`, `core/src/index.ts`, `core/src/kernel.ts`.
Поставить пакет в extraResources. Установка, доступ, проверка Python и discovery через существующий AdaptersPanel.

- [ ] Создать локальный MCP-стенд с двумя страницами каталога, ошибкой доступа и записью вызовов вне профиля. Имена fixture произвольны. Чтение настоящего сервера не требуется для теста.
  `mcp.catalog(rpc)->dict` принимает функцию (method,params) → декодированный result согласованного протокола.

```python
from adapters.tinvest.mcp import catalog
seen = []
def page(method, params):
    seen.append(method)
    return {"tools": [], "nextCursor": "repeat"}
with self.assertRaises(ValueError):
    catalog(page)
self.assertEqual(seen, ["tools/list", "tools/list"])
```

- [ ] `P mcp` должен упасть на импорте. Реализовать transport Streamable HTTP для испытанной версии, включая JSON/SSE, завершение потока, проверку ID, ограничение времени и размера. Не повторять POST записи средствами транспорта.
- [ ] До привязок установить пакет с единственной read-операцией discover. Через GUI получить только безопасную сводку I1. Зафиксировать в закрытом профиле проверенный каталог и версии. При отсутствии доступа оставить банковские привязки выключенными.
- [ ] После discovery реализовать `bindings.map_page(operation:str,result:dict)->dict` и проверки входа/выхода по закреплённым схемам. Валидировать structuredContent либо испытанную JSON-форму text. При isError, неизвестной форме или противоречии вернуть код ошибки. Числа JSON декодировать без float.
- [ ] Проверить тождество обязательных схем и операций перед tools/call. Сохранять в каталоге только доверенные имена/хеши, не отображать сырые описания. Приватный ключ псевдонимов в vault, HMAC от контура и номера счёта внутри пакета. При утрате ключа блокировать торговлю до сверки прежнего журнала.
- [ ] `rates.lookup(date:str,currency:str)->dict` возвращает Rate. Отдельный HTTPS-запрос к Банку России без брокерского заголовка, проверка даты, кода, номинала, размера и отсутствие внешних сущностей XML. Сохранять ответ в снимке, повторный расчёт офлайн.
- [ ] В model/invest.ts перенести DTO задач 1–2. Публичные операции пакета discover, accounts, history-page, boundary, instrument, orders, rates имеют trade.read. Это локальные ID. Историю загружать по одному окну/курсору через общий сервис.

```ts
type ReadScope = {connectionId:string,revision:string,accounts:string[],
  from:string,to:string}
type Revision = {id:string,previous:string|null,report:Report,changedRefs:string[]}
interface Snapshots {
  refresh(ctx:Context,scope:ReadScope,intent:string):Promise<Revision>
  get(ctx:Context,id:string):Promise<Revision>
}
```

- [ ] Реализовать refresh через Operations.submit с детерминированным intent на страницу. Предел ответа P3/P5 1 МиБ. При переполнении делить окно или отмечать пробел. Не обрезать молча.
  Проверенный локальный report.py запускать через существующий proc по закреплённым байтам без секретов. Для локального расчёта передавать UTF-8 через stdin с отдельным пределом 64 МиБ на вход/выход. Сверх него сохранить причину и прежний отчёт.
- [ ] Через writeAtomic сохранить приватные снимки и отчёты в dataDir/invest/<projectHash>/<revisionId>.json, затем обновить указатель последней версии. Публичный журнал содержит очищенную сводку. Если общая проекция Row раскрывает финансовые строки, ограничить её в `core/src/adapters/service.ts` до подключения.
- [ ] В `U read` проверить отказ другого проекта, коррекцию предыдущей ревизии, разрыв загрузки и ноль записей при полном каталоге. `P mcp`, `U read` проходят. Коммит `feat: discover T-Invest capabilities and version private read snapshots`.

### 3a. Перенос проверенного транспорта на принятую базу

План интеграции от 03.12.2026. Выполнить один перенос неизменных файлов, проверки и две независимые оценки кандидата. Цикл исправлений транспорта завершён на **6/6 PASS**. При проблеме переноса остановиться и зафиксировать расхождение. История цикла сохраняется. Для задач 1–2 сохраняются **6/6 FAIL** и остановка до решения владельца. Они не являются зависимостью транспорта.

Отчёты `invest-mcp-foundation-cycle6-sol.md` и `invest-mcp-foundation-cycle6-astra.md` подтверждают I1.1–I1.5 на `88b8033c40b511a5f656fe46acb54c4b4206579a`. Локальные отчёты хранятся вне Git. Проверено чтение tools/list на стенде. Причина исторического расхождения в тесте задержанного подключения остаётся неизвестной.

| Файл режима 100644 | Git blob | Назначение |
|---|---|---|
| `adapters/tinvest/mcp.py` | `a2170456a0c87652083aa7e402875f303769075b` | StreamableHttp.tools_list и catalog на Python stdlib |
| `tests/invest/server.py` | `730ac3a055b19feb5631bf963bac74849299380d` | Локальный HTTP/HTTPS-сервер |
| `tests/invest/test_mcp.py` | `ccbc1dde45cbbc816fae83801d21f2553cf33231` | 25 тестов, синтетические сертификат и TLS-ключ исключительно для localhost |

- [ ] Оркестратор после принятия P6 фиксирует точный SHA интеграционной базы и сообщает его Luna 6. При подготовке основная ветка была на `7669272`, кандидат P6 — `6ad1486`. Проверить фактический SHA, свидетельства принятия P6 и наличие I1.1–I1.6. Создать отдельные worktree и ветку `codex/invest/mcp-integration` на зафиксированной принятой базе. Если она изменилась, заново согласовать конкретный снимок с оркестратором до записи.
- [ ] В чистой worktree сверить HEAD с выданным SHA. Убедиться, что целевые пути свободны, в том числе от неотслеживаемых файлов. Проверить таблицу хешей. Не объединять исходную ветку целиком и не переносить её историю коммитов. Не брать accounting.py, history.py, fixtures, тесты учёта или конфигурацию.
- [ ] Перенести ровно три объекта через Git. Проверить exit code каждой команды и содержимое индекса.

```powershell
$base = git rev-parse HEAD
$src = '88b8033c40b511a5f656fe46acb54c4b4206579a'
$files = @('adapters/tinvest/mcp.py','tests/invest/server.py','tests/invest/test_mcp.py')
git status --porcelain
git ls-tree -r $src -- @files
git restore --source=$src --staged --worktree -- @files
git diff --cached --name-status $base
git diff --cached --exit-code $src -- @files
git diff --exit-code
git diff --cached --check
git diff --cached
```

- [ ] Ожидать три добавления, совпадение с исходными объектами и отсутствие иных изменений. Не менять index.ts и принятое поведение памяти, инструкций, сайтов и фона. Python запускать с -B. Добавлять отдельное локальное правило игнорирования __pycache__ только при доказанной необходимости и с отдельной проверкой состава diff. Не добавлять сертификаты в доверенное хранилище Windows или сборку.
- [ ] Проверить импорты, путь загруженного модуля и самостоятельный запуск. Сетевые проверки MCP ограничены локальным стендом. Не передавать токены, не вызывать банковские API. Из 62 тестов исходной ветки здесь ожидаются только 25 тестов транспорта.

```powershell
python -B -c "from pathlib import Path; import sys, adapters.tinvest.mcp as m; assert Path(m.__file__).resolve()==Path('adapters/tinvest/mcp.py').resolve(); assert not {'adapters.tinvest.history','adapters.tinvest.accounting'}.intersection(sys.modules)"
python -B -m unittest discover -s tests/invest -p test_mcp.py -v
python -B -m unittest discover -s tests/invest -v
```

- [ ] В обоих запусках проверить число тестов и отсутствие пропусков. Проверить tools/list, ноль tools/call, отключённые инструменты, отсутствие авторизации и повторных POST. С подготовленными зависимостями принятой базы выполнить общие проверки. Дополнить их командами принятого P6 для фактического SHA.

```powershell
npm run build:core
npx --no-install tsx --test core/src/memory.test.ts core/src/instructions.test.ts core/src/site-script.test.ts core/src/background.test.ts core/src/background-participation.test.ts
npm run check
npm run build
git diff --cached --check
git status --short
```

- [ ] После просмотра diff создать коммит `feat: integrate reviewed read-only MCP discovery transport`. Сверить `git diff --name-status $base HEAD`, `git diff --exit-code $src HEAD -- @files` и `git diff --check $base HEAD`. Сохранить SHA, базу, список файлов, хеши и результаты.
- [ ] Sol 6.1 в отдельной копии точного SHA повторяет проверки интеграции, включая независимые серии 33, 7, 8 и 10 методов, отдельный монотонный вариант задержки и пример Astra4. Копии внешних сценариев привязать к новому SHA и пути импорта, сохранить исходные отчёты. Независимая Astra 6.2 на том же SHA проверяет критерии I1.1–I1.5, неизменность исходных объектов, отсутствие других переносов и результаты общей сборки. При двух PASS и неизменной базе возможна интеграция fast-forward. Новый SHA при переносе требует свежей проверки и аудита. GUI этот коммит не меняет.

### 3b. Следующая проверка процесса и подключения

Начинать после принятия Windows JobOwner и общего host/vault задачи 4 [плана адаптеров](2026-12-02-program-adapters.md). Зафиксировать их реальные SHA и интерфейсы до записи. Этот этап не открывает исправление учёта и не расширяет принятый код 3a.

- [ ] В `core/src/invest-process.test.ts` вызвать проверенный пакет через существующие `core/src/adapters/transport.ts`, `core/src/proc.ts` и `core/src/windows-owner.ts`. Использовать штатные READY, beforeSpawn, START, STOP, DONE и подтверждение очистки по UUID. Новый исполнитель, отдельный владелец Job Object и обход штатного запуска запрещены.
- [ ] На стенде задержать разрешение localhost. Подтвердить принадлежность Python-процесса пакета и его дочернего процесса разрешения одному Job Object. По отдельности проверить отмену, аварийное завершение Python, core-host и помощника. Независимо подтвердить отсутствие живых потомков и поздних POST. Отсутствие подтверждения очистки показать как неизвестный исход. Не подделывать квитанцию для аварийно завершившегося помощника.
- [ ] Проверить сроки ожидания READY, запуска и очистки по принятому контракту JobOwner. При задержке до START отказать в запуске. После позднего возврата Popen запретить отправку, подтвердить очистку. Измерить задержки на стенде. Один успешный замер не устанавливает жёсткую верхнюю границу системного CreateProcess.
- [ ] В `adapters/tinvest/bindings.py` и `tests/invest/test_bindings.py` отдельно проверить I1.6 на стенде. До DNS закрепить официальный адрес за контуром. Проверить согласование испытанной версии и изоляцию необязательной сессии, отказ при неподдерживаемой версии, дрейф схем и безопасную сводку. Инструменты остаются закрыты до квалификации конкретной привязки. Проверенный клиент 2026-07-28 не доказывает совместимость банка.
- [ ] Подключить манифест, упаковку, AdaptersPanel и штатное хранилище секретов по задаче 3. Сначала проверить на стенде изоляцию проектов и отсутствие реквизитов в журнале. Terra 6.1 проверяет GUI на синтетических данных. Отдельное чтение официального сервера возможно только через готовый GUI и хранилище с разрешением владельца. Не использовать архивные токены, конфигурацию или номера счетов. [Описание банка](https://developer.tbank.ru/invest/mcp) и [параметры подключения](https://developer.tbank.ru/invest/mcp/platforms-connect/n8n-platform) не подтверждают текущие права.
- [ ] Запустить `npx --no-install tsx --test core/src/invest-process.test.ts core/src/windows-owner.test.ts` и `python -B -m unittest discover -s tests/invest -p test_bindings.py -v`. Ревью и независимый аудит проверяют точный SHA и границу фактической проверки. Пока не подтверждены банковские привязки, история, курсы, приватные версии, U read и интерфейс, задача 3 и INV-01 открыты. Расчёты задач 1–2 остаются отдельно заблокированы.

## Задача 4. Отправка, отмена и восстановление

Создать `adapters/tinvest/orders.py`, `tests/invest/test_orders.py`, `core/src/invest/orders.ts`, `core/src/invest-orders.test.ts`.
Изменить `adapters/tinvest/{adapter.json,main.py,bindings.py}`, `tests/invest/server.py`, `core/src/model/invest.ts`, `core/src/adapters/{policy,service}.ts`.
Сохранить trade.submit, trade.cancel, Request, Facts, Reply, Notice и Operations P3/P5.

```ts
type Params = {type:'limit',limitPrice:D} | {type:'market'} |
  {type:'stop',subtype:string,condition:string,triggerPrice?:D,
   child:{type:'limit',limitPrice:D}|{type:'market'}}
type ValueProof = {method:'order-value-1',units:D,currency:string,
  volume:D,obligation:D,margin:boolean,short:boolean,
  bindingHash:string,formulaId:string,refs:string[],validUntil:string}
type Submit = {account:string,instrument:string,units:D,currency:string,
  quantity:D,unit:'lot'|'piece'|'contract'|'base',side:'buy'|'sell',
  expiry:string,params:Params,bindingHash:string,volumeLimit:D,obligationLimit:D,
  margin:boolean,short:boolean}
type Cancel = {account:string,instrument:string,kind:'ordinary'|'stop',orderId:string}
type Observation = {ref:Ref,kind:'ordinary'|'stop',orderId:string,childId?:string,
  filled:D,executionIds:string[],status:'accepted'|'waiting'|'triggered'|
  'partial'|'filled'|'cancelled'|'expired'|'rejected'}
```

- [ ] По discovery заполнить матрицу I5 в руководстве и `adapters/tinvest/bindings.py`. Для каждого обнаруженного подтипа определить закрытый вариант Params со всеми обязательными полями, включая подвижное условие или защитный предел, если они предусмотрены. Для каждого варианта создать отдельную операцию манифеста с capability trade.submit либо trade.cancel. Не передавать произвольный JSON инструмента или неизвестные параметры.
- [ ] Начать с теста оценки лимитной акции. `orders.cash_limit(side:str,units:str,price:str)->tuple[str,str]` возвращает V и B только для доказанного расчёта собственными средствами и свободным активом.

```python
from adapters.tinvest.orders import cash_limit
self.assertEqual(cash_limit("buy","20","12.50"), ("250","250"))
self.assertEqual(cash_limit("sell","20","12.50"), ("250","0"))
with self.assertRaises(ValueError):
    cash_limit("sell","-20","12.50")
```

- [ ] `P orders` падает на импорте. Реализовать `orders.estimate(submit:dict,facts:dict)->dict` с результатом ValueProof. Факты из проверенных read-привязок включают единицы, множитель, цену, шаг, срок, лимит списания, обеспечение, резервы и доступный риск. Для каждой формулы применять Decimal по I5. Неоконченная привязка выключена с кодом причины.
- [ ] Добавить ручные проверки для всех доступных классов и направлений. На стенде испытать минимум следующие примеры.

| Случай | Ожидание |
|---|---|
| Продажа 2 лотов по 10 штук по 12.50, исполнение по 13 | V=250, B=0. При лимите 250 разрешена, при 249.99 блокируется. Поступление 260 сохраняется |
| Рыночная покупка 3 штук, предложения 1×10 и 2×11, подтверждённый предел списания 36 | V=32, B=36. При лимите 35 отказ. Без предела списания отказ. Без глубины и предпросмотра отказ |
| Стоп-покупка 2 штук, активация 51, дочерняя лимитная 52 | V=B=104. Для дочерней рыночной V=102, B требует отдельного подтверждения |
| Облигация 98% от 1000, НКД 7 за бумагу, 2 бумаги | V=1974. Проверить изменение НКД до исполнения при расчёте B |
| Два контракта по 100 пунктов, шаг 0.5 стоимостью 2, обеспечение 90 за контракт | V=800, начальное обеспечение 180. Лимит 200 запрещает отправку |

- [ ] В `core/src/model/adapters.ts` и `core/src/adapters/transport.ts` добавить к Facts.trade вариант TradeTarget & ValueProof, для отмены TradeTarget & Cancel. Применять новый вариант только к закреплённому встроенному пакету. Старые проверки priceCeiling остаются обязательны для прежней схемы. Ветвь выбирает ядро по доверенной ревизии.
- [ ] Сервис предоставляет оценку только чтением, владелец в Ask видит границы volumeLimit/obligationLimit. В Automatic они не выше предела сценария. Общая политика сравнивает масштабированные BigInt и проверяет актуальную единицу, валюту, срок, класс риска, принадлежность и привязку. В execute обновить факты, сверить критерии повторно. Включить в отпечаток Ask закреплённые параметры и границы, исключить время котировки из идентичности команды.

```ts
// V, B, оба предела входа и cap из политики приведены к одному масштабу.
const within = V >= 0n && B >= 0n && V <= volumeLimit && B <= obligationLimit
  && volumeLimit <= cap && obligationLimit <= cap
```

- [ ] Отдельно проверить недопустимый знак цены, некратные количества, истёкшую оценку, рост обязательств после Ask, подмену схемы, чужой счёт/UID и отзыв прав. Для стопов проверить ожидание, истечение, активацию с новым ID и гонку отмены. Отмена дочерней требует самостоятельной команды. Не дублировать её исполнения как сделки родителя.
- [ ] Для submit и cancel задавать отдельные operation, intent, ключи и права. Встроить блокировку по контуру/счёту в общий сервис. Не держать блокировку ожиданием Ask. Проверить повтор через второе подключение и после смены режима.
  Сопоставить margin/short входа с Facts.trade и независимой проверкой в execute. Изменение классификации требует нового входа. Внешний ключ передавать только при подтверждённом контракте. Смена токена, срока, псевдонима инструмента или представления суммы не снимает блокировку неизвестного исхода.
- [ ] Успех submit означает подтверждённое принятие с внешним ID. Последующее состояние получают через orders. Успех cancel требует доказанной отмены остатка. Для потерянного ответа использовать reconcile, запретить retry банковских write в первой версии.
- [ ] Реализовать `appendObservation(previous:Observation[],next:Observation):Observation[]`. Идентичный повтор не меняет историю, позднее наблюдение не откатывает статус, конфликт сохраняется как проблема сверки. Неизвестность команды хранит общий журнал. В учёт передавать только доказанные исполнения с единым ID источника.
- [ ] В `U orders` остановить ядро после принятия на стенде до сохранения ответа. После рестарта проверить независимый счётчик submit=1, сверку по ключу, отсутствие точного поиска, отмену после частичного исполнения и гонку полного исполнения. Проверить все 9 пар режимов, фон и восстановление.
- [ ] `P orders`, `U orders`, `npx --no-install tsx --test core/src/adapter-service.test.ts core/src/adapter-crash.test.ts` проходят.
- [ ] Коммит `feat: enforce bounded T-Invest orders and reconcile broker observations`.

## Задача 5. Экран, фон и отдельные свидетельства подключения

В `app/src/renderer/src/screens/harness/` создать `InvestmentPanel.tsx`, `InvestmentReport.tsx`, `InvestmentOrders.tsx`.
Там же изменить `HarnessScreen.tsx`, `Schedules.tsx`, `OperationDetails.tsx`.
Изменить `core/src/model/{api,protocol,harness}.ts`, `core/src/{kernel,orchestrator,harness}.ts`, `core/src/background/runtime.ts`.
Создать `app/e2e/investment.spec.ts`, `docs/investment-user-guide.md`. Использовать запуск из `app/e2e/harness.ts` и существующие команды политики и решений владельца.

- [ ] Запустить `E` с профилем стенда partial. Ожидать отсутствия экрана.

```ts
await page.getByRole('button',{name:'Инвестиции', exact:true}).click()
await page.getByRole('button',{name:'Обновить данные'}).click()
await expect(page.getByTestId('invest-total')).toHaveText(/158,00/)
await page.getByTestId('invest-total').click()
await expect(page.getByText('fifo-rub-1',{exact:true})).toBeVisible()
```

- [ ] Передать refresh/get через существующий API ядра. Показывать I3, выбор периода и состава, основания каждого показателя, расхождение, исправления, группировки по валюте/инструменту. Для gap скрыть итог и показать причину, для window раскрыть обе границы.
- [ ] Авторизация и смена контура только владельцем. Построить поля по проверенной матрице I5. На каждом экране решения показать контур текстом, маску счёта, UID, тип/подтип, сторону, срок, количество и единицу, цены и условия, формулу, время и верхние значения V и B, валюту, комиссии, риск, режим и внешние ID. Вывести причину недоступности конкретной операции. Переключение контура очищает черновик.
- [ ] E2E на стенде проверяет выбор market/limit/stop, цену активации и цену исполнения отдельно, оценку продажи без верхнего предела поступлений, предупреждение о последующем риске, отказ при отсутствии границы списания и явный выбор отменяемого объекта. Приложить матрицу доступности и проверок к ACCEPT-18.
- [ ] Привязать поля I5 к общей политике сценария. Проверить Ask/Ask, выключенный допуск, одно подтверждение его включения, сохранение после рестарта и новое подтверждение после выключения. В Automatic на стенде дополнительного окна перед маржинальной заявкой нет.
- [ ] Для мониторинга сохранить ReadScope и интервал в существующем расписании. Границу to фиксировать временем запуска, intent — ID срабатывания. После сна объединять пропуски и возобновлять чтение с перекрытием. Протестировать закрытие окна, истёкший доступ и отсутствие торговых вызовов.
- [ ] Terra проверяет Windows, клавиатуру, масштаб 150%, длинные суммы, пустой экран, ошибку авторизации, неполную историю, Ask и неопределённую заявку. Скриншоты только стенда.
- [ ] Выполнить команды по очереди на кандидате интеграции.

```powershell
python -B -m unittest discover -s tests/invest -v
npm run build:core
npm run check
npm run build
E
npm run test:e2e -w @purpleflow/app -- program-adapters.spec.ts background.spec.ts
```

- [ ] В руководстве описать GUI, Python, точность, границы доступности типов и истории, сверку после аварии и отзыв доступа. Коммит `feat: expose investment reports, monitoring and independent order permissions`.
- [ ] На собранном SHA отдельно проверить официальный MCP через GUI владельца с разрешением только чтения. Сверить доступные окна, остатки и цены с источником владельца. Записать только контур, версии, время, доступность и расхождения без реквизитов. При отсутствии доступа оставить ACCEPT-10 открытым.
- [ ] Для ACCEPT-18 приложить счётчики и подтверждённые переходы контролируемого MCP-стенда. Отдельное испытание официальной песочницы возможно только по явному поручению владельца, без создания или пополнения счета. Указать фактическую границу проверки каждой привязки.
- [ ] Sol и отдельная Astra фиксируют SHA, версию конфигурации, I1–I6, результаты, ссылки на безопасные свидетельства и открытые ограничения. После переноса изменений повторить затронутые проверки и аудит кандидата. Готовность P10 не означает готовность всего продукта.
