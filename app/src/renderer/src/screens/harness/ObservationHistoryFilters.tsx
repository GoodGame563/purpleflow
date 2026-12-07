import type { HarnessRun } from '@purpleflow/core';
import { Field } from '../../components/ui';
import type { ObservationHistoryFilter } from './observation-history';

export function ObservationHistoryFilters({
  runs,
  value,
  onChange,
}: {
  runs: readonly HarnessRun[];
  value: ObservationHistoryFilter;
  onChange(value: ObservationHistoryFilter): void;
}) {
  const projects = [...new Set(runs.map((run) => run.projectPath))],
    scenarios = [...new Set(runs.map((run) => run.workflow.name))];
  const stages = [...new Map(runs.flatMap((run) => run.workflow.stages.map((stage) => [stage.id, stage.title] as const))).entries()];
  return (
    <section className="harness-observation-filters" aria-label="Фильтры истории прогонов">
      <Field label="Проект">
        <select value={value.project} onChange={(event) => onChange({ ...value, project: event.target.value })}>
          <option value="">Все доступные проекты</option>
          {projects.map((project) => (
            <option key={project} value={project}>
              {project}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Сценарий">
        <select value={value.scenario} onChange={(event) => onChange({ ...value, scenario: event.target.value })}>
          <option value="">Все сценарии</option>
          {scenarios.map((scenario) => (
            <option key={scenario} value={scenario}>
              {scenario}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Этап">
        <select value={value.stage} onChange={(event) => onChange({ ...value, stage: event.target.value })}>
          <option value="">Все этапы</option>
          {stages.map(([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Причина остановки">
        <select value={value.reason} onChange={(event) => onChange({ ...value, reason: event.target.value })}>
          <option value="">Все причины</option>
          <option value="waiting">Ждёт участия</option>
          <option value="unavailable">Проверка инструкций недоступна</option>
          <option value="blocked">Заблокирован</option>
          <option value="failed">Ошибка</option>
          <option value="interrupted">Прерван</option>
        </select>
      </Field>
    </section>
  );
}
