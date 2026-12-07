# HeadHunter public: только чтение анонимных вакансий

Пакет `headhunter-public@1.0.0` использует Python stdlib и protocol 1 Harness. Две операции: `search` возвращает краткие snippets, `get` — полную публичную карточку по точному ID. Пакет не удостоверяет аккаунт HH и не поддерживает авторизацию, сообщения рекрутеров, почту, отклики или изменение резюме. У него нет секретов, cookies, Authorization, прокси из окружения, redirect или автоматических повторов.

Основание — подготовка Astra от 06.12.2026: `D:/codex-evidence/accept09-hh-public-adapter-plan.md`, SHA256 `BF91BBE960B114D2B072FC294F186CDB96D553F431A9C6B08F7AB98CDBE1BD55`. Официальная OpenAPI 1.0.0 в подготовке: SHA256 `31674571367c39b3cd4ff4b57b13776dd7627f1d710a426df27fb8f2453f50a1`. Публичные методы [поиска](https://api.hh.ru/openapi/redoc#tag/Poisk-vakansij/operation/get-vacancies) и [просмотра](https://api.hh.ru/openapi/redoc#tag/Vakansii/operation/get-vacancy), [требования к запросам](https://api.hh.ru/openapi/redoc#section/Obshaya-informaciya/Trebovaniya-k-zaprosam), [ошибки HH](https://github.com/hhru/api/blob/master/docs/errors.md). Содержание этих источников передано в готовом плане; живые HTTP-проверки здесь не выполнялись.

## Установка и протокол

Для инспектора 05 скопируйте **только** `adapter.json` и `main.py` в новую собственную папку вне Git, например на D:. Исходник внутри репозитория инспектор намеренно не принимает. Укажите выбранный абсолютный путь к `python.exe`. Manifest проходит настоящий Core `inspect` и `install`, содержит закрытые object schemas, read capability `site.read`, `retry:{intervalMs:1000,limit:0}`, `status:false` и `files:['main.py']`. Зависимости устанавливать не нужно.

Привязка подключения: `destination: "https://api.hh.ru"`, account label наподобие `anonymous-public` (это не HH account ID), config:

```json
{ "projectContact": "https://github.com/GoodGame563/purpleflow" }
```

Контакт — настоящий личный репозиторий проекта, указанный в основном README. User-Agent: `Harness-HHPublic/1.0.0 (+https://github.com/GoodGame563/purpleflow)`. Email не выдумывается. Другой контакт требует отдельного осмысленного изменения пакета, а не поля для токена. Ввод не принимает секреты.

`preflight` проверяет runtime/config и TLS/certificate connectivity к фиксированному `api.hh.ru:443`. Он возвращает ready с runtime/config/connection, **не доказывает** HTTP-доступ, вход или разрешение следующего запроса HH. При разработке эта TLS-проба внедряется локально и не выходит в сеть. Production execute делает только GET `/vacancies` либо `/vacancies/{decimal_id}`; маршруты строятся локально, URL из карточки не используется для запроса.

Успех execute: точные protocol/method/key/operation, `state:'succeeded'`, output, `artifacts:{}`. Ошибка: те же четыре поля и `state:'rejected'`, без выдуманных reason/code в reply. Безопасный диагностический код идёт в stderr, без сырого ответа, фильтров, URL запроса, секретов и stack trace. Текущий публичный GUI 05 не обязан показывать этот внутренний HH-код или Retry-After: богатый разбор требует отдельного маппинга broker. Владелец пока видит фактически поддержанное rejected/unavailable; пакет не выдаёт ошибку за пустую успешную страницу.

## Страницы, проекции и доверенные входы

Search input: `text`, `per_page` (целое 1–100), `date_from` с timezone, `firstPageOfPass`; необязательные `area` (десятичный ID), `date_to`, `cursor`. HH `page` вычисляется из сохранённого cursor, не является свободным вводом. При отсутствии date_to берётся текущее UTC-время, округлённое вниз до пяти минут. Границы публикаций HH округляет до пяти минут; новое окно начинается минимум на один такой интервал раньше прежнего watermark, с повторным использованием стабильных ID/revision. Это не сбор произвольных правок старых публикаций.

Cursor связан с фильтрами, projection, закрытым from/to, page и номером прохода. Продолжение после рестарта сохраняет прежнее окно. До HTTP границы cursor проверяются как собственные канонические UTC-строки с пятиминутным округлением; from не выходит за нижнюю границу, cycle zero начинается ровно с base_from. Верхняя граница совпадает с фиксированной округлённой date_to; для динамического окна она не позднее округлённого текущего времени, а при продолжении используется сохранённый прежний to. При том же временном watermark новый проход получает другой cycle, поэтому новый next не совпадает с предыдущим checkpoint. Живая выдача может изменяться между страницами; coverage всегда `partial`. Каждый ответ проверяется на внутреннюю согласованность found/pages/per_page/page и числа items; противоречивый срез получает HH_SCHEMA без нового cursor. Счётчики разных ответов не считаются неизменяемым snapshot: корректное уменьшение выдачи допускается. Доступная глубина ограничена 2000, консервативно используется `floor(2000/per_page)` полных страниц. Усечённый проход получает blocked cursor и диагностику `HH_LIMIT depth=2000; narrow_filters`, **не** terminal или watermark завершённого окна. Признак усечения не исчезает, если found позже уменьшился. Нужно сузить фильтры и начать отдельно согласованный stream/query; пакет не «дочитывает» недоступный хвост.

Get input: `id` (положительный десятичный), `firstPageOfPass`, необязательный `cursor`. ID ответа обязан совпасть с запросом. Snippet и full description дают разные format-bound revision. HTML преобразуется в обычные NFC-строки без script/style/template. Сохраняются только title/company/location/employment/text/url; произвольные контакты и сырой JSON не импортируются. Неизвестные опциональные строки пусты. SHA256 revision зависит только от версии проекции, ID и этих содержательных полей, не от времени чтения, страницы и порядка JSON-ключей. Полный текст не дополняется веером GET из search.

**Обязательная привязка broker 05/02:** search и get должны использовать отдельные проекции/stream, например `hh-public-search-snippet-v1` и `hh-public-full-detail-v1`. Для сокращённого vacancy ref 09 нужны также разные logical source IDs, например `headhunter-public-search` / `headhunter-public-detail`; один source/account/id сразу в двух streams иначе намеренно неоднозначен для reader. Название пакета при этом остаётся headhunter-public. Нельзя привязать snippet и detail к одной записи и перезаписывать полный текст кратким.

В schema 05 нет null-типа. Страница с данными, включая последнюю, содержит новый непустой `next`. Даже пустой завершённый scan сначала выдаёт watermark в next. Следующий вызов в **том же** проходе возвращает `{items:[],coverage:'partial'}` без next и без GET. Broker переводит только эту форму в `next:null` collector. Та же watermark-строка при **новом** проходе начинает новое перекрывающее окно. `firstPageOfPass` поэтому вычисляется действующим владельцем 02 из `pageNo === 1`, а не принимается от renderer как исполненная выдача. Если такой метки и отдельных projection bindings ещё нет, сквозной регулярный сбор остаётся неподтверждённым. Project/stream/seq и выдача/clean outcome остаются в Core.

## Диагностика и ограничения HH

| Код stderr             | Действие                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| HH_BAD_REQUEST         | Проверить фильтры, timezone, cursor, выбранную операцию и заголовок/контакт.                                                  |
| HH_CAPTCHA / HH_ACCESS | Остановить сбор; показать участие владельца или недоступность. Никакого обхода или автоматического повтора.                   |
| HH_NOT_FOUND           | Точная карточка отсутствует/недоступна; не считать её полученной и не подменять другой.                                       |
| HH_LIMIT               | При 429 остановиться, учесть безопасные Retry-After seconds/date из stderr; при depth сузить фильтры. Не продвигать terminal. |
| HH_REDIRECT            | Остановиться; проверить официальный фиксированный origin. Не идти по Location.                                                |
| HH_UNAVAILABLE         | Сеть/TLS/сервис недоступны; возможен только отдельный разрешённый повтор позднее.                                             |
| HH_SCHEMA              | Неподдержанная/повреждённая схема, слишком большой ответ или другой ID; проверить/обновить пакет.                             |

JSON ограничен 1 MiB, duplicate keys и нечисловые JSON-константы отвергаются. Ошибка не меняет cursor и не публикует данные. У HH для поиска отдельно описана CAPTCHA на последующих запросах без токена. Наличие первого публичного результата не обещает работающий анонимный регулярный импорт. Глобальная OpenAPI описывает OAuth; это ограниченный anonymous reader, а не verified account или обход авторизации.

## Локальные проверки и оставшаяся приёмка

```powershell
$env:TEMP='D:/CodexTemp'
$env:TMP='D:/CodexTemp'
$env:PYTHONDONTWRITEBYTECODE='1'
& 'C:/Python312/python.exe' -B -m unittest discover -s examples/adapters/headhunter-public -p 'test_*.py' -v
$env:HARNESS_TEST_PYTHON='C:/Python312/python.exe'
& 'C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe' node_modules/tsx/dist/cli.mjs --test examples/adapters/headhunter-public/package.test.ts
```

Python tests используют opener/HTTP loopback fixtures, подтверждают revision/changed content, ID/schema ошибки, CAPTCHA/403/429/404, safe diagnostics, запрет proxy/redirect, cursor binding/restart, watermark/terminal/new pass и sticky depth limit. Node test копирует настоящий пакет за пределы Git, выполняет Core inspect/install, запускает именно установленный CLI handler в настоящем выбранном Python с mock opener и проверяет input/output фактическими схемами 05. Он проверяет Unicode и legal preflight/rejected replies. Это не штатный native transport, ProgramAdapters GUI, Windows owner, плановый импорт или живой доступ. Package digest и сведения проверок сохраняются вне Git в evidence; source freeze не закрывает ACCEPT-09.01 или JWS-04.

Проверки R1 на `e6e1fc5`: Python 15/15, Core inspector/install + installed CLI 1/1; scoped TypeScript, ESLint, Prettier, Python syntax/whitespace и diff-check — exit 0. Python formatter/linter не устанавливался: stdlib syntax/whitespace не выдаётся за отдельный PEP8-аудит. Свидетельства сохранены: `D:/codex-evidence/accept09-hh-public-r1/`. Независимое SOURCE-ревью R1 дало REQUEST_CHANGES по двум замечаниям; зелёные локальные проверки не означали приёмку.

R2 исправляет оба замечания из `D:/codex-evidence/accept09-hh-source-e6e1fc5/source-review.md`, SHA256 `8966313A5EEA770461F599FD637D2665002D967FC384E694DDDA9EE34949BF96`. Противоречивые found/pages/items дают rejected без output/next/terminal. Сохранены достоверно пустой found=0, согласованные изменения живого среза и sticky усечение глубины. Повреждённые explicit/dynamic upper bounds, lower bounds, непятиминутные или неканонические границы отвергаются до HTTP. Это не новое хранилище, не авторизация и не автоматический повтор.

Проверки R2: Python 17/17; actual Core inspector/install + установленный CLI с mock opener 1/1, включая оба отказа через настоящий JSON-протокол; scoped TypeScript/ESLint/Prettier, Python syntax/whitespace и diff-check — exit 0. Четыре исходные наблюдательные пробы reviewer повторены: противоречивые ответы отвергнуты, damaged explicit window дал HH_BAD_REQUEST с **нулём** HTTP-вызовов, пустое окно и пятиминутное перекрытие сохранены. Свидетельства `D:/codex-evidence/accept09-hh-public-r2/`: `python-tests.log`, `package-tests.log`, `package-inspection.json`, `reproduced-reviewer-probes.log`, `typecheck.log`, `eslint.log`, `prettier.log`, `python-syntax.log`, `freeze.json`. Package digest изменяется вместе с main.py; manifest schema и разрешения не расширены. Окончательный SOURCE R2 ещё требует независимого повторного ревью.

До отдельного GO никаких HH GET, TLS-подключений, auth или real data не было. После SOURCE PASS возможны не более **трёх суммарных** публичных GET только по отдельному разрешению Root, со stop при первом отказе и обезличенным свидетельством. Повторный live import не обещан. Конкретный установленный аккаунт, messages/mail и writes требуют других пакетов и самостоятельной приёмки. Общий source wizard и интеграция 02/05/09 этим пакетом не реализуются.
