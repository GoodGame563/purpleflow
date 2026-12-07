# ACCEPT-04: интеграция инструкции → вопрос → ответ → эффект

06.12.2026. Пакет поверх source-qualified сервиса `4db828a` и GUI исправления `1d28d5e`. Это source freeze для независимого ревью, не приёмка целого ACCEPT-04. Реестр приёмки не изменён.

## Контракт

Harness строит action из фактических stage/execution/attempt, request, command, JSON arguments, isolation/timeout либо текущих model/effort/access/tools/skills. Используется сохранённый приватный snapshot попытки. Program и no-doc/formally-complete пути не вызывают semantic checker. Неразмеченная проза/неизвестный факт программы дают видимую недоступность; таймер не запускает LLM, чтобы их интерпретировать.

Содержательная проверка агентного этапа использует существующий `k.codex`, runtime model/effort, read-only и userConfig=false. На сетевую границу попадают только собственный stage/action/order, активные документы этого этапа, их версии/правила и хеши. Whole snapshot, неактивные и чужие этапные документы и полный plan не отправляются. Результат требует session + успешный completed terminal; затем приватный сервис проверяет цитаты и сохраняет bound receipt. Невалидный JSON, отсутствие terminal и недоступность остаются отказом. Свободный текст unavailable-причины модели не публикуется в run DTO; SyntaxError не раскрывает фрагмент приватного ответа.

Перед передачей проверяются явные owner-аннотированные факты области `instruction-analysis`: target=codex, transport=model и точный список документов. Противоречие/неизвестный факт создают отдельный вопрос до checker; его ответ не разрешает саму операцию. Это ограниченная формальная проверка, не универсальный DLP для произвольного свободного текста. Инициирование checker дополнительно сериализовано с обновлениями прав через существующий ProjectMembers.withProjectAuthority; `{promise}` возвращается сразу после запуска, ожидание модели происходит вне lock. Снова проверяются версии, выбранный физический участник, grant, cwd и stop/current.

На границе фактического эффекта используется существующий guarded/consumed. Program trust и claim проверяются заново; обычный Codex сохраняет собственную проверку assignment/ACL и lease. Разовый ответ не меняет документы или права. В графе независимая разрешённая ветвь может завершаться, пока зависимая ждёт. Scheduled page action дополнительно связывается с page/cursor; каждый эффект расходуется отдельно.

Owner API ответа проверяет выбранный physical project, run/cycle/execution, сохранённый вопрос, фактическое действие/хеши и ревизию. Ответ, уже записанный до сбоя сохранения run transition, можно безопасно продолжить из того же ожидания; consumed всё равно не допускает повтор эффекта. Другой ответ/параметры/завершённое выполнение не переиспользуют решение.

GUI показывает поручение, цитату, источник/версию, причину, область и историю ответа. Два пути — «Разрешить разово» и «Соблюсти правило»; для восстановленного решения есть явное продолжение. Кнопки привязаны к выбранному подтверждённому прогону и revision. Ошибки ответа не исчезают при автоматическом чтении контекста. Статус ожидания инструкции не обозначается как ожидание внешнего отчёта. Смысл requested tools/skills D-19 сохранён.

## Точечные свидетельства

Все модельные ответы ниже — синтетические callbacks, не живой Codex. Git и локальные Node marker процессы настоящие. TEMP/кэши/worktree на D:. Проверки уже пройденных сценариев после возобновления не повторялись.

