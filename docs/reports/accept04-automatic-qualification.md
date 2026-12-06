# ACCEPT-04 — сводка квалификации для ревью

Дата: 2026-12-06. Статус критерия: **не accepted**. Это сводка уже имеющихся результатов; новые тесты не запускались.

## Краткий вывод

- Продуктовый кандидат: `bd3a9ceb729bd30b46e230c3ec9f3424f2c4b68a`. Код получил независимый **SOURCE PASS** в указанном объёме. `npm run build` и сборка профиля завершились с кодом 0, дерево не изменилось (`changedArtifacts: []`).
- Stock-команда `npm run check` на кандидате **FAILED**: Core — 840 passed, 7 failed, 176 skipped (1023 результата). Этот результат сохраняется; его нельзя называть PASS.
- Последующий тестовый коммит `1032e8f3a21a57f87dd7178cdb209cd76405713e` меняет только три тестовых файла и два отчёта относительно продукта. Независимые целевые пробы и остальные scoped-наборы дают составной результат Core 847 passed / 176 skipped, app 219, installer 17, design 30, personal-boundary 2: всего 1115 passed / 176 skipped в составном учёте. Это **не** единый успешный `npm run check`.
- GUI-приёмка и отдельный финальный аудит ещё не завершены. Поэтому ACCEPT-04 пока не закрыт.

## Результаты и свидетельства

| Область | Ревизия/основание | Фактический результат | Receipt / SHA-256 |
|---|---|---|---|
| Product build | `bd3a9ceb729bd30b46e230c3ec9f3424f2c4b68a`; tree `5c9ec958aad50cb1241015ef4057197a13235e74` | `npm run build`, exit 0; `changedArtifacts: []` | [build-receipt.json](D:/codex-evidence/accept04-final-bd3a9ce/build-receipt.json) — `DF1F8516E6D28C4BB6ADF578D9364DFD3D1679575E3D52306FD209240F7D0297` |
| Profile authority | та же ревизия/tree | exit 0; профиль построен; `changedArtifacts: []` | [profile-receipt.json](D:/codex-evidence/accept04-final-bd3a9ce/profile-receipt.json) — `1DB32C2B1C7E2F8C3BAEF84792FED26CE6F7E730D72C3AFA0C781FEF4EC9C3FF` |
| Stock `npm run check` | та же ревизия/tree | **exit 1; Core 840 pass, 7 fail, 176 skip**. Провалены №136, 436, 439, 440, 468 и два связанных результата-подтеста в TAP-учёте. | [stock-receipt.json](D:/codex-evidence/accept04-final-bd3a9ce/stock-receipt.json) — `00FE0F7E0EA7E660D9B1080B21A4B11BCAE0B11F89A420A50C745CB3136C6BEA`; полный лог [stock.stdout](D:/codex-evidence/accept04-final-bd3a9ce/stock.stdout) |
| Product source review | `bd3a9ceb729bd30b46e230c3ec9f3424f2c4b68a`; проверен diff последнего исправления от `4bd47f7a828fc23a93d68362acb34ccbb9675a68` | Независимый **SOURCE PASS** для интеграции инструкций и целевых проб восстановления. Не покрывает полную автоматическую проверку, визуальный GUI и аудит всего ACCEPT-04. | [source-review.md](D:/CodexTemp/accept04-astra-import-r3/source-review.md) — `7C62CA1CE4E16C65D1176A1A7F653EA4E7965A969BAE723C875F9B947F799F3D` |
| Исправление regex теста | `596df2f8bfe63c225192ace7e17da92015e0a152` над продуктом | Независимый PASS; затронутый файл — 4/4 PASS. Закрывает исходный отказ №136. Это тестовая правка, не изменение продукта и не полный suite. | [source-review.md](D:/CodexTemp/accept04-astra-test596/source-review.md) — `C45B98CC2945158FB76F608BB3F73D9F2F6F74E17AC354C0C9E16DA12BE90234` |
| Scoped остаточные наборы | `1032e8f3a21a57f87dd7178cdb209cd76405713e`; product source остаётся `bd3a9ce…` | app 219/219, installer 17/17, design 30/30, personal 2/2; все exit 0. Продуктовые артефакты соответствуют сборке из `bd3a9ce…`; receipt фиксируют `builtSource` и тестовые `deltas`. | [app](D:/codex-evidence/accept04-remaining-1032e8f/app-receipt.json) `9108225953747C6EC45FEC6FE278F9B7991379FFC578EA785DC63BD0C5DF313A`; [installer](D:/codex-evidence/accept04-remaining-1032e8f/installer-receipt.json) `FC99221A5BF31453EAC4CB024533C246EE78A39B4D3DFE68EBBF63CFD203E2A9`; [design](D:/codex-evidence/accept04-remaining-1032e8f/design-receipt.json) `CDE6ECF9B7DF1D93E3D5C64728A0840E2CB1F7F173FB2BBFB11575556ED1E81B`; [personal](D:/codex-evidence/accept04-remaining-1032e8f/personal-receipt.json) `EC05446CDDEB6F7D4F9BF329CB3636138871502D38FD5890FDD39B102E08B31D` |
| Независимое ревью тестовых фикстур | `1032e8f3a21a57f87dd7178cdb209cd76405713e` над тестовой ревизией `c55799a` (дерево совпадает с `596df2f`) | Независимый PASS. Проверены только три тестовых файла и два отчёта: укорочен временный путь одной фикстуры; конкурирующие квитанции используют штатный JSON CLI для сохранения/запуска по тому же каталогу данных. Независимые пробы: агентские сценарии 5/5 с подтестами и межпроцессный CLI 1/1. | [source-review.md](D:/CodexTemp/accept04-astra-test1032/source-review.md) — `9AFA2DFE4EB584C18B9385788058646D0A1ABDE322AC8E3959C7FC16C2A4D532` |

