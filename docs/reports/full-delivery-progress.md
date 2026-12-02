# Полная реализация Harness: журнал поставки

Обновлено 03.12.2026. Цель активна: реализовать весь согласованный объём `docs/specs/harness-v1.md` и принятых решений `docs/specs/decisions.md`. Первая ограниченная поставка и отдельный новый граф не заменяют итоговую приёмку продукта.

## Процесс

- Подготовка — Astra 6.2; код — Luna 6; независимое ревью — Sol 6.1; независимый аудит — Astra 6.2; визуальная приёмка — Terra 6.1.
- Изменения кода — в отдельных ветках/worktree, проверки и отчёты привязаны к точной ревизии. Новая версия кода требует новых подтверждений затронутых свойств.
- Счётчики качества сохраняются между задачами и ветками. Backend P2a принят ограниченно на 6/6, UI quarantine — Sol FAIL 5/6, подготовка последнего 6/6; адаптеры foundation приняты ограниченно, service — исправление 5/6; память Task 1 принята 6/6, Task 2 принята 2/6 и интегрирована, Task 3 — исправление 3/6; background Task 1 принят 5/6, Task 2A принят ограниченно 3/6 и ждёт интеграции. Windows owner после исторического PASS 4/6 повторно открыт на 5/6, Task A — проверки 3/6; profile guard — последнее исправление 6/6, WSL — исправление 5/6. P1 UI и инвестиционный ledger остановлены после FAIL 6/6 до решений владельца; MCP — Sol FAIL 5/6, подготовка последнего 6/6. Коммиты задач и интеграции не обнуляют счётчик.
- Доступ дочернего агента — поручение и явно перечисленные документы/рабочая копия; история родительского чата и чужая память автоматически не передаются.
- Авторизация живого подключения, CAPTCHA и конфликт поручения с инструкциями запрашивают участие владельца; независимая разрешённая работа продолжается.

## Текущие части

