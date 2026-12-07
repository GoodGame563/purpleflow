import type { HarnessEdge, HarnessEvidence, HarnessRole, HarnessStage, HarnessWorkflow, PageImport } from '@purpleflow/core';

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
  pageImport?: PageImport;
  adapterCall?: Extract<HarnessStage, { kind: 'program' }>['adapterCall'];
  instructionChoice?: HarnessStage['instructionChoice'];
  runtime?: Extract<HarnessStage, { kind: 'agent' }>['runtime'];
}
export interface WorkflowDraft {
  name: string;
  stages: StageDraft[];
  /** Missing means the legacy linear v1 format; an empty array is an edgeless v2 graph. */
  edges?: HarnessEdge[];
}

export function stageDraft(stage: HarnessStage): StageDraft {
  return {
    id: stage.id,
    ...(stage.instructionChoice ? { instructionChoice: structuredClone(stage.instructionChoice) } : {}),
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
    ...(stage.kind === 'program' && stage.pageImport ? { pageImport: { ...stage.pageImport } } : {}),
    ...(stage.kind === 'program' && stage.adapterCall ? { adapterCall: structuredClone(stage.adapterCall) } : {}),
    ...(stage.kind === 'agent' && stage.runtime ? { runtime: { ...stage.runtime } } : {}),
  };
}

export function workflowDraft(workflow: HarnessWorkflow): WorkflowDraft {
  return {
    name: workflow.name,
    stages: workflow.stages.map(stageDraft),
    ...(workflow.version === 2 ? { edges: workflow.edges.map((edge) => ({ ...edge })) } : {}),
  };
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
    const base = {
      id: stage.id,
      title: stage.title.trim(),
      role: stage.role,
      timeoutMs,
      ...(stage.instructionChoice ? { instructionChoice: structuredClone(stage.instructionChoice) } : {}),
    };
    if (stage.pageImport && draft.edges === undefined) throw new Error(`${label}: постраничный импорт доступен только для графа`);
    if (stage.kind === 'program') {
      if (!stage.command.trim()) throw new Error(`${label}: укажите исполняемый файл`);
      return {
        ...base,
        kind: 'program',
        command: stage.command.trim(),
        args: stringArray(stage.args, `${label}, аргументы`),
        isolation: stage.isolation === 'trusted-host' ? 'trusted-host' : 'project-only',
        ...(stage.pageImport ? { pageImport: { ...stage.pageImport } } : {}),
        ...(stage.adapterCall ? { adapterCall: structuredClone(stage.adapterCall) } : {}),
      };
    }
    if (stage.pageImport) throw new Error(`${label}: постраничный импорт доступен только для программы`);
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
      : {
          ...base,
          kind: 'agent',
          adapter: 'codex',
          profile,
          isolation: stage.isolation === 'read-only' ? 'read-only' : 'project-only',
          ...(stage.runtime ? { runtime: { ...stage.runtime } } : {}),
        };
  });
  return draft.edges === undefined
    ? { version: 1, name: draft.name.trim(), stages }
    : { version: 2, name: draft.name.trim(), stages, edges: draft.edges.map((edge) => ({ ...edge })) };
}

/** Create a fresh graph from the first check stage, keeping the old template untouched. */
export function newGraphDraft(name = 'Граф проверок'): WorkflowDraft {
  const stage: StageDraft = {
    id: crypto.randomUUID(),
    title: 'Проверка',
    role: 'checks',
    kind: 'external',
    seconds: '600',
    command: '',
    args: '[]',
    isolation: 'project-only',
    model: 'gpt-6.1-sol',
    effort: 'high',
    instructions: '',
    skills: '',
    tools: '',
  };
  return { name, stages: [stage], edges: [] };
}

/** Convert only a linear checks workflow, preserving stages and making every step depend on pass. */
export function canConvertLinearChecks(draft: WorkflowDraft): boolean {
  return (
    draft.edges === undefined &&
    draft.stages.length > 0 &&
    draft.stages.every(
      (stage) =>
        stage.role === 'checks' &&
        stage.kind !== 'agent' &&
        !stage.adapterCall &&
        (stage.kind !== 'program' || stage.isolation === 'trusted-host'),
    )
  );
}

