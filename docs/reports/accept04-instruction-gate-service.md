# ACCEPT-04: сервис вопросов, проверки и одноразового допуска

06.12.2026. Самостоятельная часть следующего пакета: только InstructionService и его точечные тесты, поверх проекции/версий `117f535` и квалифицированных GUI fixes. Harness issue boundary, checker через k.codex и GUI ответа пока не входят в этот freeze.

Существующий sync gate получил приватную долговечную receipt асинхронной проверки. Receipt привязана к точным snapshot/attempt/stage/action/scope/effect и их хешам; цитаты сверяются по ID/версии/хешу документа. Старая схема без массива receipts читается. Отсутствие semantic checker/receipt по-прежнему unavailable, не фиктивный checked[].

Переиспользованы pending/answer/guarded и consumed. Синхронная конечная проверка владельца вызывается до расходования допуска; отказ сохраняет запрет и не расширяет права. Другой effect не получает прежнюю receipt или ответ. Отдельный formal путь проверяет полноту owner-аннотированных правил над известными facts без вызова semantic checker. Неразмеченная проза/неизвестный key оставляют операцию unavailable. Совместимое правило другой области не блокирует независимую операцию.

Отдельный disclosure gate проверяет только явно размеченные условия передачи по фактам операции. Его вопрос и разовый ответ относятся к отдельному action ID передачи; они не разрешают саму операцию. Неизвестный факт передачи требует ответа до раскрытия. Это не универсальная проверка свободного текста и не DLP. Фактическое применение перед k.codex — следующая интеграционная часть.

Проверки: `instructions.test.ts` (19) + `memorySession.test.ts` (12) = 31/31 PASS, `D:/CodexTemp/accept04-gate-service-memory.log`. Проверены hash/effect binding, сохранение вопросов/receipt после reopen, no replay после расходования, запрет конечного guard после owner allow, formal/no-doc путь с нулём analyzer calls, неизвестный key и независимая область, отдельный transmission answer. Старые тесты недоступного checker, неверных цитат и гонок состояния сохранены. Core test TypeScript, scoped ESLint/Prettier, diff-check PASS. Модели/native/GUI, baseline/full build не запускались.

Это не закрытие ACCEPT-04.04–.07 или целого этапа: реальный локальный marker и штатная связка runner/GUI ещё потребуют интеграционной проверки и независимых gates.

## Исправления source R1

REQUEST_CHANGES сохранён: `D:/CodexTemp/accept04-astra-gate-c0921d1/source-review.md`, SHA256 `C86502FCD8C7E6503EA95B68B3F9A913B34EFF1DEF8E0671548D6459502B14CD`.

P1 исправлен: новые formal/disclosure вопросы имеют разные ключи решения и сохранённый mode; прежний semantic key исторических вопросов не менялся. Расходование эффекта остаётся общим для всех modes. Регрессия при идентичном action descriptor подтверждает: formal allow не заменяет semantic receipt, disclosure получает отдельный pending, а после одного guarded consume все три режима отказывают, включая после reopen.

P2 исправлен: формальные значения поддерживают только string/finite number/boolean. Array/object/null дают unavailable, без String(value) для составного факта. Два разных массива, ранее совпадавших как «a,b,c», и object/null проверены в formal и disclosure; явный строковый факт поддерживается. Runtime использует явный JSON-текст аргументов, не неявное flatten.

`instructions.test.ts` (21) + `memorySession.test.ts` (12): 33/33 PASS, `D:/CodexTemp/accept04-gate-service-r2.log`. Core test TypeScript, scoped lint/format/diff-check PASS. Строгий semantic consumer не получает разрешение от другого вида проверки. Whole private analysisInput остаётся внутренним; фактический сетевой DTO следующего пакета фильтруется отдельно и ещё не квалифицирован.