| Проверка | Результат и артефакт |
| --- | --- |
| Local marker: ожидание и restart, один эффект после ответа, новая версия только в новом run, wrong project/execution/revision, follow-rule и revoked command trust, независимая ветвь + join, disclosure до checker и revoked executor ACL, durable-answer/run-transition gap | 5/5 PASS, `D:/CodexTemp/accept04-gate-integration-final.log`. Это свидетельство перед последней узкой ACL initiation-добавкой; эти неизменные проверки переиспользуются. |
| DTO checker: нет disabled/other-stage/whole-plan canary, terminal/session/JSON/citation negatives и запрет до dispatch | 1/1 PASS, `D:/CodexTemp/accept04-checker-dto.log`, также до последней ACL initiation-добавки. |
| Новая финальная дельта ACL initiation: отозванный после upstream authorization grant не доходит до callback под текущим authority lock | 1/1 PASS, `D:/CodexTemp/accept04-checker-acl-initiation.log`; ноль вызовов модели. |
| Existing frozen-runner/real Git case после подключения checker | 1/1 PASS, `D:/CodexTemp/accept04-runner-with-check-r2.log`; один synthetic check и один synthetic executor. Первый FAIL `.log` сохранён: в тестовый private port не был передан checker; fixture исправлена, production gate не ослаблялся. |
| Scheduled owned graph 3+2 страниц через новый instruction port | 1/1 PASS, `D:/CodexTemp/accept04-background-no-model.log`; synthetic owner receipts, ноль analyzer, без native helper/Python. Это не новый живой timer witness. |
| GUI editor handlers | `D:/CodexTemp/accept04-gui-gate-state.log`: cancel invalid draft → select и прежние refresh/conflict/race/history cases PASS. |
| GUI question handlers | `D:/CodexTemp/accept04-question-handlers.log`: 4 PASS — точные IDs/revision, запрет unconfirmed selection, сохранение answer error, отдельная disclosure purpose. |

Core test TypeScript, renderer TypeScript, scoped ESLint/Prettier и diff-check — PASS. TypeScript narrowing после введения dispatch closure исправлен сохранением runtime в локальной константе. Последняя проверка типов включает новый ACL regression. Повторный baseline/full check, build, installer packaging, GUI, native owner и реальные модели не запускались.

## Осталось до приёмки

Независимое source review этого freeze; необходимые whole-04 check/build; затем Terra на собранном GUI и отдельный финальный аудит Astra. Сквозной GUI сценарий должен включить документы/preview, запуск, вопрос/ответ, историю и построение/исполнение условного параллельного графа видимыми элементами. Существующий .10 и старые положительные/отрицательные результаты сохраняются. Живой малый Codex контроль — только по отдельному ROOT GO. Строгие lists/sandbox/runtime этапа 19 не реализуются, 05/09 этим пакетом не начаты.

## Source correction: scoped owner answer in actor input

Независимое source R1 c769 сохранено: `D:/CodexTemp/accept04-astra-integration-c769c83/source-review.md`, SHA256 `4000C1673224F493CD52411F831816ECA4A3671D1715617129253A1389DC5C1E`. Вердикт REQUEST_CHANGES не переписан.

Первое исправление: агент получает frozen effectiveText плюс отдельный scoped контекст подтверждённых owner exceptions для точно совпадающих snapshot/attempt/stage/action/scope/effect/order/plan. Контекст содержит цитаты, ID/версии документов и question ID. Disclosure-решения и другие действия исключены; постоянный snapshot и ACL не изменены. Программные command/args не меняются.

Новый named real-Git/synthetic-callback контроль `agent receives the exact scoped owner exception…`: 1/1 PASS, `D:/CodexTemp/accept04-owner-exception-input.log`. В actual systemPrompt есть owner answer для правильного action, snapshot и document version остались прежними, другой executionId получает только frozenText. Один synthetic checker и один synthetic executor; native/model/GUI не запускались. Scoped core test types/lint/format/diff-check PASS. Остальные finding R1 остаются в работе.

## Source correction: scheduled answer public DTO

Фоновый ответ возвращается через существующий publicBackgroundRun, как get/list: закрытые backgroundProgram/commands/wire/receipt и page output не проходят в GUI, измеренная backgroundSummary сохраняется. Приватный run journal не меняется этой проекцией.

Новый public-facade regression после первой страницы и до ответа второй: 1/1 PASS, `D:/CodexTemp/accept04-scheduled-answer-dto.log`. Настоящие Harness/InstructionService/Git/SQLite, инертный synthetic owner; после ответа две страницы имеют по одному эффекту, private journal содержит исходный canary, ответ API — нет. Ноль analyzer calls, без native/Python/model/GUI. Scoped core test types/lint/format/diff-check PASS. Lifecycle ожидания scheduler исправляется отдельно.

## Source correction: unrelated registry revision during a check

Controller больше не держит глобальную ревизию реестра через await модели. После результата заново проверяются текущие authority/run, exact action, snapshot/order/plan/effect; уже появившиеся receipt/question/answer/consume сохраняют приоритет. Только отсутствие решения для того же неизменного действия позволяет синхронно записать новую receipt по актуальной ревизии. Store CAS и отказ от повторной записи receipt не ослаблены.