export function linearChecksToGraph(draft: WorkflowDraft): WorkflowDraft {
  if (draft.edges !== undefined) throw new Error('Сценарий уже является графом');
  if (!canConvertLinearChecks(draft))
    throw new Error('Преобразование доступно только для проверок с доверенной программой или внешним отчётом');
  return {
    ...draft,
    stages: draft.stages.map((stage) => ({ ...stage })),
    edges: draft.stages.slice(1).map((stage, index) => ({ from: draft.stages[index].id, to: stage.id, on: 'pass' as const })),
  };
}

export function removeStageAndEdges(draft: WorkflowDraft, id: string): WorkflowDraft {
  return {
    ...draft,
    stages: draft.stages.filter((stage) => stage.id !== id),
    ...(draft.edges === undefined ? {} : { edges: draft.edges.filter((edge) => edge.from !== id && edge.to !== id) }),
  };
}

/** Graph editor operations are pure so its accessible controls and canvas always edit one edge list. */
export function addGraphEdge(edges: HarnessEdge[], edge: HarnessEdge): HarnessEdge[] {
  return [...edges, { ...edge }];
}

export function updateGraphEdge(edges: HarnessEdge[], index: number, edge: HarnessEdge): HarnessEdge[] {
  return edges.map((current, position) => (position === index ? { ...edge } : current));
}

export function removeGraphEdge(edges: HarnessEdge[], index: number): HarnessEdge[] {
  return edges.filter((_, position) => position !== index);
}

/** Stable layer assignment for the canvas; invalid cycles fall back to draft order. */
export function graphLayers(draft: WorkflowDraft, preferredOrder?: string[]): string[][] {
  const stages = draft.stages;
  const stageIds = stages.map((stage) => stage.id);
  if (draft.edges === undefined) return [stageIds];
  const rank = new Map((preferredOrder ?? stageIds).map((id, index) => [id, index]));
  const layer = new Map(stageIds.map((id) => [id, 0]));
  const direct = draft.edges.filter((edge) => !('maxReturns' in edge));
  let changed = false;
  for (let pass = 0; pass < stageIds.length; pass++) {
    changed = false;
    for (const edge of direct) {
      const next = (layer.get(edge.from) ?? 0) + 1;
      if ((layer.get(edge.to) ?? 0) < next) {
        layer.set(edge.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  if (changed) return [stageIds];
  const grouped = new Map<number, string[]>();
  for (const id of stageIds) {
    const level = layer.get(id) ?? 0;
    grouped.set(level, [...(grouped.get(level) ?? []), id]);
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, ids]) => ids.sort((a, b) => (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER)));
}

/** Maximum launches per node for one run, including the graph-wide return allowance. */
export function graphRunBounds(draft: WorkflowDraft): Map<string, string> {
  const bounds = new Map(draft.stages.map((stage) => [stage.id, '6']));
  if (!draft.edges) return bounds;
  for (const edge of draft.edges) {
    if (!('maxReturns' in edge) || typeof edge.maxReturns !== 'number' || !Number.isSafeInteger(edge.maxReturns) || edge.maxReturns <= 0)
      continue;
    const path = [edge.from];
    let current = edge.from;
    for (let count = 0; count <= draft.stages.length && current !== edge.to; count++) {
      const previous = draft.edges.filter(
        (candidate) => !('maxReturns' in candidate) && candidate.on === 'pass' && candidate.to === current,
      );
      if (previous.length !== 1) break;
      current = previous[0].from;
      path.push(current);
    }
    if (current === edge.to) {
      const maxRuns = String(6n + BigInt(edge.maxReturns));
      for (const id of path) bounds.set(id, maxRuns);
    }
  }
  return bounds;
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
    ...(Object.hasOwn(v, 'joint') ? { joint: v.joint as HarnessEvidence['joint'] } : {}),
    ...(typeof v.executionId === 'string' && v.executionId.trim() ? { executionId: v.executionId.trim() } : {}),
  };
}
