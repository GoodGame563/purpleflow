import { Field, Input, TextArea } from '../../components/ui';
import { Select } from '../../components/Dropdown';
import { ROLE_OPTIONS, type StageDraft } from './draft';

export const KIND_OPTIONS = [
  { value: 'program' as const, label: 'Программа' },
  { value: 'agent' as const, label: 'Локальный агент' },
  { value: 'external' as const, label: 'Внешний агент / отчёт' },
];

export function StageEditor({
  stage,
  onChange,
  graph = false,
}: {
  stage: StageDraft;
  onChange: (stage: StageDraft) => void;
  graph?: boolean;
}) {
  const update = (patch: Partial<StageDraft>) => onChange({ ...stage, ...patch });
  const canConfigurePageImport = graph && stage.kind === 'program';
  const showPageImport = canConfigurePageImport || !!stage.pageImport;
  const roleOptions = graph
    ? [
        ...ROLE_OPTIONS.filter((role) => role.value === 'checks'),
        ...(stage.role === 'checks'
          ? []
          : [
              {
                value: stage.role,
                label: `${ROLE_OPTIONS.find((role) => role.value === stage.role)?.label ?? stage.role} · недоступно`,
                disabled: true,
              },
            ]),
      ]
    : ROLE_OPTIONS;
  const kindOptions = graph
    ? [
        ...KIND_OPTIONS.filter((kind) => kind.value === 'program' || kind.value === 'external'),
        ...(stage.kind === 'agent' ? [{ value: 'agent' as const, label: 'Локальный агент · недоступно', disabled: true }] : []),
      ]
    : KIND_OPTIONS;
  return (
    <div className="harness-stage-editor">
      <div className="harness-fields">
        <Field label="Название этапа">
          <Input value={stage.title} onChange={(e) => update({ title: e.target.value })} />
        </Field>
        <Field label="Роль">
          <Select ariaLabel="Роль этапа" value={stage.role} options={roleOptions} onChange={(role) => update({ role })} />
        </Field>
        <Field label="Исполнение">
          <Select
            ariaLabel="Исполнение этапа"
            value={stage.kind}
            options={kindOptions}
            onChange={(kind) => update({ kind, adapterCall: undefined, isolation: kind === 'agent' ? 'read-only' : 'project-only' })}
          />
        </Field>
        <Field
          label="Лимит времени, секунды"
          hint={
            stage.kind === 'external' ? 'Внешний отчёт ожидается до его передачи; лимит локального процесса здесь не действует' : undefined
          }
        >
          <Input
            disabled={!!stage.adapterCall}
            inputMode="decimal"
            value={stage.seconds}
            onChange={(e) => update({ seconds: e.target.value })}
          />
        </Field>
      </div>
      {stage.kind !== 'program' && stage.pageImport && (
        <>
          <Field label="Постраничный импорт">
            <input type="checkbox" checked aria-label="Постраничный импорт" onChange={() => update({ pageImport: undefined })} />
          </Field>
          <p className="harness-error">
            Постраничный импорт поддерживается только для программы в графе. Отключите его или верните этап программы в граф.
          </p>
        </>
      )}
      {stage.kind === 'agent' && !graph && (
        <Field label="Режим Codex">
          <Select
            ariaLabel="Режим Codex"
            value={stage.runtime ? 'purpleflow' : 'strict'}
            options={[
              { value: 'strict', label: 'Строгий профиль · без подтверждённого адаптера недоступен' },
              { value: 'purpleflow', label: 'Штатный Codex PurpleFlow · только исполнитель', disabled: stage.role !== 'executor' },
            ]}
            onChange={(mode) =>
              update({
                runtime:
                  mode === 'purpleflow'
                    ? {
                        kind: 'purpleflow',
                        model: stage.model,
                        effort: stage.effort,
                        instructions: stage.instructions,
                        access: 'builtin-workspace-write',
                      }
                    : undefined,
              })
            }
          />
        </Field>
      )}
      {stage.kind === 'program' && stage.adapterCall ? (
        <section aria-label="Привязка операции адаптера">
          <h3>Программная операция адаптера</h3>
          <p className="harness-note">
            Настройки, права и версия закреплены в снимке. Чтобы изменить операцию или вход, выберите их в панели адаптеров и снова создайте
            сценарий. Чтение можно включать в граф и запускать существующим расписанием при действующем разрешении. Запись и требующее
            нового согласия действие из этапа пока недоступны.
          </p>
          <pre className="harness-output">{JSON.stringify(stage.adapterCall, null, 2)}</pre>
        </section>
      ) : stage.kind === 'program' ? (
        <>
          <Field label="Исполняемый файл" hint="Запускается напрямую, без оболочки. Рабочая папка — выбранный проект">
            <Input mono placeholder="node" value={stage.command} onChange={(e) => update({ command: e.target.value })} />
          </Field>
          <Field label="Аргументы · JSON-массив строк" hint={'Например: ["-e", "process.stdout.write(\'harness-ok\')"]'}>
            <TextArea className="mono" rows={4} value={stage.args} onChange={(e) => update({ args: e.target.value })} />
          </Field>
          {showPageImport && (
            <>
              <Field label="Постраничный импорт">
                <input
                  type="checkbox"
                  checked={!!stage.pageImport}
                  aria-label="Постраничный импорт"
                  onChange={(event) => {
                    if (!event.target.checked) update({ pageImport: undefined });
                    else if (canConfigurePageImport) update({ pageImport: { version: 1, sourceId: '', accountId: '', streamId: '' } });
                  }}
                />
              </Field>
              {stage.pageImport && canConfigurePageImport && (
                <>
                  <p className="harness-note">
                    Программа получает курсор в JSON через stdin и возвращает JSON-страницу через stdout; подтверждённый курсор сохраняется.
                    Режим «Доверенный хост» даёт скрипту права учётной записи Windows и не является песочницей.
                  </p>
                  <div className="harness-fields">
                    <Field label="Источник страниц">
                      <Input
                        value={stage.pageImport.sourceId}
                        maxLength={512}
                        onChange={(event) => update({ pageImport: { ...stage.pageImport!, sourceId: event.target.value } })}
                      />
                    </Field>
                    <Field label="Аккаунт">
                      <Input
                        value={stage.pageImport.accountId}
                        maxLength={512}
                        onChange={(event) => update({ pageImport: { ...stage.pageImport!, accountId: event.target.value } })}
                      />
                    </Field>
                    <Field label="Поток">
                      <Input
                        value={stage.pageImport.streamId}
                        maxLength={512}
                        onChange={(event) => update({ pageImport: { ...stage.pageImport!, streamId: event.target.value } })}
                      />
                    </Field>
                  </div>
                </>
              )}
              {stage.pageImport && !canConfigurePageImport && (
                <p className="harness-error">
                  Постраничный импорт поддерживается только для программы в графе. Отключите его или верните этап программы в граф.
                </p>
              )}
            </>
          )}
          <Field label="Доступ программы">
            <Select
              ariaLabel="Доступ программы"
              value={stage.isolation === 'trusted-host' ? 'trusted-host' : 'project-only'}
              options={[
                { value: 'project-only', label: 'Только проект · блокируется без изоляции ОС' },
                { value: 'trusted-host', label: 'Доверенный хост · права вашей учётной записи' },
              ]}
              onChange={(isolation) => update({ isolation })}
            />
          </Field>
          <p className="harness-note">
            {stage.isolation === 'trusted-host'
              ? 'Команда получит права вашей локальной учётной записи, включая доступ вне проекта. Выбирайте этот режим только для доверенной команды.'
              : 'Рабочая папка сама по себе не ограничивает доступ. Без подтверждённой изоляции ОС ядро заблокирует этот режим до запуска.'}
          </p>
        </>
      ) : stage.kind === 'agent' && stage.runtime ? (
        <>
          {stage.role !== 'executor' && (
            <p className="harness-error">
              Штатный Codex доступен только для роли «Исполнитель». Выберите эту роль или верните строгий профиль.
            </p>
          )}
          <div className="harness-fields">
            <Field label="Модель штатного Codex">
              <Input value={stage.runtime.model} onChange={(e) => update({ runtime: { ...stage.runtime!, model: e.target.value } })} />
            </Field>
            <Field label="Reasoning / effort">
              <Input value={stage.runtime.effort} onChange={(e) => update({ runtime: { ...stage.runtime!, effort: e.target.value } })} />
            </Field>
            <Field label="Встроенный доступ">
              <Select
                ariaLabel="Встроенный доступ Codex"
                value={stage.runtime.access}
                options={[
                  { value: 'builtin-workspace-write', label: 'Запись в выданную рабочую копию' },
                  { value: 'builtin-read-only', label: 'Встроенное только чтение · не строгая изоляция' },
                ]}
                onChange={(access) => update({ runtime: { ...stage.runtime!, access } })}
              />
            </Field>
          </div>
          <Field label="Windows-песочница Codex (явный выбор)">
            <Select
              ariaLabel="Windows-песочница Codex"
              value={stage.runtime.windowsSandbox ?? 'default'}
              options={[
                { value: 'default', label: 'Не передавать backend' },
                { value: 'elevated', label: 'Windows · elevated' },
              ]}
              onChange={(value) => {
                const runtime = { ...stage.runtime! };
                if (value === 'elevated') runtime.windowsSandbox = 'elevated';
                else delete runtime.windowsSandbox;
                update({ runtime });
              }}
            />
            <p className="harness-note">
              Codex может обновить права доступа или восстановить настройку Windows-песочницы. Выбор доступен для запуска только на Windows
              и не подтверждает фактическую политику процесса.
            </p>
          </Field>
          <Field label="Инструкции штатного Codex">
            <TextArea
              rows={7}
              value={stage.runtime.instructions}
              onChange={(e) => update({ runtime: { ...stage.runtime!, instructions: e.target.value } })}
            />
          </Field>
          <p className="harness-note">
            V1 поддерживает отдельный сценарий с одним этапом «Исполнитель». Совместные проверки двух результатов запускаются отдельно.
            Используется установленный Codex и его встроенные инструменты с авторизацией PurpleFlow. Пользовательский config, MCP и
            дополнительные навыки ядро не передаёт; доступны штатные возможности CLI. Списки навыков и инструментов профиля в этом режиме не
            применяются. Строгий контроль профиля перенесён в этап 19; чтение вне проекта не ограничено подтверждённой политикой. В режиме
            записи CLI также получает встроенный сетевой доступ. Если агент не создал коммит, его создаёт координатор с явной отметкой.
          </p>
        </>
      ) : (
        <>
          <div className="harness-fields">
            <Field label="Исполнитель">
              <Input value={stage.kind === 'agent' ? 'Codex CLI' : 'Внешняя независимая сессия'} readOnly />
            </Field>
            <Field label="Модель">
              <Input mono value={stage.model} onChange={(e) => update({ model: e.target.value })} placeholder="gpt-6.1-sol" />
            </Field>
            <Field label="Reasoning / effort">
              <Input mono value={stage.effort} onChange={(e) => update({ effort: e.target.value })} placeholder="high" />
            </Field>
            {stage.kind === 'agent' && (
              <Field label="Доступ агента">
                <Select
                  ariaLabel="Доступ агента"
                  value={stage.isolation === 'read-only' ? 'read-only' : 'project-only'}
                  options={[
                    { value: 'read-only', label: 'Только чтение · проверяется адаптером' },
                    { value: 'project-only', label: 'Только проект · чтение и запись' },
                  ]}
                  onChange={(isolation) => update({ isolation })}
                />
              </Field>
            )}
          </div>
          <Field label="Инструкции этапа">
            <TextArea rows={7} value={stage.instructions} onChange={(e) => update({ instructions: e.target.value })} />
          </Field>
          <div className="harness-fields">
            <Field label="Навыки профиля" hint="Сохраняются как запрос; по одному на строку">
              <TextArea rows={3} value={stage.skills} onChange={(e) => update({ skills: e.target.value })} />
            </Field>
            <Field label="Инструменты профиля" hint="Сохраняются как запрос; по одному на строку">
              <TextArea rows={3} value={stage.tools} onChange={(e) => update({ tools: e.target.value })} />
            </Field>
          </div>
          <p className="harness-note">
            {stage.kind === 'external'
              ? 'Этот профиль задаёт поручение внешней сессии. Приложение ждёт её реальный отчёт с actor, моделью, SHA и артефактами. Исполнение и доступ внешней сессии приложение не подтверждает.'
              : 'Эти списки сохраняются как запрошенный профиль. В штатном Codex они не ограничивают встроенные инструменты и чтение навыков; строгий контроль перенесён в этап 19. Ядро проверяет CLI, reasoning, доступ и набор навыков и инструментов; неподдерживаемые ограничения блокируют этап, права и модель автоматически не расширяются.'}
          </p>
        </>
      )}
      <span className="harness-meta mono">ID этапа: {stage.id}</span>
    </div>
  );
}
