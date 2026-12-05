# ACCEPT-02 GraphPort: обычная диспетчеризация и регрессии

05.12.2026, Sol 6.1. Продолжение source-кандидата `fd1df65` + `28dd0b9`. Предварительная зависимость 8654c90 перенесена отдельным коммитом `9f4c2fa`; она уточняет только read-only receipt null guards. Её перенос не является независимым ревью SQLite-зависимости.

## Дефект и исправление

Добавленный выбор background-ветки читал сохранённый run вне существующего try в executeGraphProgram. Ошибка этого чтения могла уйти необработанным rejected Promise вместо штатной фиксации storage fault. Адресный тест инъецирует сбой только при выборе ветки, удерживает заранее сохранённую обычную reservation и проверяет отсутствие вызова команды.

До исправления он дал RED: unwanted rejection `injected graph branch lookup failure`. Чтение перенесено внутрь прежнего try; `return await` сохраняет обработку возможного отказа background-ветки там же. Тот же тест прошёл: команда не вызвана, durable run получает interrupted и исходную storage fault. Обычная логика графа, её guards и существующие тесты не ослаблялись.

## Штатный набор Harness

До исполнения просмотрены буквальные команды `core/src/harness.test.ts` и `scripts/harness-run.ts`. Набор запускает локальные Git/Node fixtures и свой CLI с отдельным dataDir; проверки agent/strict capability блокируют запуск или используют подставную allocation, без провайдеров. Остановка относится к собственным сохранённым ChildProcess или точным fixture runId/group. Native owner matrix, GUI, настройки ОС и модели не запускались.

Один штатный invocation `node --import tsx --test core/src/harness.test.ts` завершился **54 pass, 0 fail, 0 skip**, exit 0, 131,36 секунды. Повторений этого набора не было. TEMP/TMP/NODE_COMPILE_CACHE и fixtures — на `D:/CodexTemp/accept02-graph-sol`, новые evidence — на D:. Установки зависимостей, новых копий на C: или сборок не выполнялось.

## Остальные проверки этого пакета

| Проверка                                       | Реальный результат                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------- |
| Адресная ordinary-dispatch регрессия до правки | 0 pass / 1 fail, exit 1; сохранён RED                               |
| Та же регрессия после правки                   | 1 pass / 0 fail, exit 0                                             |
| Полный `harness-background.test.ts`            | 12 pass / 0 fail / 0 skip, exit 0; явно синтетические owner/results |
| Core и test TypeScript                         | exit 0                                                              |
| ESLint четырёх затронутых TypeScript-файлов    | exit 0                                                              |
| Prettier и diff-check                          | exit 0                                                              |

## Сохранённые артефакты

Все raw stdout/stderr находятся в `D:/codex-evidence/accept02-graph-sol`; stderr каждого перечисленного invocation пустой. Предупреждения fixture Git/Node, если есть, входят в TAP stdout.

| Raw stdout                                                                                            | SHA256                                                             |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [ordinary-dispatch-red.stdout](D:/codex-evidence/accept02-graph-sol/ordinary-dispatch-red.stdout)     | `70BF0A17432D585881A4DF28F5204ABAA275977B91970D3ACBE1507CB1B2C7C2` |
| [ordinary-dispatch-green.stdout](D:/codex-evidence/accept02-graph-sol/ordinary-dispatch-green.stdout) | `BF3D0344844E89C4EE0E1BFE996BC01AF0D4E9853AE8ADADD3DF657913176A36` |
| [harness-stock.stdout](D:/codex-evidence/accept02-graph-sol/harness-stock.stdout)                     | `A81EE691AD12588B69339A9EC72A0A97BEACCFB7D7F691A466CE7A1982BB824A` |
| [graph-scoped.stdout](D:/codex-evidence/accept02-graph-sol/graph-scoped.stdout)                       | `4A7ACAB1A2C959E5E343712C9EFA71634F21AC026B7DF56105241AEDA9464B84` |

Типы: `types-next.stdout/.stderr`; lint: `lint-next.stdout/.stderr`. Исторические первый native diagnostic, RED final SQL→JSON и их последующие результаты сохранены отдельно. [Реальный owned Python](accept02-graph-owned-proof.md) остаётся свидетельством точного `28dd0b9` с исходным manifest BA3133, не автоматически новым native-прогоном этого source-пакета.

Новый кандидат готов для независимого source-ревью Astra целого Graph-пакета. Производственная интеграция Runtime/API permission, таймер, GUI, реальный crash/restart и финальный отдельный аудит целого ACCEPT-02 здесь не квалифицированы; дополнительных actual owner/Python проб не выполнялось.
