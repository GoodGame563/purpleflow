import type { JobModelExecution, JobModelMeasurement } from '../model/job-search-analysis.js';
import { integer, object } from './job-search-values.js';

const count = (value: unknown) => (value === null ? null : integer(value));
function amount(value: unknown): string | null {
  if (value !== null && (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value))) throw new Error('Некорректное измерение стоимости');
  return value as string | null;
}
function label(value: unknown, limit: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000-\u001f]/.test(value))
    throw new Error('Некорректная метка исполнения модели');
  return value;
}
function timestamp(value: unknown): string | null {
  const result = label(value, 40);
  if (result !== null && (!/^\d{4}-\d{2}-\d{2}T/.test(result) || !Number.isFinite(Date.parse(result))))
    throw new Error('Некорректное время исполнения модели');
  return result;
}
function execution(value: unknown): JobModelExecution {
  const row = object(value);
  const startedAt = timestamp(row.startedAt),
    finishedAt = timestamp(row.finishedAt);
  if (startedAt !== null && finishedAt !== null && Date.parse(finishedAt) < Date.parse(startedAt))
    throw new Error('Время окончания предшествует запуску модели');
  const usage = row.reportedUsage === null ? null : object(row.reportedUsage);
  if (typeof usage?.costUsd === 'string' && usage.costUsd.length > 64) throw new Error('Слишком длинное измерение стоимости исполнения');
  if (row.tools !== null && (!Array.isArray(row.tools) || row.tools.length > 256))
    throw new Error('Слишком много меток инструментов модели');
  const names = new Set<string>();
  const tools =
    row.tools === null
      ? null
      : (row.tools as unknown[]).map((value) => {
          const tool = object(value),
            name = label(tool.name, 128);
          if (name === null || names.has(name)) throw new Error('Некорректная метка инструмента модели');
          names.add(name);
          return { name, calls: integer(tool.calls) };
        });
  return {
    startedAt,
    finishedAt,
    sessionId: label(row.sessionId, 256),
    model: label(row.model, 128),
    reportedUsage:
      usage === null
        ? null
        : {
            input: count(usage.input),
            output: count(usage.output),
            cacheRead: count(usage.cacheRead),
            cacheWrite: count(usage.cacheWrite),
            costUsd: amount(usage.costUsd),
          },
    tools,
  };
}
/** Closed bounded telemetry projection. Unknown is distinct from a measured zero. */
export function jobModelMeasurement(value: unknown): JobModelMeasurement {
  const row = object(value);
  return {
    modelCalls: count(row.modelCalls),
    inputTokens: count(row.inputTokens),
    outputTokens: count(row.outputTokens),
    costUsd: amount(row.costUsd),
    ...(row.execution === undefined ? {} : { execution: execution(row.execution) }),
  };
}
