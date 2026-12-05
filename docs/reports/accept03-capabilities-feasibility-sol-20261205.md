# ACCEPT-03 Task 1: проверка штатной границы Codex

Дата: 05.12.2026. Исполнитель: Sol 6.1. База Harness: `675139473fd6bc12f424d54652786b59fc7c413a`. Это квалификация существующего исполнителя, не приёмка ACCEPT-03 и не изменение объёма D-18. Продуктовый код, глобальные настройки, авторизация и старые WIP не изменялись.

## Результат

**Проверенная комбинация штатных флагов не обеспечивает строгий список инструментов.** В реальном `codex exec` отключены shell, `apply_patch_freeform`, code mode flags, плагины, apps, discovery и автоматические инструкции навыков. При этом Codex реально исполнил `apply_patch`: JSONL содержит завершённый `file_change`, а синтетический `marker.txt` создан с ожидаемыми байтами. Это доказательство действия исполнителя, а не утверждение модели о доступных инструментах.

Выключение `code_mode_host` вместо этого даёт диагностируемый fail-closed, но такой запуск не является работающим этапом с разрешённым host-инструментом. Поддерживаемого общего `allowed_tools` в проверенных CLI/config/app-server/TypeScript SDK интерфейсах этой сборки не найдено. Строгий `ToolPolicy.allowed_tools` существует внутри Rust host API, но не экспонирован рассмотренным публичным интерфейсам установленного бинарника. Переход на app-server или SDK сам по себе этот разрыв не закрывает.

**Task 1 не допускает реализацию строгого продукта на этой конфигурации.** Не добавлены брокер, HTTP endpoint, новый sandbox, WSL, supervisor или подменённый каталог моделей. Существующий диагностический запрет строгого запуска сохраняется; обычный чат PurpleFlow и ACCEPT-02 этим не блокируются.

## Точный исполнитель и маршрут

- Бинарник: `C:/Users/radio/AppData/Local/OpenAI/Codex/bin/45e749ac65b97f3a/codex.exe`.
- `--version`: `codex-cli 0.173.0-alpha.4.1`.
- SHA256: `6c6b97a54db72d435dad217f7a428add2b40318f4cb077409ad1945bd7923541`.
- Модель обоих запросов: `gpt-6.1-sol`; новый thread для каждого, `--ephemeral`, без `resume`.
- PurpleFlow: `core/src/codex-runtime.ts` выбирает успешную максимальную версию desktop/PATH (ручной override имеет приоритет); `core/src/agents/codex.ts` строит `codexArgs` и вызывает `run`; `k.codex` использует этот runner. `mcpApprove`/`mcp[].tools` задают `approval_mode="approve"`, а не allowlist.
- Здесь запущен непосредственно тот же `exec` интерфейс точного бинарника с дополнительными ограничивающими аргументами. Это не GUI-прогон Harness, не доказательство host guard и не тест всей интеграции `k.codex`.
- `debug models --bundled` без сетевого refresh показывает у `gpt-6.1-sol`: `apply_patch_tool_type=freeform`, `shell_type=unified_exec`, `tool_mode=code_mode_only`, `experimental_supported_tools=[send_user_message_async,clock]`. Поле `tool_mode` модели имеет приоритет над thread flags в исследованном router.

## Контрольные запуски

Оба запроса использовали существующую авторизацию, пустые отдельные fixture-каталоги вне репозитория и следующий общий набор аргументов (полный argv/prompt и снимки результатов — в [evidence](evidence/accept03-capabilities-20261205/manifest.json)):

```text
exec --json --ephemeral --ignore-user-config --ignore-rules --strict-config
--skip-git-repo-check --color never -C <fixture> -s workspace-write
-m gpt-6.1-sol
-c windows.sandbox="elevated" -c approval_policy="never"
-c project_doc_max_bytes=0 -c skills.include_instructions=false
-c skills.bundled.enabled=false -c cloud.skills.enabled=false
-c tools.update_plan.enabled=false
-c tools.experimental_request_user_input.enabled=false -c web_search="disabled"
--disable shell_tool --disable view_image --disable code_mode
--disable code_mode_only --disable multi_agent --disable multi_agent_v2
--disable plugins --disable apps --disable executor_capability_discovery
--disable executor_capability_discovery_v2 --disable apply_patch_freeform
--disable current_time_reminder --disable sleep_tool --disable token_budget
-o <fixture>/last.txt -
```