Новый named контроль с двумя subcases: 3/3 node:test PASS (группа + 2 cases), `D:/CodexTemp/accept04-checker-revision-rebase.log`. Изменение документа другого stage во время одного synthetic check даёт один actor и PASS; отзыв grant во время того же ожидания даёт BLOCKED и ноль actor. Несвязанная новая запись не попадает в frozen snapshot. Scoped core test types/lint/format/diff-check PASS. Старые owner-once input проверки не повторялись.

## Source correction: joint program instruction gate

Joint program теперь получает check до выделения/закрытия read leases и guarded перед durable issue под существующим withJointAuthority. Действие включает exact joint key и pins. Во время вопроса сохраняется prepared-кандидат без dispatch; чтение этого ожидания перепроверяет producers/candidate без выдачи lease. После owner allow тот же checkExecutionId повторно проверяется и только затем выделяются и закрываются read leases. Существующий запрет повторной выдачи sealed execution не ослаблен.

Новый meaningful joint test: 1/1 PASS, `D:/CodexTemp/accept04-joint-instruction-r3.log`. Синтетическая producer provenance, настоящие Git/worktrees и Node program, читающий оба candidate lease: waiting → answer → те же pins/key → ровно один marker, повтор ответа rejected, новый decline без эффекта. Первые r1/r2 FAIL сохранены: повторная allocate уже sealed check; исправлено перемещением instruction check до allocation, а не разрешением повторной выдачи. Scoped core test types/lint/format/diff-check PASS. Native/модели/GUI не запускались; прежние source-qualified участки не повторялись.

## Source correction: scheduled owner wait and claim completion

Graph aggregate now preserves an instruction waiting row as waiting. The existing background watcher is reattached to the exact durable active claim after the public owner answer and on ticks; it observes completion rather than creating another run. A pending re-observation handles an answer arriving while the previous watcher exits. Ordinary programs with no command issued can decline without an invented native StopRef; imported empty passes remain a separate narrowly scoped correction.

New real public-runtime lifecycle: 1/1 PASS, `D:/CodexTemp/accept04-schedule-owner-lifecycle.log`. Real Orchestrator/Harness/InstructionService/Git/SQLite, synthetic owned receipt: ticks preserve the original waiting claim with zero effects, answer executes once and finishes that claim, the next due slot starts one new waiting claim, and its ordinary unissued decline finishes without UnknownLocalCommand. Zero model/native/GUI calls. Core test TypeScript and scoped ESLint/Prettier/diff-check PASS. Previously qualified owner input/DTO/revision cases were reused without rerunning.

## Source correction: first imported-page refusal before command issue

A separate internal `abandonUnissuedPass` capability reuses the existing abandonment transaction and fencing. Under the existing graph lock its synchronous callback re-reads the exact persisted claim/cycle/execution/pass, waiting question, zero commands, between phase, first page, and absence of issue/unknown owner. The transaction verifies the current generation, pass/head/current pointer, non-job binding, unfinished import and absence of any page receipt. It records an explicit `{ "unissued": true }` proof discriminator in the existing journal JSON field and releases only the current pointer. It does not create a StopRef, roll back a cursor/ledger, or relax the owned-stop path for any actual command. Journal reopen validates this proof only when there are no committed pages.

New actual Harness/Git/SQLite first-page decline test: 1/1 PASS, `D:/CodexTemp/accept04-unissued-import-r1.log`. Issued and unknown mutations cannot answer or release the pass; the genuine zero-command decline is safe to finish; late open/commit and answer attempts are rejected; reopen/recovery stays paused with zero effects and analyzer calls. New journal negative/retention probe plus the three existing tests of the changed abandonment path: 4/4 PASS, `D:/CodexTemp/accept04-unissued-journal.log`. False proof and committed prefix cannot use unissued cancellation; normal owned-stop proof still works; nonzero cursor, records and receipt remain unchanged; late pass writes fail. Core test TypeScript and scoped ESLint/Prettier/diff-check PASS. No model/native/GUI/full build was run.

## Unissued correction R2: recover the recorded release across generation adoption

Independent c2 R1 REQUEST_CHANGES is preserved: `D:/CodexTemp/accept04-astra-c2/source-review.md`, SHA256 `1A4D75DF08B8CC8822A94DC881442F9AA0DE5E54C2BB0D03BDA602A572396DE3`. It identified a lost graph-checkpoint recovery and ordinary stop regression; prior scoped PASS remains evidence for unchanged sections.

