# Telegram: уведомление о запросе участия

Пример пакета для существующего механизма программных подключений 05 и канала уведомлений 11. Он отправляет только текст:

> Harness: требуется ваше участие. Откройте центр запросов.

Резюме, заметки, название проекта, причина остановки и содержимое запроса во внешнее сообщение не попадают. Уведомление не отвечает за владельца и не разрешает продолжить ручной шаг. Запрос и история остаются в Harness независимо от доставки.

## Подключение владельцем

Нужен существующий Node 22; дополнительных зависимостей или фонового сервиса нет. Зарегистрируйте пакет обычным механизмом 05, выбрав Node runtime. Источник для проверки/установки экспортируется в отдельную папку вне Git. Проверка PackageInspector не ослабляется.

Конфигурация пакета — пустой объект `{}`. `botToken` и `chatId` задаются только через защищённые ссылки секретов существующего 05. Оба доступны только execute; preflight/status не получают секретов. Не добавляйте их в config, вход операции, Git, аргументы процесса, переменные окружения, логи или отчёты. Адресат — защищённый числовой chat ID либо обычный `@username` в ASCII. Поддерживаются канонические ненулевые signed decimal ID до 52 значащих бит и базовые username длиной 5–32 символа из латинских букв, цифр и `_`. Форматы вне этого ограниченного набора отклоняются локально.

Пакет называется `telegram-notifications`, операция `notify`, право `write/generic.notify`. Назначение — ровно `https://api.telegram.org` либо `https://api.telegram.org/`; произвольный API URL, порт, proxy, переадресация или локальный сервер не настраиваются. 11 использует подключение только с автоматической политикой этой операции и обеими защищёнными ссылками. Ask, отсутствие ссылок или отключённый канал не считаются настроенной доставкой. Пакет не создаёт свои секреты, очередь или журнал.

## Что подтверждает результат

`preflight: ready` проверяет только локальный контракт/runtime/config. Строка checked=`connection` не доказывает сеть, токен, адресата, доступ к аккаунту или живое подключение. Preflight не делает ни одного HTTP-запроса. Открытие раздела и refresh не должны запускать preflight или отправку.

`succeeded` с `{accepted:true}` означает полный успешный ответ Bot API с положительным безопасным целым `message_id`. Это подтверждение API, **не прочтение человеком, не показ уведомления на устройстве и не ответ владельца**. Необязательный `externalId` — только строковый message ID, без chat/account/username. При совпадении с защищённым значением он опускается.

Целое значение `message_id` и `error_code` проверяется по исходной десятичной лексеме до JSON.parse и округления: точные целые, включая `1.0`/`1e0`, поддерживаются; дробь, которая округлилась бы в целое, остаётся unknown. Внешней parser-зависимости нет.

| Исход | Результат пакета |
| --- | --- |
| Полный успешный HTTP-ответ, `ok:true`, корректный `result.message_id > 0` | succeeded, accepted=true |
| HTTP 400/401/403/404/429, полный JSON `ok:false`, совпадающий error_code | rejected, без сырого description |
| Таймаут, обрыв, 408/5xx, redirect, неполное/большое/неоднозначное тело, ID=0 | unknown |

HTTP ограничен одним запросом, 10 секундами и ответом 64 KiB внутри 15-секундного таймаута операции. Отправляется только JSON `{chat_id,text}` на фиксированный HTTPS-хост. Значения requestId/version туда не передаются. Не используются разметка, кнопки, preview-настройки, платные рассылки или содержимое владельца. Тело, заголовки и URL ошибки не выводятся. stderr содержит только фиксированные `TELEGRAM_BAD_REQUEST`, `TELEGRAM_REJECTED` или `TELEGRAM_UNKNOWN`.

**Автоматического повтора, server-side dedupe и сверки статуса здесь нет.** Manifest: status=false, idempotency=none, retry.limit=0. Повторный самостоятельный вызов способен отправить второе сообщение. Существующий журнал 11 должен удерживать неизвестный исход без новой отправки; явный owner retry относится только к его предусмотренному состоянию failed. Неизвестный ответ может означать, что Telegram уже принял сообщение. `retry_after` или перенос чата не запускают повтор и не меняют адресата. Пакет не открывает удалённое управление браузером или внешними действиями.

## Закрытый контракт

Actual protocol 1 wire: protocol, method, key, operation, destination, config, input, secrets; валидируемые optional facts/externalId. connectionId остаётся в host journal/current connection/pins и не сериализуется. Для exact transport comparison preflight facts возвращают исходное из двух разрешённых destination.

Input `{requestId,requestVersion,text}`, все поля обязательны, лишние запрещены. requestId — opaque ASCII `[A-Za-z0-9][A-Za-z0-9._:-]{0,199}`, requestVersion — safe integer >=1, text — единственное фиксированное значение выше. Эти идентификаторы принадлежат существующему 11, не являются Telegram idempotency key. Output — закрытый `{accepted:boolean}`; только succeeded возвращает accepted=true и artifacts={}. Неуспех не маскируется accepted=false в успешном ответе.

Внешняя функция HTTP не выбирается через config, wire или окружение. Экспорты CJS для fake/injected тестов не являются renderer API. Unsupported status, если его вызвать напрямую вне обычного manifest flow, вернёт unknown без HTTP; транспорт Core сам запрещает status при status=false. Cancel не поддержан.

## Проверки и область подтверждения

Из корня репозитория, с TEMP/TMP на D:, установленным Node:

```text
node node_modules/tsx/dist/cli.mjs --test examples/adapters/telegram-notifications/protocol.test.cjs examples/adapters/telegram-notifications/http.test.cjs examples/adapters/telegram-notifications/package.test.cjs
```

Тесты используют только искусственные строки и fake HTTP. Реальный `https.request` в HTTP-тестах заменён запретом; счётчик попыток обращения к нему обязан оставаться нулём. Проверяются точный wire, preflight без секретов/HTTP, закрытый input, защищённый адресат, API acknowledgement/rejection/unknown, лимиты, таймаут с поздним ответом, обрыв после возможного принятия, отсутствие повторов и утечки синтетических секретов. PackageInspector проверяет реальные manifest/source/runtime bytes в собственной D-копии вне Git, без установки и выполнения операции.

Serializer зафиксирован по базе `45ccc6665e39c9580dc57fd6aedfd2a272782766`, blob `core/src/adapters/transport.ts` — `0db2f71d0719263956a6a5cb21f3d23e113d38fb`; SHA256 чистого выражения wire — `516657ddc8a03df198129d79584351034f37fdfb60b61199b303f7f1b5b80d98`. Тест выполняет только это выражение и canonical serialize/parse, без native invoke. Эти проверки не доказывают живой канал, GUI-приёмку или доставку владельцу. Реальные токены, адресаты и сообщения в разработке не использовались.

## Официальные источники

Сверено 07.12.2026: [HTTPS и структура ответа](https://core.telegram.org/bots/api#making-requests), [sendMessage](https://core.telegram.org/bots/api#sendmessage), [Message и ID=0](https://core.telegram.org/bots/api#message), [ResponseParameters](https://core.telegram.org/bots/api#responseparameters), [базовый username](https://core.telegram.org/method/account.checkUsername), [числовые dialog ID](https://core.telegram.org/api/bots/ids). В документированном контракте sendMessage не объявлены ключ дедупликации и поиск отправки по нему; поэтому пакет консервативно не обещает эти возможности. Ссылки читались как документация, не как запросы к Bot API.