| Часть | Состояние | Основание / следующий шаг |
| --- | --- | --- |
| P2a: первый граф проверок | Backend `d978766`: свежий Sol+Astra ограниченный PASS 6/6 для G2–G7. UI `9475310`: Sol FAIL 5/6, Terra ограниченный visual PASS | При pending повторного выбора остаётся доступен Start и воспроизведён повтор эффекта; старый list откатывает обычную историю passed → waiting. Прежние гонки исправлены, 13 E2E PASS. Подготавливается последний UI6 без правок backend. Общая интеграция и G1/G8 открыты. |
| P3/P5: программные адаптеры и восстановление | Foundation `50c7169`: ограниченный Sol+Astra PASS. Service `b9b5a74`: Sol FAIL 4/6, исправление 5/6. Windows owner `fea5534`: исторический PASS 4/6, повторно открыт 5/6; общий Task A `e7d190d`: проверки 3/6 | Service требует общего guard по физическому профилю между экземплярами. Native-кандидат сохраняет первую причину остановки и обрабатывает callback thenable; 55 targets PASS/6 SKIP, полный check запущен, новые Sol/Astra обязательны. Host/Kernel/GUI/packaging и живая интеграция не приняты. |
| P4m: память и инструкции | Task 1 `90b22c0`: Sol+Astra PASS 6/6. Task 2 source `1b09728`: Sol+Astra PASS 2/6; общий `c2af132` принят и отправлен в GitHub. Task 3 `7db63ac`: Sol FAIL 2/6, исправление 3/6 | Исправляются передача selected ids через настоящий Kernel и атомарная проверка изменяемого caller перед расходованием action. Task 3 full check PASS не заменяет эти два отказа. Реальные строгие сессии, куратор, GUI и ACCEPT-14/15 открыты. |
| P6: фоновые задания, уведомления, копии | Task 1 `f400ec5`: Sol+Astra PASS 5/6; в базе. Task 2A source `a023ab9`: Sol+Astra ограниченный PASS 3/6; integration candidate ожидает свежих Sol+Astra | Перенесено только хранилище запросов участия. На объединённом кандидате проверены миграции, откат, поколение и три хранилища. Task 1 ownership/migration гарантии сохранены. Task 2A не выдаёт полномочий и не выполняет действия; runtime, GUI, lifecycle и копии открыты. |
| P1/P7/P8: проекты, кодовый маршрут, Git/CI | P1 Tasks 1–2 `fa90c7b`: Sol+Astra ограниченный PASS 5/6. UI `a98e485`: Terra FAIL 6/6, исправления остановлены | Единственный отказ последней визуальной приёмки — стандартное серое оформление полей выбора. Сохранение 18 role×repo полей, stale-version и навигация проверены. Решение владельца ожидается; full check UI6, Sol/Astra не пройдены. Tasks 3–6 и общий Git/CI открыты. |
| P4: строгие агентные исполнители | Guard `f7fbfca`: Sol FAIL 5/6, исправление последнего 6/6. WSL `cf2a185`: Sol FAIL 4/6, исправление 5/6 | Guard требует немедленно завершать capture при late child error и сохранять первую причину до stop. WSL должен проверять readonly bytes на любом пути очистки и сохранять дерево при расхождении. Реальный Codex CLI пока запрещён; Node/Python/npm coding runtime — следующий обязательный объём. |
| P8w/P9: сайты, hh, почта | Task 1A source `0906aa6`: Sol+Astra PASS 2/6; общий `24754c3`: свежие Sol+Astra integration PASS и push | Перенесены только три файла чистой статической схемы: 111 combined targets, stock 490 PASS/176 SKIP/0 FAIL и build PASS; первый Sol stock idle-сбой сохранён отдельно. Исполнение, импорт, браузер, GUI, hh и почта не подключены. |
| P10: инвестиции | Ledger `7c23a04`: Sol FAIL 6/6, остановлен до решения владельца. MCP `645387e`: Sol FAIL 5/6, подготовка последнего 6/6 | Ledger C1: неполный fill даёт ValueError/CLI2 вместо null-отчёта/CLI0. MCP не отклоняет уже полученный частичный hex-prefix, который доказывает превышение бюджета; новый цикл ограничен этим контрактом. Generic transport ещё не доказывает совместимость реального T-Invest MCP; GUI, счета и заявки открыты. |

После явной паузы и увеличения числа субагентов работа возобновлена. Незавершённые изменения предыдущих сессий сохранены; старые агенты после перезапуска не обнаружены. Новые исполнители продолжают те же рабочие копии без конкурентной записи.

Проверено повторно: `max_concurrent_threads_per_session = 100`; текущая сессия предоставляет 101 слот вместе с оркестратором. Это предел среды, а не новый лимит продукта.

## Открытый инцидент и ограничения свидетельств

При диагностике P4 агент использовал PowerShell `$home`, совпадающую с защищённой `$HOME`. После ошибки цепочка записала fixture в `C:\Users\radio\config.toml` и удалила этот путь. Прежнее существование файла неизвестно, исходные байты не сохранены. Основной `.codex/config.toml` проверен: существует, лимит 100 сохранён, метаданные не изменились. Пользователь уведомлён; ответ о возможной копии ожидается. Не считать файл восстановленным. Подробный локальный отчёт хранится вне Git в `harness-full-delivery/incidents/2026-12-02-profile-path.md`. Спека требует проверяемого владения профилем до любых побочных действий.

Первоначальная сессия Sol по памяти дважды прервана автоматическим фильтром с причиной «возможный киберриск»; незавершённый отчёт не считается PASS. Отдельная сессия обычного функционального ревью на синтетических данных завершила циклы 3–4 и выявила указанные дефекты. Запреты фильтра не обходятся; готовность по отсутствующему свидетельству не предполагается.