## Почему составной Core не равен PASS stock-команды

Stock-запуск на продуктовой ревизии завершился с семью ошибками тестовой квалификации. Отдельный targeted rerun исправления `596df2f` подтвердил исправление regex для №136 (4/4 теста). В `1032e8f` устранены проблемы фикстур: длина временного пути Windows Git и реальная настройка CLI-снимка инструкций при межпроцессной пробе. Независимое ревью подтвердило сохранение проверок поведения и прав. Подсчёт 847 успешных Core-результатов объединяет stock-результаты неизменённых тестов с отдельными targeted reruns изменённых тестов и дедуплицирует заменённые результаты. Полный Core-suite единой командой на `1032e8f` не выполнялся. Поэтому корректная запись — **составное scoped-покрытие**, а не «check прошёл».

Независимые ревью-файлы сверены по фактическим именам перед цитированием:

- `D:\CodexTemp\accept04-astra-import-r3\source-review.md`
- `D:\CodexTemp\accept04-astra-test596\source-review.md`
- `D:\CodexTemp\accept04-astra-test1032\source-review.md`

## Границы и учёт

- Кодовая интеграция инструкций и сборка подтверждены, но GUI-сценарий и отдельный финальный аудит не приняты. ACCEPT-04 остаётся **не accepted**.
- Текущий реестр: **50/180 accepted, 3/19 закрытых этапов**; эта квалификация сама по себе счётчики не меняет.
- При подготовке этой сводки активный профиль `D:/CodexAcceptance/h4-0933ace8` не читался и не изменялся. GUI-проверка этого профиля ведётся отдельно.
- Ветка и checkout Root могут иметь дополнительные cherry-pick-коммиты поверх указанных кандидатов. Свидетельства относятся к конкретным source/build ревизиям в таблице; переносить PASS на иной объединённый HEAD без проверки идентичности product tree нельзя.

На ревизии Root `54276b628a5134cbbc6a1cdf53170a348f614ad6` проверен полный список отличий от `bd3a9ce`: только документы, AGENTS.md и три перечисленных тестовых файла. Продуктовый код, настройки сборки и зависимости совпадают. Это позволяет связать проверенную сборку с данным исходным состоянием; последующая интеграция 05/09 требует собственной проверки объединённого кандидата.
