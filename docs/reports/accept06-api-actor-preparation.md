# ACCEPT-06: API actor без управления рабочим столом — подготовка

По заданию владельца/Root, база `2a0d17475fdb020b67c1939210ccfbc7ffad3801`. Контракт `D:/codex-evidence/accept06-no-computer-use-contract.md`, SHA256 `d17441a03be9dc5e609024e44f93daac49ddd8aa9f3f8ce6ea1940ee5850848e`. Это подготовленный оператор, не результат фактических Core/Native сценариев или GUI-приёмка. Общий код Core/App не меняется.

R2 исправляет четыре замечания формального SOURCE70dd (SHA `e6df6221c28989019e3e66c19e8a355b4b471331f6ff899625689d44ac5207ad`). R1 `70dd18c60e7cfeb8334bafae9e3ffe403d637632` сохраняется как отрицательное свидетельство. Последующее указание Root закрепляет **forward runtimePath +digest d89a**, обычный fork execPath остаётся backslash; это заменяет пару из старого внешнего контракта, а не изменяет продуктовый protocol.

R3 меняет только две точки control flow: после initial pending approve для unavailable/revoked выполняется graceful restart; существующий worker boot вызывает public core.recover. Реальный первый trial c2ba завершился STOP/CONTROL_TIMEOUT: `D:/CodexAcceptance/h6-api-6bbff8dd-6162-4e4d-baed-6789ff6b5015/evidence/result.json`, SHA `168883ed4b392cd3596b28ee51684f7b71ef9cb598edd702278c142826fe9f1b`. Unavailable49eb… сохранился pending с execute/effect/start=1 и status=0. Тест ждал status после initial pending без предусмотренного recovery entry: execute-success branch не назначает первый status, а recover восстанавливает bounded status timer. Что initial pending автоматически опрашивается Desktop, не доказано и PASS не присваивается. Уже полученные complete/Ask restart/deny/visualAsk и real accepted-crash→exact-stop→same-key status success сохраняются как частичное свидетельство; весь trial остаётся STOP. Тот профиль/endpoints не изменяются и не восстанавливаются, следующий trial только новый. Product/timer код не меняется.

Два Node-скрипта: coordinator создаёт один новый `D:/CodexAcceptance/h6-api-<uuid>` и только новый `H6/endpoints/api-<uuid>`; worker открывает настоящий public Core на `profile/data` с новым stock UUIDv4+LF в profile/background-profile-id. Проект создаётся public createProject(direction=code) и сохраняется в том же registry. Settings заранее выключают notify/sound/userConfig и onboarding/auth модальные окна; все CLI имеют отсутствующий путь, четыре runners завершают ошибкой любой вызов. В env нет ключей/личных настроек; Git identity явно synthetic `.invalid`, Git работает только в новом стенде. Автозапуск, чаты, модель, сеть и GUI не запускаются.

| Case | Проверяемый итог после предусмотренных рестартов | execute/effect/start/status |
|---|---|---|
| complete | Ask до/после graceful restart с тем же input/revision/modes, затем approve→succeeded и 3 события | 1/1/1/0 |
| denied | deny→denied | 0/0/0/0 |
| visual-ask | отдельный сохранённый Ask для UI | 0/0/0/0 |
| dropped | effect+3 persisted events+barrier при ещё активном execute → SIGKILL своего actor ChildProcess handle → exact verified stop → reopen/recover→succeeded | 1/1/1/1 |
| unavailable | actual pending→graceful restart/recover→одна status ошибка→unknown, бюджет сохраняется | 1/1/1/1 |
| no-status | pending, graceful restart/recover→unknown без status | 1/1/1/0 |
| revoked | actual pending→graceful restart/recover→законченный один status, public revoke по свежему epoch, restart→unknown с actual diagnostic | 1/1/1/1 |

Все решения читают свежие public key/seq. Retry/reconcile/новый submit для восстановления не используются. Preflight учитываются отдельно по API/endpoint calls. Перед следующими submit/act проверяются остаточные бюджеты известных ключей. После фактического завершения worker проверяются **все** endpoint logs/calls/ACK: только семь case keys и отдельный известный readiness preflight key, суммарно 5 execute/effect/start и 3 status, без поздних изменений относительно снимка перед close. Нулевые события не объявляются отсутствием эффекта. Revoke проверяется по exact connection/revision/epoch, revoked=true/trusted=false до/после restart и точному STATUS_ADAPTER_ACCESS.

При неожиданном исходе STOP и readonly failure-observations; без компенсации или повторения Native попытки. Worker после отрицательного close-ответа отключает IPC и выходит1. Coordinator ограничивает ожидание ответа/exit; при отказе или таймауте завершает только сохранённый собственный ChildProcess handle и ждёт observed exit. Повторный close/kill на том же handle исключён. workerClosed означает наблюдённые exits, но ошибка закрытия всегда оставляет STOP и запрещает UI handoff. Плановый SIGKILL в dropped-case сохраняется отдельно; PID из endpoint никогда не используется для kill.

