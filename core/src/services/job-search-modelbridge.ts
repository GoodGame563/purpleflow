import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { JobProfile } from '../model/job-search.js';
import { flag, integer, list, object, oneOf, ref, text } from './job-search-validation.js';
import { projectJobAnalysis } from './job-search-model-input.js';

import type {
  JobAnalysisRequest,
  JobAnalysisTask,
  JobAnalysisOutput,
  JobAnalysisResult,
  JobModelMeasurement,
  JobModelPort,
  JobAnalysisVacancy,
} from '../model/job-search-analysis.js';
export type { JobAnalysisRequest, JobModelPort } from '../model/job-search-analysis.js';

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (
      value === undefined ||
      typeof value === 'function' ||
      typeof value === 'bigint' ||
      typeof value === 'symbol' ||
      (typeof value === 'number' && !Number.isFinite(value))
    )
      throw new Error('Вход анализа должен быть JSON');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`;
}

function output(value: unknown, task: JobAnalysisTask): JobAnalysisOutput {
  const row = object(value);
  const allowed = task.kind === 'resume-adaptation' ? task.facts.filter((fact) => fact.confirmed) : [];
  const sections = list(row.sections).map((value) => {
    const section = object(value);
    // A model cannot grant confirmation by returning a flag in its JSON.
    if (section.confirmedByOwner !== undefined && flag(section.confirmedByOwner))
      throw new Error('Модель не может подтвердить текст за владельца');
    const facts = list(section.facts).map(ref);
    if (facts.some((reference) => !allowed.some((fact) => fact.id === reference.id && fact.version === reference.version)))
      throw new Error('Модель сослалась на неподключённый или неподтверждённый факт');
    return { heading: text(section.heading, 'Раздел'), text: text(section.text, 'Текст'), facts, confirmedByOwner: false as const };
  });
  const score = row.score;
  if (score !== null && (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100))
    throw new Error('Некорректная оценка вакансии');
  return {
    summary: text(row.summary, 'Результат'),
    score,
    sections,
    proposedConstraints: list(row.proposedConstraints).map((value) => {
      const rule = object(value);
      return {
        field: oneOf(rule.field, ['title', 'company', 'location', 'employment']),
        operator: oneOf(rule.operator, ['contains', 'equals', 'excludes']),
        value: text(rule.value, 'Предлагаемое ограничение'),
      };
    }),
    unsupportedClaims: list(row.unsupportedClaims).map((value) => text(value, 'Неподтверждённое утверждение')),
  };
}
function measurement(value: JobModelMeasurement): JobModelMeasurement {
  const row = object(value);
  const tokens = (value: unknown) => (value === null ? null : integer(value));
  if (row.costUsd !== null && (typeof row.costUsd !== 'string' || !/^\d+(\.\d+)?$/.test(row.costUsd)))
    throw new Error('Некорректное измерение стоимости');
  return {
    modelCalls: tokens(row.modelCalls),
    inputTokens: tokens(row.inputTokens),
    outputTokens: tokens(row.outputTokens),
    costUsd: row.costUsd as string | null,
  };
}

/** Durable memoization of pure model work; polling and formal filters never call this class. */
export class JobSearchModelBridge {
  private db: DatabaseSync;
  private running = new Map<string, Promise<JobAnalysisResult>>();
  constructor(
    dataDir: string,
    private model: JobModelPort,
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, 'job-search-analysis.sqlite'));
    const version = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version !== 0 && version !== 1) {
      this.db.close();
      throw new Error('Версия результатов анализа не поддерживается');
    }
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
    if ((version === 0 && tables.length !== 0) || (version === 1 && !tables.some((table) => table.name === 'analyses'))) {
      this.db.close();
      throw new Error('Неизвестный формат результатов анализа');
    }
    this.db.exec(
      `PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS analyses(key TEXT PRIMARY KEY,project TEXT NOT NULL,result TEXT NOT NULL); PRAGMA user_version=1;`,
    );
  }

  async analyze(request: JobAnalysisRequest): Promise<JobAnalysisResult> {
    // Capture inputs before awaiting access/model code; callers cannot mutate the keyed projection in flight.
    const encoded = canonical(projectJobAnalysis(request));
    if (Buffer.byteLength(encoded, 'utf8') > 1024 * 1024) throw new Error('Вход анализа превышает 1 МиБ');
    const frozen = JSON.parse(encoded) as JobAnalysisRequest;
    text(frozen.projectId, 'Проект');
    text(frozen.logicVersion, 'Версия анализа');
    oneOf(frozen.task.kind, ['vacancy-evaluation', 'resume-adaptation', 'profile-interpretation', 'adapter-proposal']);
    if (frozen.task.kind === 'resume-adaptation' && frozen.task.facts.some((fact) => !fact.confirmed))
      throw new Error('Перед анализом подтвердите выбранные факты');
    await this.model.authorize(structuredClone(frozen));
    const key = createHash('sha256').update(canonical(frozen)).digest('hex');
    const saved = this.db.prepare('SELECT result FROM analyses WHERE key=? AND project=?').get(key, frozen.projectId) as
      { result: string } | undefined;
    if (saved) {
      const cached = object(JSON.parse(saved.result));
      if (cached.key !== key) throw new Error('Повреждён ключ сохранённого анализа');
      const completed: JobAnalysisResult = {
        key,
        output: output(cached.output, frozen.task),
        measurement: measurement(cached.measurement as JobModelMeasurement),
        createdAt: text(cached.createdAt, 'Дата анализа'),
        cacheHit: true,
        modelCalls: 0,
        runnerCalls: 0,
        reason: 'saved-inputs',
      };
      await this.assertAuthorized(frozen);
      return completed;
    }
    const active = this.running.get(key);
    if (active) {
      const completed = await active;
      await this.assertAuthorized(frozen);
      return { ...completed, cacheHit: true, modelCalls: 0, runnerCalls: 0, reason: 'saved-inputs' };
    }
    const work = this.generate(frozen, key);
    this.running.set(key, work);
    try {
      const completed = await work;
      await this.assertAuthorized(frozen);
      return completed;
    } finally {
      this.running.delete(key);
    }
  }

  private async generate(request: JobAnalysisRequest, key: string): Promise<JobAnalysisResult> {
    const generated = await this.model.run(structuredClone(request));
    await this.assertAuthorized(request);
    const measured = measurement(generated.measurement);
    const result: JobAnalysisResult = {
      key,
      cacheHit: false,
      modelCalls: measured.modelCalls,
      runnerCalls: 1,
      reason: 'new-inputs',
      output: output(generated.output, request.task),
      measurement: measured,
      createdAt: new Date().toISOString(),
    };
    this.db.prepare('INSERT INTO analyses(key,project,result) VALUES(?,?,?)').run(key, request.projectId, JSON.stringify(result));
    return result;
  }
  async assertAuthorized(request: JobAnalysisRequest): Promise<void> {
    await this.model.authorize(projectJobAnalysis(request));
  }
  close(): void {
    if (this.running.size) throw new Error('Дождитесь завершения анализа перед закрытием');
    this.db.close();
  }
}

/** Known fields only; unknown fields keep a vacancy visible for owner review. */
export function filterJobVacancy(
  vacancy: JobAnalysisVacancy,
  profile: JobProfile,
): { state: 'pass' | 'reject' | 'unknown'; reasons: string[] } {
  let unknown = false;
  const reasons: string[] = [];
  for (const rule of profile.constraints) {
    const value = vacancy[rule.field];
    if (!value) {
      unknown = true;
      reasons.push(`Нет поля ${rule.field}`);
      continue;
    }
    const actual = value.toLocaleLowerCase('ru');
    const expected = rule.value.toLocaleLowerCase('ru');
    const match =
      rule.operator === 'equals'
        ? actual === expected
        : rule.operator === 'contains'
          ? actual.includes(expected)
          : !actual.includes(expected);
    if (!match) return { state: 'reject', reasons: [`Не выполнено ограничение ${rule.field} ${rule.operator} ${rule.value}`] };
  }
  return { state: unknown ? 'unknown' : 'pass', reasons };
}
