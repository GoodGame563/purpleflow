# ACCEPT-17 Production Repair Stitch Implementation Plan

> Применять согласованные роли Sol/Astra/Terra и владение файлами. Root принял независимый контракт; этот коммит сохраняет план, а не включает production-ремонт.

**Цель:** проверенная новая версия применяется после контрольного чтения; доказанно неуспешная версия не заменяет работающую. При неизвестном результате повторный execute не выдаётся.

**Основа:** existing ProgramAdapters, AdapterService/AdapterJournal, FileRepairTrust и SiteRepairIncidents. Единственный активный pin и квитанции — в AdapterConnectionStore; метаданные версий неизменяемы. Новых runtime, supervisor, очереди, журнала и зависимостей нет.

**Спецификация:** [program-adapters.md](../../specs/program-adapters.md), [website-automation-builder.md](../../specs/website-automation-builder.md), D-13/D-15/D-24. Точный принятый контракт: D:/codex-evidence/accept17-production-host-contract-review-ef75c57/contract.md, SHA256 `0B9D87D2BBAE386D06EA865C0981FFB0683F36D75F68FB46F5A40165C39EC22E`.

## База и подтверждения

База `ef75c57f0d86bb69c6b80dad9d82b595147a1cba` сохраняет Native budget R2 и passed continuation `ba8e863`. Его SOURCE: D:/codex-evidence/accept17-continuation-review-ba8e863/source-review.md, SHA256 `8B682345F00011729BAAD8E0E38711B5FA11230563A69DA4C36327416EC536B0`. Подтверждены exact RepairRef/probeId, CAS до эффекта, потеря ACK, reopen, отказ чужим входам/эпохам, cache-only восстановление и миграции старых копий без потери истории. Production-host по умолчанию unavailable; это не готовность ACCEPT-17.

На этой базе ProgramAdapters.metadata читает один registrations/<connectionId>.json. FileRepairTrust.activate переключает pin на candidate до пробы: старый singleton больше не совпадает, а его перезапись сломала бы rollback. Готовые repairPending/repairBase/status-only gates в AdapterService пока не подключены фасадом. readIntentQuiescence не содержит всех полей точного read proof; Native WRITE proof для этого не подходит. Production verifier/currentEpoch/commitAuthority ещё не составлены.

## Первый собственный лист Sol17 — точное выданное наблюдение

Файлы: `core/src/sites/automation-repair-incidents.ts`, `core/src/model/site-automation-repair.ts`, адресные проверки в `core/src/site-automation-repair-incidents.test.ts`.

```ts
export type SiteAssignedRepairObservation = Readonly<{
  eventKey: string;
  observation: SiteDriftObservation;
}>;
readAssignedObservation(
  projectId: string,
  cycleRef: SiteRepairCycleRef,
): SiteAssignedRepairObservation | null;
```

- [ ] Сначала отрицательная проверка отсутствующего метода, затем A → выдача cycle1 → новое B → getter по прежнему requestKey возвращает A; reopen сохраняет A. До назначения getter возвращает null.
- [ ] В одном существующем SQLite snapshot выбрать exact project/incident/cycle/requestKey и cycle.event_key. Переиспользовать проверку incident/event/claim: project, automation, connection, operation, base, briefRevision, authorityHash и evidenceRef. incident.current и крайний элемент history не являются выданным наблюдением.
- [ ] Чужой project/incident/requestKey, неверная область события и испорченная связь не возвращают наблюдение; отсутствие цикла даёт null. ACL проверяется до чтения и публикации. Результат собственный, неизменяемый; чтение не записывает данные и не пересчитывает checkpoint bindingHash.
- [ ] Адресные A/B, foreign scope/ref/cycle, corrupt event и reopen проверки; Core production/test types, scoped lint/format/diff-check. Логический коммит, freeze и SOURCE CoreReview Astra до переноса.

Это DTO закрывает один реальный вход production-host: точный eventKey и сохранённая ошибка именно выданного исполнения. Он не разрешает запуск, активацию или новый цикл.

## Следующий совместный стык — Sol05 после H11 retarget

Sol05 единственный меняет services/program-adapters.ts, adapters/service.ts, необходимую readonly проекцию существующего safe parser в adapters/repair-trust.ts и общую композицию. Sol17 не правит эти файлы параллельно.

