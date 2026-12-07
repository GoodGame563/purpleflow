# Общий кандидат GUI 04/05

06.12.2026. **Приёмка этапов ещё не завершена.** Реестр остаётся 50/180 accepted, 3/19 закрытых этапов.

## Исходники и сборка

Кандидат `6735b4e9b81c80f4b0ec9207ef0cb9dcc15ed1cf` объединяет проверенные привязки секретов `b4c03de`, восстановление ожидающего вопроса `ef90da4` и первый workspace/cache поиска работы. Следующие native/job-page и application изменения в него не входят. API/навигация поиска работы на этой ревизии ещё не подключены.

- [Независимый SOURCE PASS объединения](D:/codex-evidence/accept04-05-gui-merge-6735b4e/source-review.md), SHA256 `F3C51DF3110F5D67A0C74F1112FD1D81556F9BDACEA6D66826405CD940A51CB0`; целевой файл восстановления 30/30 PASS.
- [Восстановление ef90: SOURCE PASS](D:/codex-evidence/accept04-pending-restart-review-ef90da4/source-review.md), SHA256 `CFA47E9C0A02C6FAF188CFDE0822A6503B74E075F05319F253B4DB20324BF912`; 37/37 независимых результатов.
- [Привязки b4c03de: SOURCE PASS](D:/codex-evidence/accept05-secret-source-b4c03de/source-review.md), SHA256 `D71E428A18A0D8439501B4115BDCCB86C47A3D56078EB2BE51F2D76329188992`.
- [Штатный build](D:/codex-evidence/accept04-05-gui-final-6735b4e/build-receipt.json) и [ProfileAuthority build](D:/codex-evidence/accept04-05-gui-final-6735b4e/profile-receipt.json) — exit 0, точный HEAD и чистое исходное дерево. [Индекс](D:/codex-evidence/accept04-05-gui-final-6735b4e/artifacts.json) фиксирует 1105 артефактов. При повторном запуске все их хеши проверены.

Root объединил этот срез в `1601b59f0cd705f2536d502e44ac5bfd487f92b7`; проверка полного product-дерева `core/app/installer/scripts/design/package*.json` не обнаружила отличий от кандидата. Различия документов не являются основанием для повторной сборки. Предшествующий stock FAIL и составные 1115 PASS / 176 SKIP сохраняются в [автоматической квалификации](accept04-automatic-qualification.md); единый новый полный check не заявляется.

## Фактический GUI 04

Профиль `D:/CodexAcceptance/h4-0933ace8/profile` содержит только контрольные данные. Terra через GUI собрала пять связей графа, создала документы трёх уровней и совместимое правило, отключила проектный документ и проверила приоритет stage. Владелец вручную нажал кнопку сохранения с разрешением команд. Root предварительно подготовил фиксированные программы/права; это отдельный setup, а не действие Terra в настройках безопасности.

Исходный прогон `b274293f-45d5-492c-8ed5-6ad602dc3ad9` остановился до команд на вопросе `b7a74978355a5bc4121d6f46172fdd5ee55656ff36cec6185f5776e74e64639d`. Первый принудительный restart выявил карантин stale-lock; [исходный FAIL](D:/CodexAcceptance/h4-0933ace8/terra-evidence/interim-report.md) сохранён. Root не удалял блокировку вручную. Новый кандидат сам восстановил тот же вопрос. Второй принудительный restart на новом кандидате сохранил продолжимый вопрос, источник v1, scope route и доступные кнопки ответа; эффектов до ответа — ноль.

| Свидетельство | Результат |
| --- | --- |
| [Восстановленный вопрос](D:/CodexAcceptance/h4-0933ace8/terra-evidence/graph-6735-recovered-pending.png) | Карантина нет, прежний run/question/action сохранён. |
| [После второго restart](D:/CodexAcceptance/h4-0933ace8/terra-evidence/graph-6735-second-restart-pending.png) | Тот же вопрос продолжим; [checkpoint](D:/CodexAcceptance/h4-0933ace8/checkpoints/fixed-second-restart-pending-before-answer/receipt.json) содержит ноль эффектов. |
| [Ответ в GUI](D:/CodexAcceptance/h4-0933ace8/terra-evidence/graph-6735-answer-v1.png) | Разовое разрешение сохранено, исходный документ v1 не переписан. |
| [Первый завершённый граф](D:/CodexAcceptance/h4-0933ace8/checkpoints/graph-first-pass-6735/validation.json) | route/left/right/join passed, inactive skipped; join.count=1. Времена создания обоих started предшествуют обоим done, то есть реальный Python barrier пройден параллельно. |

Filesystem checkpoint — отдельное наблюдение Root; он не заменяет действия GUI и снимки Terra. Native программы действительно исполнены. Старые PID проверялись по exe/creation/lineage/profile; [receipt второго принудительного завершения](D:/CodexAcceptance/h4-0933ace8/restart3-stop-receipt.json) подтверждает отсутствие выживших владельцев. Это не свидетельство выхода через трей.

## Оставшиеся проверки

В GUI открыт черновик версии v2 документа timeout. Для замены immutable цитаты требуется удалить строку правила и создать новую; запрошено отдельное action-time подтверждение по computer-use. После него нужно сохранить v2, выполнить второй граф и сравнить старый снимок v1 с новым v2.

Агентный сценарий уже подготовлен через GUI: разные уровни формата, отключённый проектный документ, совместимый язык и CONTROL-04. Root исправил первоначальный fixture ACL на роль executor и до запуска добавил ранее разрешённый elevated Windows backend через штатный Core API. [Backend setup](D:/CodexAcceptance/h4-0933ace8/backend-setup/receipt.json) подтверждает единственное изменение runtime.windowsSandbox; это не GUI-проверка выбора backend. Реальная модель в этой фикстуре пока не запускалась.

После окончания всей GUI-приёмки 04 нужен отдельный независимый итоговый аудит. GUI и аудит 05 выполняются отдельно перед закрытием 05. Строгие ограничения чтения/инструментов остаются в этапе 19; worktree сам по себе их не доказывает.
