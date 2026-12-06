# ACCEPT-06 — объединённый кандидат SOURCE R3

07.12.2026. Продуктовый снимок `bf26e7c652fa2d93109b789c0ad0e8b782fae32d`, база `ada914c48a2eb965c510df51fd62d733d9becd87`. SOURCE R2 завершился REQUEST_CHANGES с одним новым P1: после ожидания операции A восстановление могло сохранить старую копию B поверх уже подтверждённого Stop, откатив seq 2 к 1 и заменив его причину. [Исходное заключение](D:/codex-evidence/accept06-combined-source-ada914c/source-review.md), SHA256 `1159f86631a927104090962506b0950309162d7ddd81f8fe62a448657da9f2ff`.

## Узкая область исправления

По согласованной с автором 05 аренде изменены только `recover()` и `refreshStatusAvailability()` в `core/src/adapters/service.ts`. Native refs, job entry, остальные методы, общий API, journal, DTO и renderer не менялись.

В начале восстановления синхронно сохраняются key/seq/generation всех строк. Каждая строка затем обрабатывается под своим ключом: сервис перечитывает текущую запись и пропускает весь устаревший снимок при несовпадении версии или generation. Ветка без status сохраняет только эту актуальную запись, без промежуточного await. Проверка исчерпанного status выполняется под тем же ключом и сверяет актуальность после ожидания metadata; перед постановкой дальнейшей работы проверка повторяется. Stop по-прежнему может немедленно завершиться во время этого ожидания, а его точная причина и seq не заменяются кодом восстановления. Вложенная повторная сериализация единственного private helper устранена; иных вызывающих мест нет.

## Проверки и сохранённая история

Обе исходные пробы R2 вместе с отчётом и RED-логами побайтно сохранены в `D:/codex-evidence/accept06-sol-cycle3/source-r2-originals`. В рабочих копиях проб заменён только абсолютный префикс импортов, тела и assertions не менялись. [Хеши и проверка обратной замены](D:/codex-evidence/accept06-sol-cycle3/source-controls-provenance.json). Перед исправлением обе пробы повторно дали seq 2 → 1: [RED](D:/codex-evidence/accept06-sol-cycle3/original-probes-red.log).

Новый `adapter-concurrent-recovery.test.ts` использует настоящий журнал и естественный порядок `journal.list`, без подмены списка. Во время ожидания A выполняется Stop B; вся прочитанная durable-запись и публичная строка после recover сравниваются с результатом Stop. Отдельно проверен Stop самой ожидающей операции A. Оба интерливинга проверены с cancel acknowledgement и без него, с сохранением LOCAL_STOP_UNVERIFIED/OUTCOME_UNKNOWN и отсутствием новых execute/status/secret-вызовов. Это сравнение разобранных записей, не отдельное сравнение байтов JSON. До исправления первые два варианта воспроизвели потерю Stop: [регрессионный RED](D:/codex-evidence/accept06-sol-cycle3/regression-red.log). Транспорт внедрён тестом; OS admission этим не доказывается.

| Проверка | Результат | Свидетельство |
| --- | --- | --- |
| Из `core`: `node --import tsx --test src/adapter-concurrent-recovery.test.ts src/adapter-recovery.test.ts src/adapter-stage-recovery.test.ts src/adapter-service.test.ts src/adapter-ledger.test.ts src/adapter-crash.test.ts` | 44/44 PASS | [core-r3.log](D:/codex-evidence/accept06-sol-cycle3/core-r3.log) |
| Шесть точных исходных R1-проб и обе новые точные R2-пробы, только import retargeting | 8/8 PASS | [reviewer-probes-r3.log](D:/codex-evidence/accept06-sol-cycle3/reviewer-probes-r3.log) |
| Core production/test TypeScript | exit 0 | `core-types-r3.log`, `core-test-types-r3.log` в том же каталоге |
| Изменённые TS: ESLint, Prettier; diff-check | exit 0 | `lint-r3.log`, `format-r3.log`, `whitespace-r3.log` в том же каталоге |

Итого **52 выполненные адресные проверки без FAIL/SKIP**. Renderer 9/9 и app web/test TypeScript из [R2](accept06-combined-source-r2.md) переиспользуются: `git diff ada914c..bf26e7c -- app` пуст. Полный stock check/build и неизменённые GUI-проверки ради отчёта не повторялись. Node 22.23.5, квалифицированный кэш D:, TEMP/TMP `D:/CodexTemp`.

R1/R2 REQUEST_CHANGES и все прежние отрицательные результаты сохранены. Новые проверки не меняют принятые свидетельства .01/.03–.06 или приёмочный реестр. Независимое SOURCE R3 целого кандидата ещё требуется. Подготовленный H6-стенд не запускался через GUI; native admission, Terra и свежий отдельный итоговый аудит впереди. Модели, реальные подключения и внешние отправки не использовались.
