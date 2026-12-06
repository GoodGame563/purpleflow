# ACCEPT-06 — объединённый кандидат SOURCE R2

07.12.2026. Проверенный продуктовый снимок — `7e2c969`, база R1 — `ba43c6d`. Сверху сохранены GUI-фикс `86451f9`, описание отдельного QA-стенда `4fb0e9e` и только private-дельта `0af6515`, перенесённая как `7e2c969`. Родитель Native WRITE-ref и прочий стек 09 не переносились. Текущая работа ограничена 09/06/11/17; этап 15 отложен указанием владельца.

## История и перенос

[SOURCE R1](D:/codex-evidence/accept06-combined-source-ba43c6d/source-review.md) завершился REQUEST_CHANGES с шестью замечаниями. Его SHA256 — `b023c4df18c3ed1d1bde6d20ddb3350286646512f07d0a3a9a54b6eb9365a714`. Отчёт, все три исходных скрипта и три отрицательных лога побайтно сохранены в `D:/codex-evidence/accept06-sol-cycle2/source-r1-originals`. Для R2 в копиях изменён только абсолютный префикс импортов проверяемой копии. [Происхождение и хеши](D:/codex-evidence/accept06-sol-cycle2/source-controls-provenance.json); тестовые тела и assertions не менялись.

Три конфликта контекста при переносе согласованы с автором 05. В фасаде оставлены прежние импорты с единственным добавлением `AdapterServiceError`. В ledger добавлен только новый тест метаданных и `randomUUID`; в service — только два новых R2-теста и точная однострочная функция `jobCall`, нужная им из более новой базы. Native WRITE-ref-тесты и job resolver из контекста не переносились. Старые тесты и новые assertions сохранены. [Точные хеши вставленных тестовых тел](D:/codex-evidence/accept06-sol-cycle2/r2-context-resolution.json).

## Результат по замечаниям

| R1 | Поведение R2 | Проверка |
| --- | --- | --- |
| 1 | При исчерпанном status-бюджете recover проверяет локальную актуальность доступа без секрета и нового внешнего вызова. Отзыв даёт unknown/STATUS_ACCESS с прежними счётчиками; здоровый pending сохраняется. Обычные повторные попытки сохранили прежний порядок reserve-before-resolve. | Исходный reviewer-контроль и новый service-тест healthy/revoked/unsupported. |
| 2 | Поздний EXIT не стирает исторический LOCAL_STOP_UNVERIFIED. | Исходный reviewer-контроль: unknown, один execute, прежний код остановки. |
| 3 | Свежий валидный ответ unknown заменяет устаревший STATUS_ACCESS на OUTCOME_UNKNOWN. | Исходный reviewer-контроль с восстановлением доступа. |
| 4 | Dispatching предлагает ожидание ответа и существующую кнопку обновления истории. Сверка активного execute не разрешалась. | Исходный reviewer-контроль и новый renderer-тест; [узкий GUI-фикс](accept06-r2-ui-guidance.md). |
| 5 | Нестроковые ID/диагностика в сохранённой записи не пересекают публичную границу; журнал отвергает повреждённые метаданные. | Исходный reviewer-контроль и новый ledger-тест. |
| 6 | Owner Stop проверяет показанный seq в фасаде и повторно при мутации сервиса; устаревшее или конкурентное решение не отменяет работу второй раз. Внутренний stop-by-key сохранён. | Исходный reviewer-контроль фасада и новый service-тест stale/concurrent/internal. |

Это результаты локальных проверок автора объединения, а не новый независимый SOURCE PASS.

## Проверки объединённого снимка

Node `22.23.5`, прежний квалифицированный кэш зависимостей на D:, TEMP/TMP `D:/CodexTemp`.

| Команда и рабочий каталог | Результат | Лог |
| --- | --- | --- |
| Из `core`: `node --import tsx --test src/adapter-recovery.test.ts src/adapter-stage-recovery.test.ts src/adapter-service.test.ts src/adapter-ledger.test.ts src/adapter-crash.test.ts` | 40/40 PASS | [combined-core-r2.log](D:/codex-evidence/accept06-sol-cycle2/combined-core-r2.log) |
| Из `app`: `tsx --tsconfig tsconfig.web.json --test` для сохранённых `source-r1-retargeted/states.mts`, `view.mts`, `seq.mts` | 6/6 PASS | [original-reviewer-probes-r2.log](D:/codex-evidence/accept06-sol-cycle2/original-reviewer-probes-r2.log) |
| Из `app`: `tsx --tsconfig tsconfig.web.json --test src/renderer/src/screens/harness/OperationRecovery.test.ts src/renderer/src/screens/harness/program-adapter-diagnostics.test.ts` | 9/9 PASS | [combined-renderer-r2.log](D:/codex-evidence/accept06-sol-cycle2/combined-renderer-r2.log) |
| Core production/test и app web/test TypeScript | exit 0 | `core-types-r2.log`, `core-test-types-r2.log`, `app-web-types-r2.log`, `app-test-types-r2.log` в том же каталоге |
| ESLint изменённых TypeScript/TSX, Prettier, diff-check | exit 0 | `lint-r2.log`, `format-r2.log`, `whitespace-r2.log` в том же каталоге |

**40 + 6 + 9 = 55 адресных проверок, без FAIL/SKIP.** 54/54 автора private-патча на его другой базе сохранены как отдельная история: [green.log](D:/codex-evidence/accept06-broker-r2/green.log), SHA256 `e8f5c85dca95d5dc18cbd9d794312c5fa510bf15186b41f30f43bc9eee9eda3e` сверён. Эти результаты не подменяют проверки фактической более ранней базы 06. [Отчёт автора и исправленная промежуточная регрессия](accept06-private-recovery-r2.md).

Прежние frozen-контроли `0724a13`, контроль сохранения unknown в Harness `d288e3a` и принятые свидетельства .01/.03–.06 сохранены. Публичные events остаются наблюдениями адаптера, а не issued/execute-квитанцией, полномочием или native receipt. Полный stock check/build заново не запускался. Сеть, реальные аккаунты и модели не использовались; фактическая стоимость не измерялась.

Следующий gate — одно независимое SOURCE R2 целого кандидата. [Отдельный GUI-стенд](accept06-gui-fixture-preparation.md) подготовлен, но native admission и GUI не запускались. Terra и свежий отдельный итоговый аудит впереди. Приёмочный реестр и исходные отрицательные результаты не изменены.
