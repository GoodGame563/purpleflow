# ACCEPT-01 B1 — выдача рабочей копии существующему этапу agent/executor

База 4c6038660f0f51543c91570d61c065a50fa8e094, дерево 5e1634a9d1f37a994fbd8861fa1e7e9bb2a51e10. Этот инкремент подводит существующий продуктовый маршрут к границе запуска агента. Он заканчивается явным отказом недоступной capability. Строки .07–.09 принимаются позже по фактическому выполнению поддерживаемого агента. Предложение отдельного kind=workspace-task из внешнего черновика снято.

## Изменение Sol в отдельной ветке

1. Сохранить публичные startHarnessRun(projectPath,request,workflow?), recordHarnessEvidence, IPC, renderer, допустимые kind/adapter и существующие ограничения workflow. Точка входа HarnessScreen → Orchestrator.startHarnessRun → HarnessService.begin → drive → advance. Settled-метод start попадает в тот же advance. В линейной ветке непосредственно внутри существующего if (stage.kind === 'agent') обработать только stage.role === 'executor' и stage.adapter === 'codex'. Остальные роли/граф/внешние этапы сохраняют текущую семантику. Использовать текущий this.fail для закрытого отказа. Текущее run.ownerPid — PID координатора, не доказательство запуска агента.

2. Ввести один приватный модуль core/src/services/harness-assignments.ts и необязательный третий аргумент конструктора HarnessService. Пример точного контракта (названия полей повторяют существующие модели):

```ts
type AssignmentScope = Pick<ExecutionBinding, 'projectId' | 'memberVersion' | 'accessVersion' | 'pins' | 'grants'>;
type AssignmentTarget = { projectPath: string; runId: string; executionId: string; isolation: 'read-only' | 'project-only' };
interface HarnessAssignments {
  capture(target: AssignmentTarget): Promise<AssignmentScope>;
  allocate(target: AssignmentTarget, scope: AssignmentScope): Promise<readonly SnapshotLease[]>;
}
```

Контракт доступен только доверенному ядру. Orchestrator передаёт экземпляр, использующий существующие projectMembersService(), snapshotsService() и Git из настроенных kernel opts. Допускается ленивое получение сервисов при первом вызове. Резолвер определяет однозначный зарегистрированный проект по физическому checkout; участник может встречаться в нескольких проектах, поэтому неопределённость/неизвестный проект → отказ. Перепроверить текущий физический member и соответствие пути внутри authority callback. Никаких внешних projectId, grants, roots или SHA от renderer.

3. capture использует ProjectMembersService.withProjectAuthority(projectId, ({project,accessVersion,stages}) => …); выполнить verifyMember и git.head для каждого члена, включая членов без доступа, валидировать Pins через pinKey. Источник прав — stages.executor, поскольку GUI ProjectRegistryPanel сохраняет строки по role, а пользовательский workflow stage.id может произвольно называться. Для read-only сузить write до read; none/отсутствие исключить; при пустом наборе отказ. Сохранять именно доступный поднабор. В allocate передать в SnapshotsService.bind({…scope,runId,executionId,stageId:'executor'}), затем allocate(executionId). Исходный пользовательский stage.id хранится в HarnessStageResult.stageId; эти два идентификатора обозначают разные сущности. Не удерживать mutex реестра при вызовах bind/allocate — оба повторно проверяют сохранённые версии и ACL.

4. На подходящем этапе присвоить result.executionId ??= randomUUID(). Сохранить run до capture. После capture сохранить AssignmentScope для executionId до bind/allocate. Запись старой стадии без scope и без уже выданной аренды остаётся совместимой; сбой записи останавливает дальнейшую выдачу. Минимальный DTO — одно необязательное поле assignment в HarnessStageResult (projectId/memberVersion/accessVersion/pins/grants), без путей закрытых участников и без permissions из IPC. Существующий store run отдаётся владельцу; worker никогда не получает этот DTO целиком. В приватном journal уже есть полные пути выданных leases; не дублировать их в публичных событиях. Для повтора с тем же executionId использовать сохранённую scope, не заново снятый HEAD. Не возобновлять автоматически заблокированный run. Новый явный retry может создать новую попытку с новым executionId согласно действующей семантике. При надёжно сохранённой привязке и неопределённом результате allocate повтор идентичной операции не расширяет права; прежние исполнения с неоднозначным статусом не переименовывать в успешно завершённые.

