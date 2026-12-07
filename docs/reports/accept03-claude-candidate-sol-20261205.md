# ACCEPT-03: готовый Claude runner — ограниченный кандидат

Дата: 05.12.2026. Исполнитель: Sol 6.1. База: `675139473fd6bc12f424d54652786b59fc7c413a`. Дополнение к [квалификации Codex](accept03-capabilities-feasibility-sol-20261205.md), по отдельному поручению оркестратора. Только version/help, установленный пакет, код PurpleFlow и официальная документация. Модель Claude не вызывалась; авторизация, пользовательские настройки и секреты не читались/не менялись.

## Факты установленной версии

- PATH: `C:/nvm4w/nodejs/claude.ps1`. Shim запускает `C:/nvm4w/nodejs/node_modules/@anthropic-ai/claude-code/bin/claude.exe`.
- Версия бинарника и package.json: `2.1.197 (Claude Code)`.
- SHA256 EXE: `038bd9fe90c60304601e19751269a50d62925c541dd6a2b3da5274549e9416ee`.
- Встроенного открытого исходного кода установленный пакет не предоставляет: native EXE, wrapper/install files и типы tools. Поведение не выводится из выдуманного аудита исходников бинарника.
- Уже есть `k.claude`, `runClaude`, структурированные stream-json tool_use/tool_result и MCP через существующий `AgentRunOptions.mcp`. Второй runtime не нужен.
- Текущий `claudeArgs` **ещё не строгий профиль**: при `userConfig=false` оставляет `project,local`; всегда выбирает `bypassPermissions`; нет bare/slash-off. `tools: []` даёт аргумент `--tools` с пустой строкой, но это пока только формирование argv.

Local `--help` этой версии прямо описывает:

| Флаг | Контракт help | Что не считать доказанным |
| --- | --- | --- |
| `--tools ""` | Отключает весь набор built-in tools | Фактический runtime inventory/отказ ещё не снимались. |
| `--strict-mcp-config` | Использует только servers из `--mcp-config` | Сам по себе не проверяет разрешения вызова внутри нашего server. |
| `--setting-sources` | Выбирает user/project/local settings | Пустое значение и отсутствие влияния managed settings требуют квалификации. |
| `--bare` | Пропускает hooks, LSP, plugin sync, auto-memory, CLAUDE.md auto-discovery; auth только API key/helper для Anthropic | Skills всё ещё разрешаются через `/skill-name`, поэтому одного bare недостаточно. Не используется OAuth/keychain login. |
| `--disable-slash-commands` | Отключает все навыки | Нужен также запрет Read/Bash/search/resources для обхода закрытого skill файлом. |
| `--no-session-persistence` | Не сохраняет print session для resume | Resume/continue/fork/session-id запрещены строгой опцией. |
| `--permission-mode dontAsk` | Поддерживаемый режим без интерактивного запроса | `allowedTools` означает разрешение без вопроса, не список доступных built-ins. Host остаётся финальной авторизацией. |

## Замороженный кандидат для последующей квалификации

Это draft контракта, **не допуск продукта**. После выбора владельцем исполнителя и доступного модельного подключения:

```text
<точный claude.exe> -p --output-format stream-json --verbose
--bare --disable-slash-commands --setting-sources ""
--strict-mcp-config --mcp-config <JSON единственного доверенного stage-host>
--tools "" --permission-mode dontAsk
--allowedTools <точные выбранные MCP names>
--no-session-persistence --no-chrome
--settings <валидный минимальный JSON с disableAllHooks=true>
--model <явно выбранная доступная модель> --effort <допустимое значение>
```

Не передавать add-dir, plugin-dir/url, agents, file downloads, resume/continue/fork, чужую историю или другие MCP. Native executable и `shell:false` сохраняют пустой argv как отдельный аргумент; не строить строку shell из этой команды. Ordinary `k.claude` без strict option сохраняет прежнее поведение.

