# ACCEPT-02 Graph: исправления source-ревью

05.12.2026. Исполнитель Sol 6.1, исходная ревизия ревью `b1fa073`. Вердикт Astra REQUEST_CHANGES сохранён: [первые два counterexample](D:/codex-evidence/accept02-graph-review-b1fa073/counterexamples.log), [расхождение SQL-квитанции](D:/codex-evidence/accept02-graph-review-b1fa073/sql-conflict.log). Это исправления source-ревью, не финальный аудит ACCEPT-02.

## P1/P2: терминальный исход и известный fail после proof flush

`backgroundOutcomeFault` сверяет passed/failed/finished, exitCode и настоящий сохранённый outcome, включая stop/error flags. Несогласованный терминальный снимок возвращается в публичном чтении как карантин, inspectClaim не разрешает finish, recover не передаёт claim и не меняет JSON. Проверка также стоит перед begin/advance, чтобы противоречивый старый этап не разрешил новую выдачу.

Известный ненулевой exit с verified stop классифицируется общей проверкой failedOwnedOutcome в живом и восстановленном переходе. После точного proved boundary восстановление использует существующий fail/ограниченный возврат, сохраняя исходный executionId и не повторяя завершённую команду. Иные причины блокировки (drift, storage, stop, invalid page) фиксируют run.stop до proof flush; последующий restart не может превратить их в обычный retryable exit.

Два исходных теста ревью перенесены без изменения условий/ожиданий (только форматирование) и прошли. Дополнительно проверены неправильный row exitCode, timeout flag и противоречивый run.stop: карантин, прежний claim и байты JSON сохраняются. Полная проверка восстановленного code 7 завершает один ещё не использованный возврат и проходит; повторное recovery не добавляет команды и не расходует возврат второй раз.

Проверки этого коммита: Core/test TypeScript exit 0, scoped ESLint exit 0, полный синтетический Graph-файл **16 pass, 0 fail, 0 skip**, exit 0; Prettier/diff-check. Raw результаты: `D:/codex-evidence/accept02-graph-sol/review-p1p2-{fixed,types,lint,all}.stdout/.stderr`, отдельный сильный no-replay контроль — `review-fail-no-replay.stdout/.stderr`. SQLite/Git настоящие, command outcomes/owned-stop receipts в этих проверках явно синтетические.

## Оставшееся замечание P3

JSON уже committed/finished должен сравниваться с точной существующей SQLite-квитанцией, включая insertedCount. Это отдельное исправление: Root разрешил previousCursor, сохранённый до READY, а Core-исполнитель расширяет существующее read-only чтение квитанции для точного активного старого/текущего claim. SQL не изменяется для доказательства правдивости JSON; unknown legacy cursor не угадывается. До соответствующего коммита P3 остаётся открытым, весь Graph-кандидат ещё не принимается.

Реальное owned Python-свидетельство на точном `28dd0b9` сохранено без переименования в новый native-прогон. Новых native/model/GUI запусков и полного stock check здесь не было; повторное независимое Graph-ревью и финальные gates целого ACCEPT-02 сохраняются.

## Последующее исправление SQL-квитанций и passed aggregate

Root разрешил единственное новое поле приватного command DTO: previousCursor. Оно сохраняется в reserved-команде до READY; проверяются наличие, тип, UTF-8 граница 16 KiB, непрерывность с предыдущей страницей и совпадение с фактическим входным cursor перед START. Старые partial records без точного входного cursor получают карантин; неизвестная позиция не выводится из последующего cursor.

Каждая committed JSON-квитанция (включая незавершающий prefix и исторический abandoned pass) теперь сверяется с полной реальной SQLite-квитанцией до finish/adoption. Сравнение включает все поля receipt, counts и digest. Противоречие, отсутствие или ошибка чтения дают карантин без изменения JSON и поколения claim. Отдельная принятая зависимость 0b5d4b9 + ca7115d1 предоставляет только read-only чтение exact active old/current claim; writer commitPage не изменялся этой Graph-правкой.

Для proved результата без SQL сохранён иной согласованный путь: проверить принадлежащий этой команде outcome/StopRef/wire, выполнить допустимый adoption, затем прочитать exact current-generation receipt. Только достоверный null допускает commitPage, без повторного процесса. Это чтение применяется и к незавершающим страницам. Отдельный отрицательный контроль обнаружил старый bypass чтения nonfinal proof: unknown SQL дал running; после правки он даёт quarantined, cursor/JSON не продвинуты и новая команда не создана. Положительный контроль genuine null завершает 3+2 с двумя исходными процессами вместо повторного исполнения первой команды. Он отделён от прежнего SQL-final→GraphJSON сценария.

Дополнительный P1 ревью — настоящий failed этап без fail-выхода, замаскированный только заголовком passed — также отклоняется. Положительный aggregate сверяется с существующим compileGraph/order и видимыми исходами выбранного маршрута. Законный обработанный fail и история уже использованного ограниченного возврата остаются допустимыми; неподхваченный fail или исчерпанный возврат не становятся успехом от смены заголовка.

Финальные синтетические проверки на принятых readonly-зависимостях: **26 pass, 0 fail, 0 skip**, exit 0 (`review-final-graph.stdout/.stderr`); Core/test TypeScript и scoped ESLint — exit 0 (`review-final-types`, `review-final-lint`). Включены все четыре неизменённых counterexample ожидания ревью, prefix/final SQL-count tamper, nonzero one-page final, abandoned prefix после возврата/adoption, legacy/wrong/oversized cursor, известный proof-before-SQL и unknown-read refusal.

Первый подготовительный pre-SQL тест ошибочно ждал обычный terminal status после намеренного storage отказа и завершился `Synthetic graph did not settle`; этот лог сохранён как ошибка fixture (`proved-unknown-red.stdout`). Fixture затем ждёт завершения собственных task promises и восстанавливает реально записанный pre-SQL образ. Различающий корректный RED — `proved-unknown-red-corrected.stdout`; его последующий GREEN и genuine-null control — `proved-before-sql-fixed.stdout`. Эти проверки используют настоящую SQLite и синтетические command/stop proofs, без native/Python.

Финальный Graph stdout SHA256: `8A96C9D0FDF6356BC0FD34CE4CA72C058108FBC6710A9A358AEABA594321D2DE`; отдельный pre-SQL GREEN SHA256: `D78FA9214BC34579F587C6C723AC3D708FB3FDF743B0D6C2E11EDCF9B2B4209E`. Существующий модульный `harness.test.ts` дополнительно запущен после последней readonly-зависимости; его результат будет записан отдельно после завершения. Source-проверки не являются независимым PASS Graph или всего ACCEPT-02: повторное ревью остаётся открытым.