Старые сессии Sol backend P2a и проектов также прерваны фильтром; их незавершённые ответы не считаются приёмкой и не перезапускались. Новые ревизии проверяются отдельно. Команда удаления трёх синтетических каталогов старого memory review и объединённая команда записи отчёта/очистки Astra P2a отклонены с `blocked by policy`, без подробностей. Файлы оставлены на месте, запрещённые действия другим способом не повторялись. Оркестратор сохранил собственные явно подписанные сводки; они не подменяют отсутствующие авторские Markdown-отчёты.

## Матрица итоговой приёмки

03.12 после свежих Sol и Astra проверок выполнен fast-forward рабочей `codex/harness-development` на `c2af132364649514779b864982a72e9feae4580d` и push в GitHub; удалённый `main` не менялся. Отчёты: `memory-task2-integration-cycle1-sol.md` и `memory-task2-integration-cycle1-astra.md` в локальном каталоге reviews. При первом полном Astra check базовый неизменённый `proc.test.ts:17` превысил idle 600 мс; фактические интервалы не измерены. Повтор без правок дал 470 PASS/176 SKIP/0 FAIL. Оба лога сохранены, причина не объявлена исправленной; отдельная диагностика выполняется без изменения порогов и кода.

Отдельная диагностика `idle-6626673-report.md` не воспроизвела исходный случай за три пары и один штатный тест (максимальный промежуток 230 мс). Подтверждён другой базовый дефект: после успешного выхода команды потомок удерживает pipe, и idle-таймер помечает завершённую команду как зависшую. Связь с исходным падением не доказана; исправление и регрессионная приёмка этого пути остаются открытыми.

После FAIL шестого цикла ledger `7c23a04` владельцу переданы точный C1, воспроизведение и история из `invest-tasks1-2-cycle6-sol.md`. До явного нового решения нет седьмого цикла или включения расчётов. Это блокирует только этот компонент; независимая разработка продолжается.

После Terra FAIL шестого цикла P1 UI `a98e485` автоматические исправления также остановлены. Владельцу предложены один дополнительный цикл оформления либо принятие текущего вида полей с продолжением остальных обязательных проверок. Ответа пока нет; отсутствие ответа не считается разрешением. Подробности и безопасные скриншоты — в локальном `visual/p1-cycle6-terra/report.md`.

Актуальная интеграция чистой схемы сайтов — `24754c30998f4689272cdb8357bbc0972677542a`, уже в GitHub. Свежие отчёты `site-schema-integration-cycle1-sol.md` и `site-schema-integration-cycle1-astra.md` подтверждают точный SHA. Первый полный Sol check упал на неизменённом idle 600 мс; повтор PASS, первый Astra check PASS. Исходная причина не установлена. Далее переносились только документы; пользовательское desktop-приложение из этих новых библиотек не пересобиралось и не запускалось.

Статус «открыто» означает, что весь критерий ещё не доказан на доставляемой ревизии. Исторический PASS ограниченной первой поставки не закрывает расширенный критерий.

