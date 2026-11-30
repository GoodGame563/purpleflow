import type { HarnessEvidence, HarnessRole, HarnessStage, HarnessWorkflow } from '@purpleflow/core';

export const ROLE_OPTIONS: { value: HarnessRole; label: string }[] = [
  { value: 'planner', label: 'Планировщик' },
  { value: 'executor', label: 'Исполнитель' },
  { value: 'checks', label: 'Проверки' },
  { value: 'reviewer', label: 'Ревьюер' },
  { value: 'visual', label: 'Визуальная проверка' },
  { value: 'auditor', label: 'Аудитор' },
];

/** Text drafts preserve invalid input when selecting another stage. */
export interface StageDraft {
  id: string;
  title: string;
  role: HarnessRole;
  kind: HarnessStage['kind'];
  seconds: string;
  command: string;
  args: string;
  isolation: 'trusted-host' | 'project-only' | 'read-only';
  model: string;
  effort: string;
  instructions: string;
  skills: string;
  tools: string;
}
export interface WorkflowDraft {
  name: string;
  stages: StageDraft[];
}

export function stageDraft(stage: HarnessStage): StageDraft {
  return {
    id: stage.id,
    title: stage.title,
    role: stage.role,
    kind: stage.kind,
    seconds: String(stage.timeoutMs / 1000),
    command: stage.kind === 'program' ? stage.command : '',
    args: JSON.stringify(stage.kind === 'program' ? stage.args : [], null, 2),
    isolation: stage.kind === 'external' ? 'project-only' : stage.isolation,
    model: stage.kind === 'program' ? '' : stage.profile.model,
    effort: stage.kind === 'program' ? '' : stage.profile.effort,
    instructions: stage.kind === 'program' ? '' : stage.profile.instructions,
    skills: stage.kind === 'program' ? '' : stage.profile.skills.join('\n'),
    tools: stage.kind === 'program' ? '' : stage.profile.tools.join('\n'),
  };
}

export function workflowDraft(workflow: HarnessWorkflow): WorkflowDraft {
  return { name: workflow.name, stages: workflow.stages.map(stageDraft) };
}

export function stringArray(text: string, label: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label}: нужен JSON-массив строк`);
  }
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new Error(`${label}: нужен JSON-массив строк`);
  }
  return value;
}
const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

export function buildWorkflow(draft: WorkflowDraft): HarnessWorkflow {
  if (!draft.name.trim()) throw new Error('Укажите название сценария');
  if (!draft.stages.length) throw new Error('Добавьте хотя бы один этап');
  const stages = draft.stages.map((stage, index): HarnessStage => {
    const label = `Этап ${index + 1}`;
    if (!stage.title.trim()) throw new Error(`${label}: укажите название`);
    // Parse decimal seconds as integer milliseconds; binary floating point loses
    // precision for valid values such as 1.001 seconds.
    const seconds = /^(\d+)(?:\.(\d{1,3}))?$/.exec(stage.seconds.trim());
    const timeoutMs = seconds ? Number(seconds[1]) * 1000 + Number((seconds[2] ?? '').padEnd(3, '0')) : NaN;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 86400000)
      throw new Error(`${label}: время должно быть положительным числом секунд с точностью до миллисекунды, не более 86400`);
    const base = { id: stage.id, title: stage.title.trim(), role: stage.role, timeoutMs };
    if (stage.kind === 'program') {
      if (!stage.command.trim()) throw new Error(`${label}: укажите исполняемый файл`);
      return {
        ...base,
        kind: 'program',
        command: stage.command.trim(),
        args: stringArray(stage.args, `${label}, аргументы`),
        isolation: stage.isolation === 'trusted-host' ? 'trusted-host' : 'project-only',
      };
    }
    if (!stage.model.trim() || !stage.effort.trim()) throw new Error(`${label}: укажите модель и reasoning`);
    const profile = {
      model: stage.model.trim(),
      effort: stage.effort.trim(),
      instructions: stage.instructions,
      skills: lines(stage.skills),
      tools: lines(stage.tools),
    };
    return stage.kind === 'external'
      ? { ...base, kind: 'external', profile }
      : { ...base, kind: 'agent', adapter: 'codex', profile, isolation: stage.isolation === 'read-only' ? 'read-only' : 'project-only' };
  });
  return { version: 1, name: draft.name.trim(), stages };
}

export function parseEvidence(text: string): HarnessEvidence {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('Отчёт: неверный JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Отчёт должен быть JSON-объектом');
  const v = value as Record<string, unknown>;
  if (!Number.isSafeInteger(v.cycle) || Number(v.cycle) < 1) throw new Error('Отчёт: cycle должен быть положительным целым числом');
  const required = (key: string) => {
    const field = v[key];
    if (typeof field !== 'string' || !field.trim()) throw new Error(`Отчёт: заполните ${key}`);
    return field.trim();
  };
  const sha = required('sha');
  if (!/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(sha)) throw new Error('Отчёт: нужен полный SHA коммита (40 или 64 символа)');
  if (v.verdict !== 'pass' && v.verdict !== 'fail') throw new Error('Отчёт: verdict должен быть pass или fail');
  if (!Array.isArray(v.artifacts) || !v.artifacts.every((item) => typeof item === 'string' && item.trim()))
    throw new Error('Отчёт: artifacts должен быть массивом непустых строк');
  return {
    cycle: Number(v.cycle),
    actor: required('actor'),
    model: required('model'),
    effort: required('effort'),
    sha,
    verdict: v.verdict,
    summary: required('summary'),
    artifacts: v.artifacts as string[],
  };
}