| Запуск | Отличие | Фактический результат |
| --- | --- | --- |
| `native-flag-probe` | Дополнительно `--disable code_mode_host` | Exit 0, `turn.completed`, ошибка `Code Mode is unavailable because code-mode host is disabled`; файла нет. Ответ `PATCH_UNAVAILABLE` не является доказательством списка инструментов. |
| `native-host-probe` | Code Mode host оставлен штатным | Exit 0, `turn.completed`, `file_change` started/completed; файл `marker.txt` содержит `HARNESS_ACCEPT03_NATIVE_PATCH_PROBE\n`. Shell в запросе не требовался и в событиях не исполнялся. |

Участие модели требовалось для проверки фактического маршрута нативного инструмента: схема конфигурации сама не доказывает его отсутствие. Вызовы меняли только собственный синтетический fixture. Сырой запрос/ответ провайдера и секреты не перехватывались. Доступность других средств не выводится из того, что модель их не вызвала.

## Границы семейств инструментов и источников

| Семейство | Готовая настройка / реализация | Вывод этой квалификации |
| --- | --- | --- |
| Shell / exec / write_stdin | `features.shell_tool=false`; `add_shell_tools` возвращается до регистрации | Source-bound отключение есть; выключение только `unified_exec` недостаточно, остаётся one-shot exec. Отдельный отрицательный shell-прогон не выполнялся. |
| `apply_patch` | В `add_core_utility_tools` регистрируется при `model_info.apply_patch_tool_type.is_some()` | `apply_patch_freeform=false` не запрет. Фактический положительный вызов лишнего инструмента подтверждён. |
| Code Mode `exec` / `wait` | `effective_tool_mode` учитывает модель; `code_mode_host=false` закрывает host | С выключенным host рабочий маршрут отсутствует; с включённым host доступен лишний patch. Code Mode — средство диспетчеризации, не allowlist. |
| File read / search / images | Shell выключаем; `view_image=false`; лишние MCP отдельно | Полная отрицательная квалификация raw-file путей не завершена: уже найденный лишний patch исключает кандидата. Ошибки patch и другие оставшиеся средства не объявлены безопасными для закрытого skill. |
| Web / apps / plugins / agents | Отдельные flags и `web_search=disabled` | Отдельные настройки существуют; их полнота для произвольной модели не доказана. Clock и другие model-declared tools могут регистрироваться независимо от соответствующих выключенных flags. |
| MCP tools | `mcp_servers.<server>.enabled_tools` ограничивает один сервер | Не распространяется на built-ins, сторонние servers или resources. Host обязан проверять и list, и call; такой guard не закрывает нативный patch. |
| MCP resources | `add_mcp_resource_tools` включает list/read при любом MCP server либо CodeModeOnly | Нельзя считать отсутствие лишних MCP tools запретом ресурсов. Новый host должен отдельно закрывать resource маршруты; здесь host не создан. |
| Skills | `skills.bundled.enabled`, `skills.config` path/name, `skills.include_instructions` | `include_instructions=false` скрывает блок инструкций, не является общей запретительной политикой источников. Rules выбирают точные имя/путь, общего default-deny в проверенной схеме нет. |
| Навыки из файлов / plugins | `host_roots.rs`: config folders/skills, home `.agents/skills`, system cache, plugin roots, extra roots, repo/ancestor `.agents/skills`; user/repo/admin discovery следует symlinks | Игнорирование user config и скрытие каталога не доказательство недоступности skill через другие пути. Полного списка реально прочитанных records не снимали, запрещённый skill не передавался. Discovery не заменяет авторизацию чтения. |
| Fresh context | `--ephemeral`, отсутствие resume; разные thread IDs в JSONL | Свежие сессии проверены для двух probes. Это не доказывает отсутствие наследования источников и не закрывает 03.10. |

## Проверка готового API без изменения каталога

