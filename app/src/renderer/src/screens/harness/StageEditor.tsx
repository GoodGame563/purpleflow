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
            onChange={(kind) => update({ kind, isolation: kind === 'agent' ? 'read-only' : 'project-only' })}
          />
        </Field>
        <Field
          label="Лимит времени, секунды"
          hint={
            stage.kind === 'external' ? 'Внешний отчёт ожидается до его передачи; лимит локального процесса здесь не действует' : undefined
          }
        >
          <Input inputMode="decimal" value={stage.seconds} onChange={(e) => update({ seconds: e.target.value })} />
        </Field>
      </div>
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
      {stage.kind === 'program' ? (
        <>
          <Field label="Исполняемый файл" hint="Запускается напрямую, без оболочки. Рабочая папка — выбранный проект">
            <Input mono placeholder="node" value={stage.command} onChange={(e) => update({ command: e.target.value })} />
          </Field>
          <Field label="Аргументы · JSON-массив строк" hint={'Например: ["-e", "process.stdout.write(\'harness-ok\')"]'}>
            <TextArea className="mono" rows={4} value={stage.args} onChange={(e) => update({ args: e.target.value })} />
          </Field>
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
            дополнительные навыки ядро не передаёт; доступны штатные возможности CLI. Строгий профиль skills/tools хранится отдельно и в
            этом режиме не применяется. Чтение вне проекта не ограничено подтверждённой политикой; строгая изоляция чтения запланирована для
            V2. В режиме записи CLI также получает встроенный сетевой доступ. Если агент не создал коммит, его создаёт координатор с явной
            отметкой.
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
            <Field label="Навыки" hint="По одному разрешённому навыку на строку. Пусто — разрешений нет">
              <TextArea rows={3} value={stage.skills} onChange={(e) => update({ skills: e.target.value })} />
            </Field>
            <Field label="Инструменты" hint="По одному разрешённому инструменту на строку. Пусто — разрешений нет">
              <TextArea rows={3} value={stage.tools} onChange={(e) => update({ tools: e.target.value })} />
            </Field>
          </div>
          <p className="harness-note">
            {stage.kind === 'external'
              ? 'Этот профиль задаёт поручение внешней сессии. Приложение ждёт её реальный отчёт с actor, моделью, SHA и артефактами. Исполнение и доступ внешней сессии приложение не подтверждает.'
              : 'Ядро проверяет CLI, reasoning, доступ и точный набор навыков и инструментов до запуска. Неподдерживаемые ограничения блокируют этап; права и модель автоматически не расширяются.'}
          </p>
        </>
      )}
      <span className="harness-meta mono">ID этапа: {stage.id}</span>
    </div>
  );
}