1. Сохранить метаданные каждой проверенной версии до смены head; выбирать по всем пяти полям pin и действительным установленным байтам. Legacy singleton пригоден только для совпавшего исходного pin. Невыбранные данные после сбоя инертны; второго head-файла нет. При probing обычные dispatch/list/view не показывают кандидата активным. Status возможен только для точной старой выданной операции и сохранившихся прав; execute закрыт.
2. Единственный winner probe-ready → probe-issued получает текущие pending receipt/target и выданный eventKey. Host выводит точный ожидаемый call/input и критерий ответа из этой записи. Если восстановить вход или проверить результат нельзя, held.
3. Контекст host-only: source=schedule, отдельный principalId с versioned SHA256 канонического project/cycle/requestKey/eventKey, bindingHash/boundsHash, full RepairRef, receiptId/probeId, probing connection/trust epochs, account/destination и exact call/inputHash. Фаза и изменяемая ревизия checkpoint исключаются. Intent равен saved probeId. Хеш связывает свидетельства; право даёт только живой приватный мандат с повторной проверкой у dispatch. Публичный API не принимает внутренний principal. Новых journal-полей/job controlProbe для этого не требуется.
4. Выдать только обязательный preflight и один execute выбранной read-операции через существующий AdapterService, без автоматического/ручного retry либо reconcile, приводящего к новому execute. schedule canResume=false уже есть. Чужой метод, запись и обычный вызов кандидата закрыты.
5. Только владеющий AdapterService читает свой журнал. Закрытый readonly порт не содержит submit/reconcile/execute:

```ts
readRecordedProbe(checkpoint, receipt): Promise<
  { state: 'held' } |
  { state: 'recorded'; journalKey: string; seq: number; result: RepairProbeResult }
>;
```

Порт получает checkpoint/receipt из доверенных хранилищ и сам восстанавливает expected binding. Требует единственную exact ctx/intent/call/input/inputHash запись, digest/config/policyEpoch, destination/capability/package/read, один выданный завершённый execute, отсутствие active/unverified/pending retry. `passed`/`failed` выводит закрытое правило конкретной проверяемой операции. Preflight, транспортный failed/succeeded, quiet и произвольный текст кандидата сами результата не доказывают. Raw/secret остаются внутри Core.

## Завершение без второго обращения

Живой wrapper выдаёт read вне project-lock. После terminal journal и при доказанном завершении владельца финализатор и recovery берут existing members.withProjectAuthority, снова сверяют exact proof/target/права/физический member **до** FileRepairTrust.finish. Его verifier получает только readonly порт и ещё раз сверяет actual target. Обычный missing/pending/unknown обрабатывается до finish: recovery → held, живой wrapper → исходная актуальная probing receipt. Исключение из verifier.probe блокирует receipt, поэтому оно не заменяет обычное ожидание.

Для всех CAS grant/activate/finish нужен тот же commitAuthority и владение учитываемыми project/connection/secret-reference/policy epochs до синхронного CAS. Использовать текущий project lock и единственного владельца подключения/указателей на неизменяемые секреты; не брать lock повторно в currentEpoch. При внешнем легитимном writer, которого эта область не охватывает, unavailable. Ожидаемые внутренние pin/revision/connection.epoch изменения активации не должны сами отзывать мандат; probe target проверяется по своим точным эпохам. Новый механизм изоляции не строить.

## Отрицательные исходы и gate

- A выдали, потом B: выбран A с исходным input. Чужие project/account/operation/pin/requestKey — ноль вызовов.
- Live + resume + retry/reconcile не увеличивают execute; отзыв после preflight даёт ноль execute.
- Сбой до записи, после preflight и во время execute без terminal proof → held. После terminal journal либо commit до ACK → тот же receipt и единственный execute после reopen.
- Другие input/hash/ctx/policy/pin, status без execute, два совпадения, незавершённость и неподтверждённая остановка → ни active, ни rollback.
- Доказанный положительный business result → candidate head; доказанный отрицательный → base при действующих правах. Revoked права не восстанавливать. Курсоры, исходные journal keys и байты старой версии сохраняются.

Проверить реальным локальным установленным адаптером и штатным журналом; не fake RunPort/boolean proof и не живым hh.ru. Полная динамическая repair-задача и actual candidate checks/review/audit ещё требуют отдельной проводки существующего engine: нынешний create-only terminal/Git SHA/bundleHash не дают этого доверия. До неё автоматическая активация unavailable. GUI владельца/мандата, Terra и свежий аудит всего 17 остаются отдельным завершением этапа. Общая сборка только на объединённом кандидате по процедуре Root; в подготовке плана не запускается.
