# ACCEPT-09: освобождение текущей страницы job-прохода

Область — существующие 02 graph owner, 05 AdapterService/native invocation и 09 collector поверх `1feb9ec`. Это исходники для независимого SOURCE review, не GUI-приёмка и не завершение ACCEPT-09. Frozen GUI 6735 и профили H4/H5 не менялись.

Освобождение хранится в прежней `graph_pass_abandonments`, без таблиц, второго журнала или runtime. `jobPage` stamp связывает номер текущей страницы, предыдущий курсор, hash всего подтверждённого парного префикса, точный существующий operation key и Native ref. `unissued` относится только к этой странице; подтверждённый префикс никогда не переименовывается в невыданный проход. Старый generic `unissued:true` по-прежнему запрещает префикс и job-pass.

Приватный broker сверяет неизменённый graph/claim/row и существующий журнал 05: нет активного preflight/execute, каждый начатый attempt завершён, localStop не unverified; для unissued нет execute attempt вообще. Уже issued текущая команда требует собственного сохранённого Native stop proof. Сверка повторяется внутри прежней SQLite transaction перед освобождением текущего head. Обе квитанции каждой предыдущей страницы проверяются по исходному batch. Очередь, записи, cursor и история не откатываются; незавершённый проход не становится complete.

`readJobPassRelease` только подтверждает точный исторический stamp и обе квитанции префикса, без claim/adoption/release и без зависимости от нового head. Recovery может подтвердить окно «SQL release уже сохранён, graph reservation ещё нет» до обычной проверки потерянного owner. Отсутствие такого stamp не даёт нового разрешения из recovery. Внутренние режимы historical replay остаются closure-параметрами, а не дополнительными аргументами публичного generic port.

Локальные проверки:

- 8/8 SQLite/restart/receipt regression: сохранённый префикс и queue; новый pass от checkpoint; пустой page-1 release без complete; wrong/missing prefix, ложная quiescence, изменение cursor внутри callback, stale generation и generic job bypass отклоняются. `D:/CodexTemp/accept09-job-release-r4.log`, SHA256 `169BF0E830CC17AE0E36F29D27CF38B6ECA887C89E0EE178A545937DCBF8FDDF`.
- Реальная Windows Native проба: page1 committed → page2 slow preflight → Stop; page2 execute не вызывается, позднего preflight результата нет, page1 и vacancy сохранены. Затем синтетическое crash-window восстанавливает только последний graph reservation и ещё активный claim поверх реального SQL release; reopen подтверждает release без повторного чтения. Следующий настоящий pass заканчивается с previous `watermark-1`; модель не вызывается. 1/1 PASS, 43.5 s, `D:/CodexTemp/accept09-job-release-native-r5.log`, SHA256 `10C3205EFF0EAD3C9A025449ACF7FD83A292316D8C731CAFD8597F7F9578AF57`.
- Core test TypeScript, scoped ESLint/Prettier, diff-check — PASS. Полная сборка не повторялась.

История отрицательных проб сохранена. Native r1 завершился ошибкой тестовой проверки private backgroundProgram через публичный DTO; r2 после исправления проверки прошёл. Усиленные r3/r4 корректно отказали при новом profileId на каждый fixture reopen (чужой Native proof); fixture теперь сохраняет один profileId на профиль, а production lookup не ослаблен. R5 включает crash-window проверку. SQLite r1/r2 сохраняют ошибки setup (queue.cards, foreign-key corruption fixture, explicit adoption/resume), исправленные до r4.

Не заявлены отдельная GUI-приёмка job-пути, реальный HH/почтовый доступ, агентный CLI/MCP вызов, model port, qualification новых площадок или отправка. Native Stop уже issued job execute и все отдельные unavailable ветки ещё не получили самостоятельную сквозную квалификацию этим отчётом. Никаких внешних запросов этот пакет не выполнял.