For an already recorded unissued release, the journal validates the immutable binding and owner against that release's original generation before applying current-generation requirements for a new release. The current active claim, exact pass/head/cursor, no current pointer, zero receipts and synchronous graph proof remain mandatory. Recovery returns the same outcome without another insertion, release, generation rewrite or cursor change. The owned StopRef path remains unchanged.

New crash/reopen/adopt/repeat control: 1/1 PASS, `D:/CodexTemp/accept04-unissued-recovery-r3.log`. It restores the prior waiting JSON after durable follow-rule + SQL release, adopts a new claim generation, confirms the recorded refusal, preserves exact abandonment row/cursor, rejects stale generation and repeated answer, and reopens/reconciles safely with effects0/models0. The earlier r2 log preserved the same behavioral assertions but failed fixture cleanup because the extra SQLite connection was closed after fixture deletion; the test now closes it in finally. Existing issued/unknown/late-write negative test also PASS in r2. Core test TypeScript and scoped lint passed before that cleanup-only adjustment; final scoped checks follow with the ordinary-stop correction. No GUI/native/model/build was run.

## Unissued correction R2: durable ordinary stop before release

Ordinary stop saves its stop/skipped JSON before releasing any zero-command import pass under the same graph lock. Its transactional callback verifies that exact durable stopped execution and unchanged command metadata; current SQL claim checks remain authoritative. Recovery may reconcile that durable stop across generation adoption while leaving the old pass proof generation intact. Issued/unknown rows do not enter this path, and actual-command StopRef handling remains unchanged. This ordering also closes both stop crash windows instead of allowing an interrupted stop to resurrect a pending question.

New focused stop probe: 2/2 PASS, `D:/CodexTemp/accept04-unissued-stop-r3.log`. It checks ordinary first-page stop, persisted issued/unknown flags not releasing the pass, repeat stop without another release, refusal of a later owner allow, and reopen/recovery after release but before final graph checkpoint. A separate injected interruption before SQL release preserves durable stop and recovers paused/safe with zero effects. The modified shared callback's generation recovery test was rerun once: 1/1 PASS, `D:/CodexTemp/accept04-unissued-recovery-final.log`. Final core test TypeScript, scoped ESLint/Prettier and diff-check PASS. Owner input, DTO, unrelated revision, joint and ordinary scheduler qualified tests were not repeated; no GUI/native/model/full check/build was run.

## Unissued correction R3: historical acknowledgement after stream handoff

Independent R2 REQUEST_CHANGES is preserved: `D:/CodexTemp/accept04-astra-import-r2/source-review.md`, SHA256 `BCFA0623F70A3A82EA79D296CB91285F470945CBB6616996CB3DEC10A7F22A78`. It confirmed the stop correction and found that an old refusal checkpoint still depended on the stream's current head/cursor.

A separate internal read-only `acknowledgeUnissuedPass` now validates the exact historical run/execution/pass, original binding/owner generation, explicit unissued proof, recorded historical cursor, zero page receipts, non-job binding, current active claim and unchanged persisted graph proof. It neither reads today's head/current pointer/cursor nor writes journal state. Only absence of a historical outcome proceeds to the existing strict live abandonment. Its generation/head/current-pass rules are preserved. The graph's proof callback is extracted unchanged, so normal stop and existing authority checks keep their scope.

New same-stream takeover probe: 1/1 PASS, `D:/CodexTemp/accept04-historical-ack-r1.log`. After follow-rule/release and loss of JSON, another schedule opens the same stream under a different claim. The old graph now reaches safeToFinish while the new current pass/head/cursor/import rows/receipts/releases remain exactly unchanged. Repeating the recovered checkpoint after that next import completes preserves cursor `2`, its record and receipt. Stale claim, wrong pass, wrong owner, false proof, strict live abandonment on the old pass and repeated owner answer are negative controls. Effects0/analyzer0. Core test TypeScript and scoped ESLint/Prettier/diff-check PASS. Stop P1 and other qualified owner/DTO/revision/joint/scheduler tests were not repeated. No GUI/native/model/full check/build was run by this correction; Root's successful exact-4bd build receipt remains a historical build receipt, not qualification of this new candidate.
