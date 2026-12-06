# ACCEPT-09: существующий Codex runner для анализа

Область — узкий `JobModelPort` и его подключение к существующим двум owner JobSearchApi методам, после merge `aa60559`. Новый runner, supervisor, provider API и RPC не создавались. Операции приложения, источников, агентный CLI/MCP доступ и отправка остаются отдельными этапами.

Host повторно проецирует выбранный request через уже проверенный `projectJobAnalysis`: выбранный профиль, заметки только из этой проекции, выбранные документы/факты и конкретная версия вакансии. Дополнительные свойства не доходят до prompt/cache. Stable project и физические Git members проверяются при обращении и после завершения; финальный синхронный запуск `Kernel.codex` происходит внутри существующего project authority callback. Даже cache hit требует текущего доступа, но не нового CLI вызова или доступного CLI. Исторический результат не переписывает свои measurements.

Codex использует новый пустой scratch child, builtin read-only, ignored user config, ephemeral session, JSON output schema, без addDirs/MCP и с запрошенным пустым набором tools. Это настройки обычного PurpleFlow запуска по D-16/D-19, без обещания строгого запрета чтения других папок/инструментов. GUI reason прямо показывает это ограничение. Доступность CLI определяется существующим `hasTool`; логин и реальный модельный ответ этим не доказаны.

Успех требует успешных existing terminal/session/turn и bounded JSON ответа. Вывод/аргументы инструментов и произвольные runner extras не сохраняются как измерения. `modelCalls` неизвестен и равен null, `runnerCalls` считается отдельно существующим bridge. Нулевые default usage не выдаются за измеренные значения, стоимость без представимого отчёта остаётся null. Tool display text может содержать shell/path, поэтому instrumentation `tools` остаётся null. Сохраняются только ограниченные reported model/session/timestamps/usage; профиль и prompt не копируются в measurement.

Закрытие прекращает новые Job API admissions, останавливает отслеживаемые существующие process groups и дожидается запросов перед закрытием job SQLite. Scratch удаляется только как точный свежий non-link child проверенного каталога.

Scoped проверки 5/5 PASS: owner API → injected существующий Codex callback → сохранённый результат → cache без второго callback; physical Git replacement и отозванный project запрещают retrieval; отсутствующий terminal не принимается; пустые usage не становятся измеренным нулём; cache работает без доступного CLI; закрытие во время awaited runner запрещает результат. Все runners подменены, внешних модельных/сетевых вызовов 0. `D:/CodexTemp/accept09-codex-port-r5-final.log`, SHA256 `60EC14E138F8EE395A14597A359CC80DBD3FD7AE54DC91F1513B0C398CADC9FD`.

Core test TypeScript, scoped ESLint/Prettier, diff-check — PASS. Полная сборка не повторялась. Первый тестовый прогон имел EBUSY в cleanup hook: fixture удаляла SQLite до её закрытия; порядок cleanup исправлен. Отдельная временная TS ошибка теста касалась narrowing `JobCommandResult.ok`, production-код не менялся для её обхода.

Нужны независимое source review и дальнейшая общая GUI/аудит квалификация. Этот пакет не является live модельной приёмкой и не закрывает ACCEPT-09.
