# ACCEPT-09: форма и черновик проверочного чтения

Код: `5a7c4e330c4178367744b060217b792bc308cfa8`. Согласовано с 05: public `prepareSourceRead` проходит через прежние два метода JobSearchApi. `JobSearchDependencies.sourceRead: JobSourceReadPort` — trusted injection; общий bridge и GUI-панель принадлежат 05. Новые model/service файлы не меняют CoreApi/IPC, Harness engine, расписания или схему данных.

Команда принимает только exact source ref, optionId и optional JSON открытых фильтров. Перед получением формы проверяются expectedRevision, текущая версия источника и выбранная операция чтения. Первое чтение не требует ещё не полученного receipt. Запись/отклик не проходит этот путь. При отсутствии порта действие явно недоступно.

Сначала trusted port возвращает закрытую публичную ValueSchema. При supplied input она запрашивается заново, затем существующий schema validator допускает только объявленные поля. Cursor, firstPageOfPass, proof, claim и prototype-ключи не принимаются ни в форме, ни во вводе; JSON ограничен глубиной и размером. После проверки host строит только черновик существующего HarnessGraph. Код повторно проверяет ACL и точную ревизию после каждого await, валидирует граф существующим validateHarnessWorkflow и не публикует результат устаревшей формы. Host ошибки дают безопасный unavailable без исходных диагностик.

Ни форма, ни черновик не сохраняют binding/расписание, не выдают grant, не запускают engine/адаптер/модель и не импортируют страницу. В 05 остаются проверка actual package/policy/pins, очистка публичной схемы и сборка графа по текущему соединению. Его common панель использует SchemaForm; Save binding и Preview/Grant/Start остаются отдельными явными действиями, JobSearchScreen остаётся mounted с черновиками.

Проверки `job-search-source-read.test.ts` — 8/8 PASS: первый schema/draft без receipt и без изменения SQLite, отсутствующие port/selection, закрытые поля и raw context, безопасные ошибки/невалидный ответ, смена source version и отзыв доступа отдельно во время schema и draft await. Все данные синтетические на D:, provider/network/model/engine не вызывались. Вывод: `D:/codex-evidence/accept09-sol-source-read/tests.log`. Core source/test TypeScript, scoped ESLint/Prettier и diff-check PASS. Неизменные миграционные/GUI/full baseline проверки повторно не запускались. Независимый SOURCE и совместная GUI-приёмка ещё требуются; live-готовность и accepted не заявлены.

## Дополнительная граница публикации

После первоначального freeze выполнена отрицательная авторская проба: вложенные microtask ставят настоящий SQLite CAS после чтения ревизии в async helper, но перед возвратом ответа внешнему обработчику. На `5a7c4e3` проба получила устаревшую форму вместо conflict; результат сохранён в `D:/codex-evidence/accept09-sol-source-read/microtask-before.log`.

Отдельный код `26a2d8c9debabda382eb52873101fc8e34e54d65` добавляет синхронные проверки current revision/selection перед host call и после возврата каждого helper, а также финальную проверку ревизии непосредственно в JobSearchService перед публикацией. Схема и draft в указанном промежутке теперь дают conflict. Полный узкий набор — 10/10 PASS, TypeScript source/test и scoped ESLint/Prettier/diff-check PASS. Вывод `microtask-after.log` в том же каталоге. Исходный freeze и отрицательная история сохранены; независимое SOURCE должно оценивать новый endpoint с этой дельтой.
