# ACCEPT-02: первый реальный owned Python через GraphPort

05.12.2026, Sol 6.1. Исследованная ревизия: `28dd0b9d9fe77928f2deeda557d967e9b701a879`, чистая `codex/accept02-graph-sol`. Один согласованный Root invocation завершился exit 0 за 9,374 секунды, `2026-12-05T12:38:22.286Z` — `12:38:31.660Z`. Повторных попыток не было.

## Что действительно выполнено

Использованы настоящий HarnessService, SQLite journal, BackgroundAuthority и LocalOwnerPort с неизменным существующим ProcessOwner A87. Настоящий закоммиченный локальный Python читает stdin cursor и возвращает WirePage; shell, fake owner и подставной результат команды в этом прогоне не использовались.

Первый явный ручной claim импортировал две страницы 3+2: ровно пять уникальных `(id, version)` — `0..4`, версия `1`, курсор `5`. Второй явный ручной claim выполнил одну команду от курсора `5` и вернул пустой финал без новых записей. Два разных runId, три фактических процесса Python, три helper, три data receipt; все команды имеют настоящий `localStop=verified`, code 0 и точный успешный `owner.lookup(ref)`. Один executionId и passId первого этапа сохранились между его двумя страницами. Публичные ответы не содержат private backgroundProgram, а приватные JSON и доказательства сохранены.

| Команда                    | Python PID | Parent/helper PID | Входной cursor | Записей/вставок | Точный attemptId                       |
| -------------------------- | ---------- | ----------------- | -------------- | --------------- | -------------------------------------- |
| Первый claim, страница 1   | 43612      | 42388             | null           | 3 / 3           | `e484fd91-83cc-4b54-b53a-13a4e2426c0b` |
| Первый claim, страница 2   | 41648      | 39484             | 3              | 2 / 2           | `77ede34d-2c1f-4173-9ea8-54099228dbc7` |
| Второй claim, пустой финал | 13780      | 26928             | 5              | 0 / 0           | `a331be20-3848-4177-9f0c-33b1f9cf8627` |

Первый runId: `d20842dc-99e4-446e-8b38-94a02bd7537e`, executionId `8d0632cd-aa7a-4b1d-b910-e287276a6aed`. Второй runId: `4159ff75-cff0-4202-bbd9-32741dcc1b2c`, executionId `a2482e7a-7ef6-4572-9a6b-11d6138eb828`. Общий приватный profileId fixture: `00b252c5-7a18-4cc2-87ac-23fac5ca7000`.

## Воспроизводимость и артефакты

До запуска Root полностью прочитал probe, Python fixture и manifest, физически пересверил все 20 входных SHA и выдал отдельный GO на один invocation. После запуска все 20 SHA пересверены повторно: совпали; исходная Git-копия оставалась чистой на той же ревизии. Shared helper не изменён и не пересобирался.

- [Manifest](D:/codex-evidence/accept02-graph-sol/positive-manifest.json), SHA256 `BA3133BE89EA577031B15789DFD42B00A96BBD95B0C799A99B56E56962CDFD30`.
- [Probe](D:/codex-evidence/accept02-graph-sol/positive-owned-probe.mjs), SHA256 `5007232820C1AFD8925450F224824C88FFCAD5477DE146D9F3062135B457B39C`; [Python](D:/codex-evidence/accept02-graph-sol/page-fixture.py), SHA256 `07BDE6C45606631C2B5E5293DF6000D224174C25CEFE0B67B29712AFCB3600CF`.
- [Полный результат](D:/codex-evidence/accept02-graph-sol/positive-result.json) и [stdout](D:/codex-evidence/accept02-graph-sol/positive.stdout.raw), одинаковый SHA256 `84BBAC83AE84287B76F18A7413157D6041D42CEE74B985243470B843452A0967`.
- [Индекс доказательств](D:/codex-evidence/accept02-graph-sol/positive-proof-index.json), SHA256 `8E871EBCC4F365DFF85DCA3F395842E0C4A2D7877A9C46F758D4222A1D3932A4`: все входы, raw stderr/exit, три реальные stop receipt с полными полями, private/public JSON, Python command log и обе SQLite-базы.

Fixture сохранена целиком: `D:/CodexTemp/accept02-graph-sol/actual-owned-RC2Rw8`. TEMP/TMP/NODE_COMPILE_CACHE и новые доказательства находились на D:. ProcessOwner: `C:/Users/radio/.codex/worktrees/accept-01-delivery/app/native-bin/win32-x64/ProcessOwner.exe`, SHA256 `A87E1A023D2F074FCA053722F867DE44698BD5ADBA0D6E226425BBEFA3505049`. Исторический A87 manifest использован для происхождения существующего артефакта, а не как утверждение о новой сборке на текущем SHA. В stderr только предупреждение Node об экспериментальном SQLite.

## Точные границы результата

`assertClaim` в этом probe — явно разрешённый Root fixture-допуск к показанным точным версиям проекта/интерпретатора/сценария/графа. Он использует реальные измерения BackgroundAuthority, но **не квалифицирует производственную интеграцию Runtime/API permission**. Таймер, GUI, установленная сборка, sleep/login, конкуренция хостов, настоящий аварийный рестарт, производственная выдача/отзыв разрешений и ноль вызовов модельных входов через полный Runtime этим прогоном не подтверждены. Модельный маршрут не запускался; полной отдельной трассировки производственных model entry points здесь нет.

Исходный native LIMIT regression не повторялся и исторический full stock FAIL не переименован. Синтетические Graph-тесты (11/11 на текущем source) и устранённый final SQL→JSON recovery RED записаны отдельно в [source-отчёте](accept02-graph-execution-partial.md). Предварительные journal/receipt зависимости требуют собственного независимого ревью. Функции до-START pass без настоящей stop receipt сохраняют fail-closed карантин по действующему контракту.

Это положительное реальное свидетельство узкого GraphPort пути ACCEPT-02, не приёмка всего этапа. Независимое source-ревью, совместные Runtime/Orchestrator проверки и финальные Terra/аудит остаются за Root по плану.