Навыки выдаёт host только как выбранные проверенные snapshots через существующие `freezePolicy`/`validateRegistrations`/`resolveSelectedContext`. CLI навыки выключены. Host проверяет `authorize(policy, kind, id, epoch)` до каждого эффекта и чтения skill; ID этапа/исполнения берётся из доверенной привязки соединения, а не из model args. Не отдавать resource endpoints либо применять к ним ту же policy; отдельный запрет нужен для resources/list/read. Пустой tools/skills список означает ноль прав. Уникальный host binding на execution, без повторного использования после отзыва/завершения. Нужна проверка прямого tools/call чужого ID, а не только скрытие tools/list.

`app/src/main/design.ts` имеет готовый HTTP MCP транспорт, но его operations и подписанные пути привязаны к design/chat/file. Это не готовый stage-host. До изменения интерфейсов оркестратор должен согласовать владельца и область узкого host API; новый endpoint/сервер этой запиской не разрешён. Выбранные host handlers должны быть существующими безопасными прикладными операциями, не произвольным выполнением команд.

В GUI новый строгий исполнитель выбирается явно отдельно от Codex, с фактической моделью/доступом и причиной отказа. Существующий `adapter:'codex'` в Harness не изменяется без миграционного контракта; после выбора Codex недопустим тихий запуск Claude. Строгий Codex остаётся blocked по отдельному подтверждённому разрыву.

## Различающая проверка перед реализацией

1. На точной версии и разрешённом API подключении собрать фактический init inventory. Не считать пересказ модели proof. Проверить, нет ли необратимого native control tool сверх выбранного списка: текущая документация новее установленной версии и содержит исключение для EndConversation. Если он существует здесь, отдельно установить возможность выключения/явного включения в согласованный профиль; не объявлять пустой native набор заранее.
2. Два свежих запуска A/B: настоящий host effect A и B, прямой запрещённый tools/call с нулевым числом вызовов handler, отказ в закрытом skill. Положительный контроль существования synthetic skill обязателен. Проверить Read/Bash/Glob/Grep/Agent/Skill/WebFetch, resource list/read и другие реально зарегистрированные обходные средства. Одного отсутствия в списке недостаточно; принудительная попытка исключённого tool не должна достичь эффекта.
3. Синтетические CLAUDE.md, project/user skills/settings/hooks/plugins/MCP fixtures проверяют, что чужая инструкция/skill не попали в контекст и hook не исполнился. Без профилей с настоящими секретами. Если managed settings добавляют capability либо explicit MCP запрещён, preflight blocked без fallback.
4. Пустые списки, смена A/B, новая сессия, stale binding/epoch, окончание запуска. Только затем строгая опция существующего `k.claude` и UI, scoped tests/независимое ревью; финальные Terra/аудит — перед закрытием всего 03.

## Точная незакрытая потребность

Готовые CLI flags дают правдоподобный небольшой путь, но **живой допуск не подтверждён**. По безопасной проверке оркестратора переменные API key отсутствуют, подключение в обычных расположениях настроек приложения не найдено; произвольный поиск секретов не выполняется. Bare не использует подписку/OAuth Codex или Claude. Для квалификации нужны явный выбор Claude и уже разрешённое подключение с API key (либо существующий совместимый provider с явно выбранной моделью). Новый аккаунт, логин, ключ, provider и платный запрос автоматически не создаются. Путь proxy в `claudeEnv` уже существует, но его доступность здесь не доказана.

Это блокер проверки кандидата, а не отрицательный вердикт о возможностях Claude в принципе. ACCEPT-03 статусы не изменяются; ACCEPT-02 продолжается независимо. Никакая инфраструктура, обход технических запретов или изменение модели нашей пары Sol/Astra не следуют из этого документа.

Официальные источники: [CLI flags](https://code.claude.com/docs/en/cli-reference), [bare/headless](https://code.claude.com/docs/en/headless). Они обновляются и описывают более поздние версии; точные оговорки local `2.1.197 --help` выше имеют приоритет для кандидата. В частности, current headless docs отдельно предупреждают о неполноте bare до 2.1.286. Это требует реальной проверки, а не обещания из документации.
