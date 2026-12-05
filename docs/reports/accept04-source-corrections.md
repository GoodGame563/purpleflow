# ACCEPT-04: исправления независимого source review

06.12.2026. Исходный REQUEST_CHANGES: `D:/CodexTemp/accept04-astra-source-b347a63/core-review.md`, SHA256 `73258AF43FCCDC1E3F43CFDFE04CFB816CEE2462F019F7A6508A8FA3C969DA45`. Вердикт не переписан, требуется повторное независимое ревью.

## P1: старый Git-root и CLI

Owner get/save/start Harness теперь проверяет выбранный физический Git-корень и при отсутствии регистрации создаёт ему точную запись ProjectMembers без выдачи stage grants. У существующего участника проверяется его неизменная физическая идентичность. Пересекающиеся Git-корни и worktree другого зарегистрированного участника по-прежнему отвергает существующий ProjectMembersService. Preview/doc/history операции сами не придумывают ID и не читают чужие документы. Отсутствующий toolPaths в CLI settings корректно использует существующее обнаружение Git.

Именованные existing desktop/CLI program regressions: 2/2 PASS, реальные локальные Node-процессы без модели, `D:/CodexTemp/accept04-project-compat.log`. Desktop case проверяет Open Project без предварительной регистрации, точный physical root, пустые grants и равенство project ID приватного снимка. Owner API isolation/stale-digest regression: 1/1 PASS, `D:/CodexTemp/accept04-project-api-compat.log`. Core source/test TypeScript, scoped ESLint/Prettier, diff-check PASS. Таймер и GUI не запускались; полный check не повторялся.

## P2: неоднозначная цитата и совместимая проза

Новая запись отклоняет цитату, встречающуюся в исходном документе несколько раз: владелец должен выделить однозначный фрагмент. Проекция заменяет единственное вхождение; старые неоднозначные цитаты оставляют текст нетронутым вместо удаления чужой совместимой фразы. Исходные документы и цитаты сохраняются в истории.

`instructions.test.ts`: 14/14 PASS, `D:/CodexTemp/accept04-quote-correction.log`. Регрессия ровно по source repro: «Export TXT. Archive TXT unchanged.» с цитатой «TXT» отвергается без записи; с точной «Export TXT.» и этапным MD итог сохраняет «Archive TXT unchanged.» и выбранный MD. Scoped lint/format/diff-check PASS. Модель/GUI не запускались.

## P2: отдельные лимиты основной и дополнительной инструкции

Основная инструкция исполнителя и extra этапа представлены отдельными синтетическими документами с собственными лимитами 100 000. Общая проекция и snapshot используют одно и то же представление; объединённого скрытого лимита больше нет. Старые снимки со склеенным extra остаются читаемыми.

Сохранённый шаблон с base 60 000 и extra 50 000 прошёл preview и capture, оба полных текста есть в effectiveText; snapshot равен preview. `instructions.test.ts` + owner API: 15/15 PASS, `D:/CodexTemp/accept04-size-correction.log`. Scoped lint/format/diff-check PASS. Модель/GUI не запускались.

## P3: грамматика этапа в публичной записи документа

Harness owner API до записи проверяет stage ID своей грамматикой: 1–80 символов, буква/цифра в начале, затем буквы/цифры/underscore/hyphen. Непригодные «stage:name», 81-символьный ID и ведущий underscore отвергаются без изменения ревизии; допустимый «check» сохраняется. Внутренний контракт общего InstructionService для прежних потребителей не сужен.

Owner API regression: 1/1 PASS, `D:/CodexTemp/accept04-stageid-correction.log`. Core source/test TypeScript, scoped lint/format/diff-check PASS. Модель/GUI не запускались.

## P1: прямой подготовленный запуск и расписание

Production capture использует тот же узкий callback регистрации точного legacy physical root перед привязкой снимка. Он находится на общей границе HarnessService.prepare, которую также использует уже разрешённый beginClaim. Запросы preview/doc/history callback не вызывают. Существующий механизм claim/trust/access не заменён и никаких stage grants регистрация не выдаёт.

Owner API integration через прямой `core.harness.start` (тот же prepare без публичного start wrapper): 1/1 PASS, `D:/CodexTemp/accept04-prepared-project-compat.log`. Проверены новая точная ProjectMembers запись, пустые grants, совпадение ID снимка и отсутствие документа другого проекта. Native owner, таймер, GUI и модель не запускались: это source/prepare regression, а не новый живой timer witness. Core source/test TypeScript, scoped lint/format/diff-check PASS. Все четыре исходных Core finding исправлены в отдельных логических коммитах; итог ждёт независимой перепроверки.

## Дополнительная R2-перепроверка: пустой Git и версия расчёта

Независимый R2: `D:/CodexTemp/accept04-astra-fixes-77a5e02-e0503aa/core-r2.md`, SHA256 `20EB1E7BF79ACC92CE0E18364F410ADE7B350531E417621F2B01684B967339AB`. Четыре исходных finding проверены. Дополнительно найдено: get/save template в git init без HEAD перестали работать. Возвращены чтение и сохранение шаблона до первого коммита; start по-прежнему требует HEAD, trust и точную project binding. Регрессии empty-head + existing desktop + CLI: 3/3 PASS, `D:/CodexTemp/accept04-unborn-compat.log`, без модели.

Сбой пересчёта старой проекции относится только к непоставленному внутреннему артефакту b347; независимая проверка принятой базы 5fb показала сохранность всех байтов, успешные reopen и новый capture. Это не регресс доставленной базы. Чтобы замороженная история больше не зависела от неявной текущей версии расчёта, новая проекция явно обозначена v2; её производные поля проверяются тем же алгоритмом. Неверсионированный исторический текст сохраняется точно, документы/версии/цитаты по-прежнему валидируются. Нового хранилища или runtime нет.

Instructions + owner API: 16/16 PASS, `D:/CodexTemp/accept04-versioned-history.log`; regression подтверждает byte-exact чтение исторического снимка, отсутствие записи при reopen и новый versioned capture. Core source/test TypeScript, scoped lint/format/diff-check PASS. Native/GUI/модели не запускались.
