# ACCEPT-09: внутреннее чтение источников для 05

Отдельное дополнение после freeze `04dbe81`, по согласованному запросу исполнителя 05: `JobSearchService.listCurrentJobSources(projectId)` и `getJobSourceRecord(projectId, exactRef)`. Это trusted DI методы класса; JobSearchApi/CoreApi/IPC остаются прежними. Второй реестр не создаётся.

Первый метод возвращает только последние закрытые source records, второй — точную сохранённую версию либо null для неизвестной/исторической prepared-ссылки. Новый запуск должен дополнительно совпадать с current refs. Полный owner view, профиль, CV, analyses, callbacks источников/адаптеров/модели не вызываются и не возвращаются. Привязка Core к этому чтению не вызывает рекурсивно apps.view/source.projectView.

Project ACL проверяется до и после чтения. После асинхронной проверки дополнительно сравнивается текущий source snapshot: смена источников возвращает stale, а не старый current record. Результат закрыт валидатором и заморожен, включая массив операций. Историческая точная версия остаётся читаемой после появления новой версии; устаревшая ссылка сама не подтверждает право.

Scoped тест `job-search-source-host.test.ts` — 1/1 PASS: current/exact/missing/project separation, закрытые поля, immutable snapshot, отказы доступа до возврата, изменение current source во время ACL и ноль вызовов view/model/adapter/task ports. Core source/test TypeScript, scoped ESLint/Prettier, diff-check PASS. Все данные синтетические на D:, никаких внешних эффектов. Требуется независимое source review этого малого дополнения и последующая production injection 05; квалификация и реестр приёмки этим не изменены.