| Критерий | Требуемое итоговое свидетельство | Статус |
| --- | --- | --- |
| ACCEPT-01 | Git-проект, составной проект, отдельные worktree/права, точный набор SHA | Открыто |
| ACCEPT-02 | Python без модели, расписание, один свежий запуск накопившихся данных | Открыто |
| ACCEPT-03 | Разные строгие tools/skills этапов с реальным отказом запрещённого действия | Открыто |
| ACCEPT-04 | Эффективные инструкции/снимок, уточнение конфликтов, граф с условиями/параллельностью/конечным возвратом | Открыто |
| ACCEPT-05 | Регистрация и исполнение стороннего адаптера без специальной правки ядра/renderer | Открыто |
| ACCEPT-06 | Сверка неизвестного внешнего исхода после аварии без повторного эффекта | Открыто |
| ACCEPT-07 | Кодовый маршрут, выбранные проверки/ревью/аудит и их точная ревизия | Открыто |
| ACCEPT-08 | GitHub/GitLab/CI, точные коммиты и независимые режимы действий | Открыто |
| ACCEPT-09 | Вакансия, сообщение рекрутера, письмо и очередь без повторных LLM-вызовов при сборе | Открыто |
| ACCEPT-10 | Рублёвый учёт, составляющие результата, денежные потоки и реальные ограничения данных | Открыто |
| ACCEPT-11 | Сохранённые длительности/инструменты/попытки, UI и выбранные уведомления | Открыто |
| ACCEPT-12 | Правильная остановка по отказу/отзыву/шестому циклу при продолжении независимой работы | Открыто |
| ACCEPT-13 | Три направления в Windows desktop, совместная приёмка и регрессия PurpleFlow | Открыто |
| ACCEPT-14 | Направленные ACL памяти, чужая readonly, производные данные и отзыв | Открыто |
| ACCEPT-15 | Общая память только после независимого куратора и программной проверки публикации | Открыто |
| ACCEPT-16 | Ежедневные/предобновительные копии и проверенное восстановление | Открыто |
| ACCEPT-17 | Мастер по URL, скриптовые повторы, права, ручной шаг и живая проверка hh | Открыто |
| ACCEPT-18 | MCP-заявки и отмена в тестовом контуре, состояния, права и отсутствие дублей | Открыто |

Полные формулировки и дополнительные требования — в общей спеке; эта таблица их не сужает. Для API/CLI/MCP, доступного только после входа, отдельно фиксируется контрактная проверка и живая приёмка. Синтетический ответ не доказывает авторизацию сервиса.

## Среда и исходные проверки

