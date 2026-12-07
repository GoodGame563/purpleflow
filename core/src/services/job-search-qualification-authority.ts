import type { JobSourceQualificationAuthority, JobSourceWorkspaceDependencies } from '../model/job-search-source-workspace.js';

export class JobQualificationAccessChanged extends Error {
  constructor() {
    super('Доступ или состав проекта изменился. Обновите состояние источника.');
  }
}
export class JobQualificationUnavailable extends Error {
  constructor() {
    super('Синхронный допуск проверки операции не подключён. Проверка не запущена.');
  }
}
function thenable(value: unknown): boolean {
  if (value && (typeof value === 'object' || typeof value === 'function') && 'then' in value && typeof value.then === 'function') {
    void Promise.resolve(value).catch(() => {});
    return true;
  }
  return false;
}
/** Does not wrap a controller's CAS error. A captured host lease already normalizes its own failures. */
export function assertQualificationCurrent(authority: JobSourceQualificationAuthority): void {
  if (!authority || typeof authority.assertCurrent !== 'function') throw new JobQualificationAccessChanged();
  const result = authority.assertCurrent();
  if (thenable(result) || result !== undefined) throw new JobQualificationAccessChanged();
}
export function captureQualificationAuthority(
  deps: Pick<JobSourceWorkspaceDependencies, 'assertProject' | 'qualifyJobOperation' | 'captureQualificationAuthority'>,
  projectId: string,
): JobSourceQualificationAuthority {
  if (deps.qualifyJobOperation && !deps.captureQualificationAuthority) throw new JobQualificationUnavailable();
  let raw: JobSourceQualificationAuthority;
  try {
    raw = deps.captureQualificationAuthority
      ? deps.captureQualificationAuthority(projectId)
      : { assertCurrent: () => deps.assertProject(projectId) };
  } catch {
    throw new JobQualificationAccessChanged();
  }
  try {
    if (thenable(raw) || !raw || typeof raw.assertCurrent !== 'function') throw new JobQualificationUnavailable();
  } catch (error) {
    if (error instanceof JobQualificationUnavailable) throw error;
    throw new JobQualificationAccessChanged();
  }
  const authority = Object.freeze({
    assertCurrent() {
      try {
        assertQualificationCurrent(raw);
      } catch {
        throw new JobQualificationAccessChanged();
      }
    },
  });
  assertQualificationCurrent(authority);
  return authority;
}
