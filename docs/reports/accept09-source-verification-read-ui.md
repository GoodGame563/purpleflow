# ACCEPT-09: первое проверочное чтение из GUI

Код: `1548ab3574667967c0e934bc3497cebf38ca0291`.

После выбора available read-option SourceOnboarding открывает подготовку проверочного чтения через прежний injected `onOpenRead(sourceRef,optionId)`. До первого proof готовая квалификация не требуется. Запуск существующего сценария 02 остаётся отдельным owner Start; callback сам не вызывает команду импорта, сеть, модель или qualification. Уже квалифицированное чтение сохраняет прежнюю подпись.

Неподходящий access, needs_owner/unavailable option, отсутствие выбора или callback оставляют кнопку недоступной. Пояснение описывает отдельный запуск и проверку результата. Другие операции, JobSearchApi/CoreApi/IPC и source state не менялись.

Scoped renderer TypeScript, ESLint/Prettier, diff-check PASS. Исполняемая VM-проба оригинального компонента: qualified и первый unqualified available read передали только точные refs в callback; при первом чтении source receipt остался null и state prepared, вызовов onCommand не было. Проверены wrong access, needs_owner, missing callback и прежние dirty/stale/write-receipt controls. Проба — `D:/codex-evidence/accept09-sol-bootstrap-read/bootstrap-probe.mjs`, вывод — `bootstrap-probe.log`. Это не actual GUI/02 run. Независимый SOURCE и production callback 05 ещё требуются, live-готовность и приёмка не заявляются.