- На исходной реализации точечный `core/src/harness.test.ts` дал 21 PASS, 0 FAIL, 0 SKIP; отчёт — `implementation-status-2026-12-02.md`.
- Запуск `npm run check` на коде `96bdd24` под Node 20.20.0 остановился на glob `src/*.test.ts`. После перехода на поддерживаемый Node 22.23.5 полный check прошёл: typecheck/lint/format, 379 PASS, 176 платформенных SKIP, 0 FAIL. Доказательство — локальный `C:\Users\radio\.codex\harness-full-delivery\logs\baseline-96bdd24-check.log`; изменение тестового скрипта не потребовалось.
- Кодовый кандидат после исправления P6 — `30a5fac8c3acd4b98a70ed98d143a444976f9fb2` (исходный авторский P6 commit `f400ec5fc862adefec8575425738482368226da0`). На portable Node `v22.23.5` background suite — 41/41; joined memory/background probe на одном временном `dataDir` подтвердил same-process denial без утечки, работу текущего владельца, restart, сохранение данных и независимость ревизий. Целевой test-runner cwd failure до исправления был точным: `memory.test.ts` строил child import через `path.resolve('core/src/services/memory.ts')` от `process.cwd()`, поэтому workspace запуск из `core` искал несуществующий `core/core/src/services/memory.ts`. Интеграционный commit `44bfb3aa39b94ce89b2327c43b7150495026b5a1` привязал путь к `import.meta.url` и добавил stderr child в диагностическое сообщение; writer test прошёл 1/1 из корня и 1/1 из `core`. Предыдущий failure log сохранён вне репозитория: `C:\Users\radio\AppData\Local\Temp\harness-full-core-test-481c9ef622a74e359d6247a5c0210df6.log`. На обновлённом кандидате полный `npm run check` и `npm run build` завершились успешно (typecheck, lint, формат, все workspace/design/personal suites и build core/app/installer). Свежие независимые Sol и Astra оценки объединённого SHA ещё обязательны.
- Task 2 memory integration source commits `eeb0f0e31b6bf4418aff52a56a952a474477c034`, `1afd1ecbbb70f5f399f19d838d2a8479aae8f06f`, `1b097289f09891f280810ffabfdd12f5e31aa892` сохранены cherry-pick-коммитами `7c57248`, `bee4cea`, `3b96e1c`. База продвинута docs-only merge-коммитом `944e3af` (изменены только `docs/`); кода Task 2 побайтно соответствует принятому source SHA по пяти изменённым файлам. `core/src/index.ts` и Background exports из базы не менялись. Перенос тестового исправления source `5c7cd24` не потребовался: база уже содержит equivalent `44bfb3a` (stderr child и `import.meta.url`). Task 2 source reviews — `C:\Users\radio\.codex\harness-full-delivery\reviews\memory-task2-cycle2-sol.md` и `...\memory-task2-cycle2-astra.md`, оба PASS для исходного ограниченного модуля; интегрированный SHA ещё не ревьюился.
- На production code tree `3b96e1c` (полный проверенный commit `6267e1e`) portable Node `v22.23.5` `npm run check` завершился с exit 0: core 298 PASS/176 SKIP/0 FAIL, app 123/0/0, installer 17/0/0, design 30/0/0 и personal 2/0/0; typecheck, lint и format-check прошли. `npm run build` на `6267e1e` также завершился с exit 0 (core/app/installer). Joined probe в одном временном `dataDir` проверил memory и background одновременно: два разных owner locks отвергают дубликаты, external provenance учитывается при append и после restart отзывается политикой, расписание сохраняется, memory/background revision независимы. Probe завершился PASS; свежие ревью точного итогового SHA обязательны.
- SiteSchema Task 1A source commits `1a400cd2b5a060eb155f54b1410e78377daf40a2` и `0906aa66c4c927bda3a7640cba9573723bc39df9` перенесены отдельно как `5605029` и `b9a760e`. После docs-only freeze `61dae8a` кандидат на момент проверки — `cb7d5b5`; три файла (`core/src/model/site-script.ts`, `core/src/sites/script.ts`, `core/src/site-script.test.ts`) побайтно совпадают с принятым source SHA, другие файлы кода от базы `61dae8a` не изменены. Sol/Astra source reports: `C:\Users\radio\.codex\harness-full-delivery\reviews\site-schema-cycle2-sol.md`, `...\site-schema-cycle2-astra.md`; новые отчёты на integrated SHA обязательны.
- На SiteSchema-кандидате `cb7d5b5` portable Node `v22.23.5`: `node --import tsx --test core/src/site-script.test.ts` — 20/20; `npm run build:core` — PASS; полный `npm run check` — exit 0 (core 318 PASS/176 SKIP/0 FAIL, app 123/0/0, installer 17/0/0, design 30/0/0, personal 2/0/0), включая typecheck/lint/format; `npm run build` — exit 0 для core/app/installer. Логи сохранены в `%TEMP%\harness-site-schema-integration-{target,core-build,check-cb7d5b5,build-cb7d5b5}.log`. Общий кандидат добавляет только три чистых файла/теста; digest trust, exports/index, runner, GUI, сеть и права не подключались. Свежий аудит/ревью exact final SHA ожидаются.
- P6 Task 2A source commits `6f7613dc9900950ff58037818e56d64b9fd3a540`, `565a6d034722eb96c3af24acbc7fc827896e76de`, `a023ab905063e460ee6c96c093a242a601c2c446` перенесены отдельно как `8dde5c8`, `d0f52bc`, `d3d9155` от frozen base `7669272`. Сравнение accepted source SHA показало точные совпадающие blobs четырёх затронутых файлов. От базы изменены только `core/src/background-participation.test.ts`, `core/src/background/participation.ts`, `core/src/background/store.ts`, `core/src/model/background.ts`; memory/instructions/site-schema/index/exports и другие Task 1 файлы кода не менялись. Source reports: `C:\Users\radio\.codex\harness-full-delivery\reviews\background-participation-cycle3-sol.md` и `...\background-participation-cycle3-astra.md`; это PASS source SHA, не интеграционного.
- Task 2A integration tree от frozen root `7669272`, code HEAD `d3d9155`: четыре source blobs равны `a023ab9`, другие Task 1/memory/instructions/site-schema/index/exports файлы кода не менялись. Portable Node `v22.23.5`, target command `node --import tsx --test core/src/background.test.ts core/src/background-participation.test.ts core/src/memory.test.ts` — 112 PASS, 0 FAIL, 0 SKIP; `npm run build:core` — PASS. Штатные тесты покрыли fresh schema 0→3, schema 1→3, accepted Task 1 schema 2→3, rollback отказавшей миграции 2→3 с сохранением cursor/claim/tables/version, corrupt blocker rollback и generation fencing. Synthetic joined probe в одном временном `dataDir` подтвердил три домена хранения (memory, schedule journal, participation), совместное владение, restart, recovery committed applying→uncertain/unknown без replay, отказ старого generation callback и независимые revisions. Полный stdout/stderr: `%TEMP%\harness-background-participation-integration-target-d3d9155.log`, `%TEMP%\harness-background-participation-integration-core-build-d3d9155.log`, `%TEMP%\harness-p6-task2a-joined-ee286c0dc16b4f608f5912876f3c6ed3.log`; probe script `%TEMP%\harness-p6-task2a-joined-ee286c0dc16b4f608f5912876f3c6ed3.mjs`. Repository-wide stock check/build pending final candidate. PASS remains limited to storage; Task 1 counter 5/6 and Task 2A source counter 3/6 are unchanged, and the integrated SHA still requires fresh Sol+Astra review.
- Установлен отдельный portable Node 22.23.5 из официального дистрибутива с проверкой SHA256: `C:\Users\radio\.codex\tools\node-v22.23.5-win-x64`. Используется локальный PATH каждого процесса; переключение глобального NVM запрещено для параллельной работы.
- WSL Ubuntu запускается с UID 1000. `bwrap` и Linux Node не найдены; `codex` указывает на Windows shim в `/mnt/c`. Это не доказанная граница изоляции и не основание снимать блокировку `kind: 'agent'`.
- Значения секретов, токены, пароли почты и номера реальных счетов не читаются в журнал и не добавляются в Git.

