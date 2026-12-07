# ACCEPT-09: исправления интеграции площадок R2

Код исправлений: `2cbc83b5d9337c278f6c7082469d45cd7d71dbac`.

Исправлен кандидат `04dbe81`, SOURCE R1 REQUEST_CHANGES. Отчёт независимого ревью: `D:/codex-evidence/accept09-source-workspace-integration-04dbe81/source-review.md`, SHA256 `19d813c92005225241fd46834c155688d2b87de6fd9c6023f4f1d30063650417`. История исходного freeze и обоих замечаний сохранена.

- **SW-1, P2.** Поздний unknown от старой reservation не заменяет более новое наблюдение с установленной задачей. Сохраняются kind/ID/SHA и состояние подтверждённой задачи. При последующей недоступности host ссылка остаётся в текущей карточке. Новых task keys и host starts не появляется. Текущее отсутствие ответа по уже известной задаче по-прежнему может отображаться как unknown с сохранённой ссылкой.
- **SW-2, P1.** Перед возвратом полного GET после финальной ACL-проверки сравнивается текущий sourceWorkspace с тем, на котором строилась проекция. Новая версия или ссылка подтверждения приводит к `JobSourceWorkspaceError(stale)`, а не публикации устаревшего proof. Несвязанный новый профиль не меняет source snapshot: старый согласованный GET с собственной revision остаётся допустимым, а действующий control receipt сохраняется. Повтор того же receipt ID с другим контуром/evidence в последовательном GET остаётся unavailable согласно принятому leaf R2.

Адресные проверки: **13/13 PASS** (12 source command/CAS/GET и 1 ранее принятый host getter). Три новые регрессии воспроизводят потерянный ответ после ready lookup, конфликтующий receipt во время GET и несвязанную правку профиля. Core source/test TypeScript, scoped ESLint/Prettier, diff-check PASS. Независимая `boundary-probe.mjs` адаптирована только к ожидаемому stale GET: обе прежние гонки, stale select и отзыв ACL прошли. Протоколы — `D:/codex-evidence/accept09-sol-source-r2/`.

Миграция 6→7, backup/restore/rollback, legacy-проекции, сохранность данных и renderer из исходной независимой проверки переиспользованы: эти механизмы не менялись. Полные проверки, GUI, модели и внешние вызовы не запускались. Getter `ee1077f` на `53af01e` имеет отдельный SOURCE PASS: `D:/codex-evidence/accept09-source-host-getters-53af01e/source-review.md`, SHA256 `f654f93b019cbea4ed2cf63bb0760a5112a78e3d54447c1ece48084592bb535b`.

Повторное SOURCE интеграции ещё требуется. Production qualification, sync admission и durable one-shot handoff 05 — отдельный следующий контракт; существующие методы просмотра не выдают такое подтверждение. Реестр приёмки не повышен, реальных отправок не было.