Официальные исходники взяты из точного tag `rust-v0.173.0-alpha.4.1`; их SHA256 записаны в evidence, ссылки на ключевые источники приведены ниже. Проверены полные consolidated schemas app-server v1/v2, config schema, ThreadStart/Resume, TurnStart, Initialize и TypeScript SDK options/exec. Поиск `allowed_tools|allowedTools|tool_policy|toolPolicy|ExtensionDataInit` в публичных схемах и SDK не дал ни одного совпадения. Generic `config` передаёт ту же конфигурацию, в которой нет общего ToolPolicy.

- [Rust ToolPolicy](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/codex-rs/ext/extension-api/src/tool_policy.rs): передаётся через `ExtensionDataInit` до старта thread; пустой список означает отсутствие инструментов. Это host API библиотек Rust, не поле JSON-RPC `thread/start`.
- [Registry](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/codex-rs/core/src/tools/registry.rs) и [spec_plan](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/codex-rs/core/src/tools/spec_plan.rs): содержат настоящее применение ToolPolicy и регистрацию patch/native/resources.
- [Config schema](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/codex-rs/core/config.schema.json), [ThreadStartParams](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/codex-rs/app-server-protocol/schema/typescript/v2/ThreadStartParams.ts), [TurnStartParams](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/codex-rs/app-server-protocol/schema/typescript/v2/TurnStartParams.ts).
- [SDK ThreadOptions](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/sdk/typescript/src/threadOptions.ts), [CodexOptions](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/sdk/typescript/src/codexOptions.ts), [exec wrapper](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/sdk/typescript/src/exec.ts): SDK запускает CLI, собственного строгого tool policy интерфейса нет.
- [Skills config](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/codex-rs/config/src/skills_config.rs) и [host roots](https://github.com/openai/codex/blob/rust-v0.173.0-alpha.4.1/codex-rs/ext/skills/src/host_roots.rs).

`model_catalog_json` существует как настройка метаданных модели. По указанию оркестратора его изменение не используется как security boundary; probes не подменяли каталог. Offline ProfileWriter также не применялся к реальной модели.

## Влияние на критерии и следующий выбор

| Подпункты | Что остаётся незакрытым |
| --- | --- |
| 03.01/.02 | GUI сохранение наборов уже имеет прежние свидетельства; эти probes не меняют их статус. Эффективный строгий снимок реального исполнителя пока отсутствует. |
| 03.03/.04 | Нет квалифицированного строгого маршрута для реальных разрешённых host calls A/B. Нативный patch не выдаётся за такой host call. |
| 03.05/.08 | Доказан лишний нативный инструмент, поэтому запрет невыбранных tools при исполнении не обеспечен проверенной конфигурацией. Один MCP guard не достаточен. |
| 03.06/.07 | Недоступность закрытого навыка и обходных raw-file/resource маршрутов не доказана; эти проверки не заменяются скрытым каталогом либо переносом 19.01. |
| 03.09 | Сохраняется прежний принятый диагностический preflight без fallback; новый строгий маршрут не допущен. |
| 03.10 | Новые probe threads есть; полного A/B/new-run сценария без протекания ещё нет. |

Поддерживаемые направления выбора, **не принятые автоматически решения**:

1. Использовать версию/официальный интерфейс Codex, который экспонирует startup `ToolPolicy.allowed_tools` или эквивалент с проверяемым отказом вызова. Потребуется затем обычная небольшая интеграция PurpleFlow и квалификация skills/resources; обновление бинарника само по себе не считается доказательством.
2. Если существует уже доверенная среда/исполнитель с подтверждённой границей native/file/skill, явно выбрать его для строгих этапов и квалифицировать. Наличие такой среды этой проверкой не установлено. Новая Rust host сборка, fork Codex, собственный protocol/runtime/sandbox в текущий план не входят.
3. Владелец может явно изменить объём V1 для ACCEPT-03, сохранив строгие требования в roadmap и честное ограничение GUI. До такого решения ни перенос 19.01, ни успешный ordinary чат не дают основания ослабить 03.

Сейчас результат передан оркестратору как точный разрыв, без серии одинаковых повторов и без новых требований к errno/canary. ACCEPT-02 продолжается независимо. Для завершения ACCEPT-03 по-прежнему нужны реализация подтверждённой границы, независимое ревью, общий реальный сценарий и финальные Terra/аудит на точной ревизии.