5. Единственный следующий шаг B1 после allocate — диагностируемый ответ «Рабочая копия назначена; изолированный исполнитель Codex недоступен» и blocked. Отсутствие порта оставляет прежний closed refusal. Не проставлять issued, PID исполнителя, успешный запуск или accepted. Не создавать новых графов, программ, GUI-действий, тестовых product kind или запускать CLI. Ошибки capture/bind/allocate должны сохранять отличимую причину и завершать ран без дочернего процесса.

## Проверки и размер

Ориентир — шесть файлов: core/src/orchestrator.ts, core/src/harness.ts, core/src/model/harness.ts, core/src/services/harness-assignments.ts, core/src/harness.test.ts, core/src/harness-assignments.test.ts. Публичный core/src/model/api.ts и app/src/shared/ipc.ts сохраняют сигнатуры. Пересмотреть дифф и выполнить разрешённые для ветки проверки. Оракулы:

- Штатный begin с agent/executor, stage.id отличным от executor. На реальном временном реестре с двумя Git-репозиториями первый разрешён, второй без grant. Дождаться terminal get(run.id); branch/HEAD и executionId в журнале/выданном lease совпадают с единственным назначением, оба SHA присутствуют в сохранённых pins, запуск blocked и ни одного вызова runner. Проверить read-only downgrade отдельно.
- Повторить private allocate с тем же ID/сохранённой scope после повторного открытия сервисов и допустимого изменения исходного HEAD. Та же ветка и базовая ревизия. Если работа с репозиторием делает прежний lease невалидным, получить закрытый отказ без новой lease. Повтор с изменённой версией состава/ACL отклоняется независимо от того, успел ли первый bind.
- Ошибка сохранения scope → bind не вызван; отзыв между capture и allocate → запуск заблокирован; неизвестная папка и неоднозначное membership → отказ. Отдельно старый сохранённый run без assignment, обычный неагентный workflow и граф checks сохраняют работоспособность. Одного coincident stage ID и зелёного unit-теста недостаточно для приёмки .07.

## После B1

Существующий живой код маршрутизации в репозитории: services/agents.ts вызывает k.codex, Kernel.codex передаёт параметры в opts.runners?.codex либо runCodex из agents/codex.ts, который собирает аргументы Codex CLI и делегирует core proc.run. Это кандидат на последующий handoff с фактическим cwd выданной lease. Квалификация этого пути на данной машине и авторизация провайдера сейчас неизвестны. Прежних CLI sandbox flags и manifests недостаточно для доказательства отказа чтения чужого repo. Перед реальным запуском требуется разрешённый backend с рабочим OS deny (одна согласованная среда), связанный с этим же агентным маршрутом, без обхода native/authority. Контрольный writer допустим для диагностики границы. Финальный свидетель .07–.09 включает поддерживаемого реального агента; попытка собственного write и отказ чтения/записи существующего чужого маркера должны принадлежать реально ограниченному субъекту. Авторизацию пользователя при необходимости получает владелец через согласованный GUI. Этот инкремент не требует профилей, запуска WSL, новой учётной записи или изменения .10.

## Узкое дополнение после независимого ревью B1, 04.12.2026

Finding для 9847fca: result.sha фиксировал HEAD A до capture, тогда как capture мог снять HEAD B после обычного коммита владельца. Authority реестра не блокирует Git-коммиты владельца. Основание: tmp/accept-01-b1-astra-review/review.md; Root подтвердил исправление только этой границы.

AssignmentTarget получает доверенный expectedStageSha из result.sha. Внутри withProjectAuthority capture повторно определяет физически выбранного участника, проверяет полный SHA и сверяет expectedStageSha с pins[selected.repoId], а не с первым участником. Несовпадение блокирует выдачу до сохранения scope/bind/allocate; ожидаемая ревизия не переопределяется новым чтением HEAD. Сохранённая scope при повторной private allocate остаётся первым набором pins; повторный capture не вызывается. Новый selectedRepoId в DTO не требуется: selected определяется при первоначальном capture, а повторная выдача опирается на уже сохранённые pins/binding и проверку SnapshotsService.

Оракулы: реальный normal begin с обычным синтетическим Git-коммитом между revision и capture должен закрыться без первой allocate и без scope; неизменённый HEAD проходит до честного blocked capability; выбранный второй участник с иным HEAD первого проходит именно по собственному pin. Исходный B1 и его отчёты остаются неизменными. Остальные запреты, публичные API и критерии не меняются.
