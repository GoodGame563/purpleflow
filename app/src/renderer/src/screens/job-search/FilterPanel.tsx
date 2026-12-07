import { useState } from 'react';
import type { JobProfile, JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import type { JobAnalysisVacancy } from '../../../../../../core/src/model/job-search-vacancy.js';
import { filterJobVacancy } from '../../../../../../core/src/jobs/vacancy-filter.js';
import { Field } from '../../components/ui';

const profileKey = (profile: JobProfile) => JSON.stringify([profile.id, profile.version]);
const vacancyKey = ({ reference }: JobAnalysisVacancy) =>
  JSON.stringify([reference.sourceId, reference.accountId, reference.id, reference.version]);
const labels = { pass: 'Подходит по правилам', reject: 'Отсеяно', unknown: 'Неизвестно — нужна проверка' };
const fields = { title: 'Вакансия', company: 'Компания', location: 'Место работы', employment: 'Занятость' };
const operators = { contains: 'содержит', equals: 'совпадает', excludes: 'не содержит' };

/** Local presentation of retained data. It has no model, import or mutation port. */
export function FilterPanel({
  profiles,
  vacancies,
  connections,
}: {
  profiles: JobProfile[];
  vacancies: JobAnalysisVacancy[];
  connections: JobWorkspaceView['connections'];
}) {
  const [selectedProfile, setProfile] = useState('');
  const [selectedVacancy, setVacancy] = useState('');
  const [showRejected, setShowRejected] = useState(false);
  const profile = profiles.find((item) => profileKey(item) === selectedProfile);
  const rows = profile ? vacancies.map((vacancy) => ({ vacancy, result: filterJobVacancy(vacancy, profile) })) : [];
  const selected = rows.find((row) => vacancyKey(row.vacancy) === selectedVacancy);
  const counts = { pass: 0, reject: 0, unknown: 0 };
  for (const row of rows) counts[row.result.state]++;

  return (
    <section className="job-panel" aria-label="Формальный отбор вакансий">
      <h2>Отбор сохранённых вакансий</h2>
      <p className="job-muted">
        Проверяются только обязательные ограничения выбранной сохранённой версии профиля. Заметки, предпочтения и несохранённые изменения не
        исключают вакансии. Это проверка правил, а не оценка модели; модель не вызывается.
      </p>
      <Field label="Сохранённый профиль для отбора">
        <select
          value={profile ? selectedProfile : ''}
          onChange={(event) => {
            setProfile(event.target.value);
            setVacancy('');
          }}
        >
          <option value="">Выберите профиль и версию</option>
          {profiles.map((item) => (
            <option key={profileKey(item)} value={profileKey(item)}>
              {item.name} · версия {item.version} · {item.id}
            </option>
          ))}
        </select>
      </Field>
      {!profile ? (
        <p role="status">
          {selectedProfile
            ? 'Ранее выбранная версия профиля недоступна. Выберите сохранённую версию заново.'
            : profiles.length
              ? 'Выберите сохранённую версию профиля, чтобы применить её правила.'
              : 'Сначала сохраните профиль поиска. Отбор ещё не выполнен.'}
        </p>
      ) : connections.state !== 'available' ? (
        <p role="status">Список сохранённых вакансий недоступен. {connections.reason} Отбор ещё не выполнен.</p>
      ) : (
        <>
          <p>
            Применён профиль: {profile.name} · версия {profile.version} · {profile.id}.
          </p>
          {profile.constraints.length ? (
            <ul aria-label="Применённые ограничения">
              {profile.constraints.map((rule, index) => (
                <li key={index}>
                  {fields[rule.field]} {operators[rule.operator]} «{rule.value}»
                </li>
              ))}
            </ul>
          ) : (
            <p>В этой версии нет обязательных ограничений: все сохранённые вакансии проходят формальный отбор.</p>
          )}
          <p role="status" aria-label="Результат формального отбора">
            Подходят: {counts.pass} · Отсеяны: {counts.reject} · Неизвестно: {counts.unknown}
          </p>
          <label className="job-check">
            <input
              type="checkbox"
              checked={showRejected}
              onChange={(event) => {
                setShowRejected(event.target.checked);
                if (!event.target.checked && selected?.result.state === 'reject') setVacancy('');
              }}
            />
            Показать отсеянные ({counts.reject})
          </label>
          {!vacancies.length && <p>Сохранённых вакансий пока нет. Открытие отбора не запускает сбор.</p>}
          <div className="job-columns">
            <div className="job-list" aria-label="Вакансии после формального отбора">
              {rows
                .filter((row) => showRejected || row.result.state !== 'reject')
                .map(({ vacancy, result }) => (
                  <button
                    type="button"
                    key={vacancyKey(vacancy)}
                    aria-pressed={selectedVacancy === vacancyKey(vacancy)}
                    onClick={() => setVacancy(vacancyKey(vacancy))}
                  >
                    <strong>{vacancy.title || 'Название не указано'}</strong>
                    <small>
                      {vacancy.reference.sourceId} / {vacancy.reference.accountId} · {vacancy.reference.id} · версия{' '}
                      {vacancy.reference.version}
                    </small>
                    <small>{labels[result.state]}</small>
                    {result.reasons.map((reason, index) => (
                      <small key={index}>{reason}</small>
                    ))}
                  </button>
                ))}
              {!!vacancies.length && !counts.pass && !counts.unknown && !showRejected && (
                <p>Все вакансии отсеяны. Включите показ отсеянных, чтобы проверить причины.</p>
              )}
            </div>
            <div aria-label="Выбранная сохранённая вакансия">
              {selected ? (
                <>
                  <h3>{selected.vacancy.title || 'Название не указано'}</h3>
                  <p>{labels[selected.result.state]}</p>
                  <dl>
                    <dt>Источник / аккаунт</dt>
                    <dd>
                      {selected.vacancy.reference.sourceId} / {selected.vacancy.reference.accountId}
                    </dd>
                    <dt>ID / версия вакансии</dt>
                    <dd>
                      {selected.vacancy.reference.id} / {selected.vacancy.reference.version}
                    </dd>
                    <dt>Компания</dt>
                    <dd>{selected.vacancy.company || 'Не указана'}</dd>
                    <dt>Место работы</dt>
                    <dd>{selected.vacancy.location || 'Не указано'}</dd>
                    <dt>Занятость</dt>
                    <dd>{selected.vacancy.employment || 'Не указана'}</dd>
                  </dl>
                  {selected.result.reasons.length ? (
                    <ul>
                      {selected.result.reasons.map((reason, index) => (
                        <li key={index}>{reason}</li>
                      ))}
                    </ul>
                  ) : (
                    <p>Все обязательные ограничения выполнены.</p>
                  )}
                  <p className="job-fact-text">{selected.vacancy.text || 'Текст не сохранён.'}</p>
                </>
              ) : (
                <p role="status">
                  {selectedVacancy
                    ? 'Выбранная версия вакансии больше не доступна. Выберите сохранённую версию заново.'
                    : 'Выберите вакансию, чтобы увидеть сохранённую версию и причины отбора.'}
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
