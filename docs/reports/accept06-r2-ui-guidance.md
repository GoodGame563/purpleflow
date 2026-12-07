# ACCEPT-06 R2 — подсказка во время отправки

SOURCE R1 для `ba43c6d` завершился REQUEST_CHANGES. [Исходное заключение](D:/codex-evidence/accept06-combined-source-ba43c6d/source-review.md), SHA256 `b023c4df18c3ed1d1bde6d20ddb3350286646512f07d0a3a9a54b6eb9365a714`, и все его проверки сохранены без исправления истории. Этот узкий фикс относится только к замечанию 4; пять private/broker-замечаний остаются у автора 05.

Для owner-операции в `dispatching` подсказка теперь предлагает дождаться ответа и нажать существующую кнопку «Обновить подключения и историю». Возможность сверки активного execute не добавлялась; кнопки, API, политика и путь stage-операции не менялись.

- Новый регрессионный контроль сначала воспроизвёл прежнюю недоступную подсказку: [RED](D:/codex-evidence/accept06-sol-cycle2/dispatching-guidance-red.log).
- Проверки renderer и диагностики после исправления: [9/9 PASS](D:/codex-evidence/accept06-sol-cycle2/renderer-r2.log).
- Независимый исходный тест Astra на это замечание: [1/1 PASS](D:/codex-evidence/accept06-sol-cycle2/independent-dispatching-control.log). В копии заменён только абсолютный префикс импортируемой рабочей копии; тела тестов и assertions не менялись. [Хеши и проверка обратной замены](D:/codex-evidence/accept06-sol-cycle2/source-controls-provenance.json).
- App web/test TypeScript, ESLint, Prettier и diff-check — PASS. Ядро этим исправлением не изменялось, повторный полный core suite не требовался.

Исходные `states.mts`, `view.mts`, `seq.mts` вместе с R1-отчётом и логами побайтно сохранены в `D:/codex-evidence/accept06-sol-cycle2/source-r1-originals`. Их версии только с перенаправленными импортами подготовлены для полного объединённого R2 в соседнем `source-r1-retargeted`. Остальные негативные тесты на этом промежуточном UI-фиксе не объявлены пройденными. Whole-stage SOURCE, GUI и отдельный итоговый аудит впереди; приёмочный реестр не изменён.
