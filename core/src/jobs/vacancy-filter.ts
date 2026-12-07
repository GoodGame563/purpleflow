import type { JobProfile } from '../model/job-search.js';
import type { JobAnalysisVacancy } from '../model/job-search-vacancy.js';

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