Root явно разрешил readonly evidence **только нового** data/adapters/operations/<public UUID key>.json и local-stops для связи exact key/inputHash/project/profileId/nativeWriteRef/attempt/stop. Эти файлы не изменяются и не используются как полномочия или UI DTO. Public rows/events остаются источником состояний. NativeRef сохраняется там, где он реально опубликован в durable attempt; для методов без сохранённого NativeRef стоит null, а реальные Node PIDs/методы/UTC остаются в независимых endpoint calls. Helper PID не выдумывается. Неподтверждённый exact stop блокирует reopen/status и оставляет STOP.

## Runtime pins и запуск

Root закрепил runtime `D:/CodexAcceptance/h06-api-hidden-build-220ad98/product`, revision `220ad98a2572d930902a478d1299c98727f7db1f`, artifacts SHA `9438495951c0b44df2ce607916b6429d080b18e866e847adca8647d876acd1e7`, seal SHA `a947b45574082fb522a1df619a5fead4813605cb50709cff20ee7357ea4ebe22`. Сборка не повторяется. Старый sealed9c разрешён только для source contracts/non-Core preflight; coordinator запрещает --run на его revision. Внешний reviewed pins JSON имеет поля:

```json
{"version":1,"product":"D:/CodexAcceptance/<qualified-build>/product","revision":"<40 hex>","artifactsSha256":"<64 hex>","sealSha256":"<64 hex>","coordinatorSha256":"<64 hex>","workerSha256":"<64 hex>"}
```

Проверяются весь compiled core/dist по qualified artifacts.json, handoff seal, точные bytes обоих скриптов и:

- inspect/register runtimePath: `C:/Users/radio/.codex/tools/node-v22.23.5-win-x64/node.exe`; fork execPath: `C:\Users\radio\.codex\tools\node-v22.23.5-win-x64\node.exe`. Одинаковые bytes SHA `247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a`;
- ProcessOwner AE767BA57D330CB74179DC4D74DEBBDB44ADE824DA753D4BDDA0C7BC23B6D114;
- Git SHA `055d45062709673dae69f5de1e46b8279aa77a5807c07171d70aa54f9c8cb0d3`;
- внешний recovery-control-v1.0.1: GUI digest `d89a2f1137eca794dbeb920b34127045f9acac975b1247c79707aa29655610a6`; manifest `18e01bf9c4a95a9845bea431b28e937f75301399e388bd3c96327f6b583b7fa8`, adapter `e14ba709de24f487827e19af8904551bf919cd9a896358105cd252da3488b0c9`, endpoint module `3d48f1502e9dae55202a8c886c26cf6f2588c970c571bcbe8f8d6caf8fa79ae5`.

Команда подготовки: pinned Node `scripts/qa/accept06-api-coordinator.mjs --preflight <absolute reviewed pins.json>`. Фактический запуск: тот же Node `scripts/qa/accept06-api-coordinator.mjs --run <absolute reviewed pins.json>` **только после отдельного Root review/GO**. Прямой worker без owned IPC отказывается открывать Core. Обычный Node без preload/TSX/platform override/fake transport. Каждый --run создаёт новый стенд; после STOP оператор не повторять без нового явного решения Root.

## Handoff UI

Согласован с автором отдельного accept06-ui.mjs: evidence/handoff.json version1 содержит state, workerClosed (observed exits всех owned worker handles), profileRoot/dataDir/profileId/buildRoot/repo, public project members, pins/processes/actorChecks, пути+SHA plain public-rows.json и public-connections.json. cases — массив `{id,key,state,code,externalId,operation,revision,events,requiredText:[],forbiddenText:[]}` из фактических public rows после backend assertions. Event IDs сохраняются для корреляции, UI обязан показывать kind/time/externalId, а не private IDs. UI допускается отдельным actor только после PASS+workerClosed+совпадения pins/hashes. Здесь нет UI действий, подмены IPC или чтения старого live H6 профиля/endpoints.

Проверки подготовки: Node --check, scoped ESLint/Prettier, diff-check, non-Core preflight и шесть pure regression controls (worker close refusal, owned handle exit/timeout, exact revoke, whole endpoint closure, runtime spelling). RED:6 failures на R1; GREEN:6 PASS на R2, без реальных процессов/worker/Core/Native. Они не означают Native/GUI PASS. Фактических Core/Native/profile/endpoint/model/network запусков при подготовке **0**; следующий шаг — независимый SOURCE R2 и Root review/GO.

R3 ограничен двумя restart, syntax/diff и non-Core preflight новых pins. Дополнительный source-ordering test исключён из итоговой дельты по указанию Root; фактическое восстановление проверит следующий trial. R3 actual trial автором не выполнялся; требуется адресный SOURCE дельты и отдельный Root GO на новый стенд.
