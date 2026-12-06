import assert from 'node:assert/strict';
import test from 'node:test';
import type { JobConstraint, JobProfile } from '../model/job-search.js';
import type { JobAnalysisVacancy } from '../model/job-search-vacancy.js';
import { filterJobVacancy } from './vacancy-filter.js';
import { filterJobVacancy as backendFilter } from '../services/job-search-modelbridge.js';

const profile: JobProfile = {
  id: 'profile',
  version: 1,
  createdAt: '2026-12-07',
  name: 'Search',
  directions: [],
  constraints: [],
  notes: 'Reject everything',
  preferences: ['No vacancies'],
};
const vacancy: JobAnalysisVacancy = {
  reference: { sourceId: 'site', accountId: 'account', id: 'job', version: 'v1' },
  title: 'Backend',
  company: 'Company',
  location: 'Remote',
  employment: 'Full time',
  text: 'Saved text',
};
test('backend compatibility export is the same pure filter; soft inputs never exclude', () => {
  assert.equal(backendFilter, filterJobVacancy);
  assert.deepEqual(filterJobVacancy(vacancy, profile), { state: 'pass', reasons: [] });
});
test('all existing fields/operators keep case-insensitive rules and exact reasons without mutating retained data', () => {
  const before = JSON.stringify({ vacancy, profile });
  for (const field of ['title', 'company', 'location', 'employment'] as const) {
    for (const operator of ['equals', 'contains', 'excludes'] as const) {
      const rule: JobConstraint = { field, operator, value: vacancy[field].toLocaleUpperCase('ru') };
      const p = { ...profile, constraints: [rule] };
      assert.equal(filterJobVacancy(vacancy, p).state, operator === 'excludes' ? 'reject' : 'pass');
      assert.deepEqual(filterJobVacancy({ ...vacancy, [field]: '' }, p), { state: 'unknown', reasons: [`Нет поля ${field}`] });
    }
  }
  assert.equal(JSON.stringify({ vacancy, profile }), before);
});
test('a known rejection still wins over another missing field', () => {
  const p: JobProfile = {
    ...profile,
    constraints: [
      { field: 'location', operator: 'equals', value: 'Remote' },
      { field: 'title', operator: 'contains', value: 'Accountant' },
    ],
  };
  assert.deepEqual(filterJobVacancy({ ...vacancy, location: '' }, p), {
    state: 'reject',
    reasons: ['Не выполнено ограничение title contains Accountant'],
  });
});