## Рабочие копии продолжения

- P2a: `C:\Users\radio\.codex\worktrees\harness-p2a-luna`, `codex/p2a/luna-1`.
- Адаптеры: `C:\Users\radio\.codex\worktrees\harness-adapters-prep`, `codex/adapters/preparation`.
- Память: `C:\Users\radio\.codex\worktrees\harness-memory-prep`, `codex/memory/preparation`.
- Фон: `C:\Users\radio\.codex\worktrees\harness-background-prep`, `codex/background/preparation`.
- Проекты/Git: `C:\Users\radio\.codex\worktrees\harness-integrations-prep`, `codex/integrations/preparation`.
- Код адаптеров: `C:\Users\radio\.codex\worktrees\harness-adapters-luna`, `codex/adapters/luna-1`.
- Код памяти: `C:\Users\radio\.codex\worktrees\harness-memory-luna`, `codex/memory/luna-1`.
- Код расписаний: `C:\Users\radio\.codex\worktrees\harness-background-luna`, `codex/background/luna-1`.
- Ревью графа: `C:\Users\radio\.codex\worktrees\harness-p2a-sol-review`, `codex/p2a/sol-review-1`.
- Визуальная проверка: `C:\Users\radio\.codex\worktrees\harness-p2a-terra`, `codex/p2a/terra-1`.
- Изоляция: `C:\Users\radio\.codex\worktrees\harness-isolation-prep`, `codex/isolation/preparation`.
- Сайты/почта: `C:\Users\radio\.codex\worktrees\harness-sites-prep`, `codex/sites/preparation`.
- Инвестиции: `C:\Users\radio\.codex\worktrees\harness-invest-prep`, `codex/invest/preparation`.
