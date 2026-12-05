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
