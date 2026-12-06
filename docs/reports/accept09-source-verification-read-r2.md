# ACCEPT-09: шаг владельца перед проверочным чтением

Код исправления: `ee0a98a2450fc62215e934dd1bb6097d0c1c3237`. Исходный `1548ab3` получил SOURCE REQUEST_CHANGES: mixed availability скрывала необходимый вход владельца. Старый freeze сохранён.

Кнопка теперь учитывает needs_owner на операции и явный manualStep на операции или выбранном варианте. Доступный вариант без receipt и без owner-step по-прежнему открывает подготовку первого чтения. Дополнительная проверка в click handler не выдаёт callback при заблокированном owner-step. CoreApi/IPC, импорт и qualification не менялись.

Адресная VM-проба оригинального компонента — PASS: available option + operation needs_owner/login заблокированы и callback не вызван; prepared без receipt/manualStep доступен; consent/configure, option needs_owner, wrong access и missing callback закрыты. Сохранены прежние exact refs/qualified label/stale selection/dirty/save controls. Протокол — `D:/codex-evidence/accept09-sol-bootstrap-read-r2/bootstrap-r2.log`, программа — `bootstrap-r2.mjs`. Renderer TypeScript, scoped ESLint/Prettier, diff-check PASS. Это не actual GUI/02 run. Реальных эффектов нет, приёмка не повышена, нужен повторный SOURCE.
