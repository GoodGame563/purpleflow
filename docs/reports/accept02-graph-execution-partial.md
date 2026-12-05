# ACCEPT-02 GraphPort: первый source-кандидат

05.12.2026, Sol 6.1. Область: HarnessService, приватная проверка/публичное представление его метаданных, model/harness и фокусные тесты. Это частичный кандидат для независимого ревью и подготовки первого ограниченного положительного Python-прогона, не закрытие ACCEPT-02.

Зависимости перенесены отдельно: aa1195e, 8d86d40, 0d34ca77; журнал b2c037d + c5d80d2 и claim caps b79573e использованы как явно предварительные зависимости. Их перенос в этой worktree не является независимой приёмкой. Root интегрирует собственные Graph-коммиты после ревью и принятия зависимостей.

## Что изменено

Привилегированные beginClaim/inspectClaim/stopClaim/recoverClaim используют существующую очередь и блокировку графа. Сохраняются точные claim/snapshot, executionId, страница и StopRef. Блокировка удерживается до READY и синхронного assertClaim → journal issue marker → flush графа → START. Остановка немедленно закрывает следующую выдачу. Повторный beginClaim возвращает тот же прогон без второго advance.

PageImport сохраняет ограниченный исходный результат и proof до commitPage, затем квитанцию и границу между страницами; executionId/pass/cycle сохраняются. Обычная известная ошибка программы продолжает штатный fail/ограниченный возврат графа. Публичная история удаляет raw outcome, WirePage, ref, cursor и JSON stdout страниц из копии; приватный JSON сохраняет доказательства. Обычные begin/start pageImport по-прежнему отказывают OWNER_UNAVAILABLE, прямые retry/evidence связанного прогона запрещены.

## Фактические проверки

- TypeScript Core и тестов: exit 0 (`types-partial.stdout/.stderr`).
- ESLint затронутых четырёх TypeScript-файлов: exit 0 (`lint-partial.stdout/.stderr`).
- Полный фокусный синтетический файл: **9 pass, 1 fail, 0 skip**, exit 1 (`synthetic-partial.stdout/.stderr`). Native/Python не запускались: результаты команд и stop receipts в этих тестах явно синтетические.
- Ранее исходные восемь проверок: 8/8; добавленная проверка известного fail/возврата: 1/1.

Артефакты: `D:/codex-evidence/accept02-graph-sol`. TEMP/TMP и SQLite fixtures находятся на D:. Зависимости подключены junction из квалифицированного кэша D, установки или записи в dependency files не было.

## Сохранённый отрицательный результат и ограничения

FAIL `synthetic final SQL commit before graph receipt save recovers its exact prior proof` — различающий сценарий: final commitPage уже завершил SQL-pass, граф ещё содержит реально записанную раннюю proved/wire-копию. После reopen/adopt завершённый pass намеренно сохраняет старое поколение, а текущий commitPage отказывает до проверки точного replay. Фактически recover возвращает quarantined вместо ожидаемого passed. [Первый RED](D:/codex-evidence/accept02-graph-sol/final-commit-gap.stdout) и [общий результат](D:/codex-evidence/accept02-graph-sol/synthetic-partial.stdout) сохранены. Root согласовал Primary узкий read-only readPageReceipt; его изменения в эту ревизию ещё не входят. Generation-проверка commitPage не ослаблялась, фиктивный успех не записывался.

При отказе до START открытый pass без точной реальной квитанции остаётся quarantined/safeToFinish=false. Abandonment по выдуманному boolean/чужой квитанции запрещён. Это согласованный fail-closed предел текущего порта.

Первый положительный actual-owned Python probe готовится отдельно: точная ревизия, неизменный A87 helper, manifest входных SHA и собственный fixture на D подлежат полному чтению и GO Root до запуска. GUI, отдельный аудит, сборки и full stock check здесь не выполнялись. Итоговый этап потребует actual manual/timer Python, восстановления и всех финальных gates по плану ACCEPT-02.

## Последующая узкая правка восстановления

Отдельно перенесена предварительная зависимость 2deead62: read-only `pages.readPageReceipt` проверяет уже записанную финальную квитанцию после adoption, сохраняя запрет старого поколения на запись. В Graph recover сначала читает точную существующую финальную квитанцию; commitPage вызывается только при её отсутствии. Тот же различающий RED прошёл: `final-commit-fixed.stdout`, 1 pass, 0 fail, exit 0. TypeScript Core/test и ESLint повторно прошли (`types-fixed`, `lint-fixed`). Прежний отрицательный результат и исходный частичный коммит не переписывались. Независимую приёмку зависимости и Graph-кода выполняет Root отдельно.

Публичное чтение также возвращает карантин неоднозначного/потерянного lock без изменения proof или удаления lock. После этой правки TypeScript Core/test и ESLint прошли, полный фокусный синтетический файл дал **11 pass, 0 fail, 0 skip**, exit 0 (`synthetic-freeze.stdout/.stderr`). Включён независимый контроль публичного карантина без записи. Этот результат относится к синтетическому Graph-учёту; actual-owned probe всё ещё не выполнялся.

Последующее actual-свидетельство на точном чистом `28dd0b9` сохранено в [отдельном отчёте](accept02-graph-owned-proof.md): один согласованный invocation, три реальных Python/owner-команды, пять записей и сохранённый cursor 5, exit 0. Прежние состояния и ограничения выше описывают source-freeze до этого прогона и не переписываются.
