import { useEffect, useState } from 'react';
import type { JobWorkspaceView } from '../../../../../../core/src/model/job-search.js';
import type { JobAnalysisHistory } from '../../../../../../core/src/model/job-search-analysis.js';
import { Button, Field, Input } from '../../components/ui';
import { latest, refKey } from './draft';
import type { JobApply } from './JobSearchScreen';
import { analysisInputLabel } from './analysis-labels';
const taskLabels = {
  evaluateVacancy: 'Оценка вакансии',
  adaptResume: 'Вариант резюме',
  interpretProfile: 'Структура заметок',
  proposeSource: 'Предложение подключения',
};
const fieldLabels = { title: 'Вакансия', company: 'Компания', location: 'Место работы', employment: 'Занятость' };
const operators = { contains: 'содержит', equals: 'совпадает с', excludes: 'не содержит' };

export function AnalysisPanel({ view, apply, onUse }: { view: JobWorkspaceView; apply: JobApply; onUse(entry: JobAnalysisHistory): void }) {
  const [profileKey, setProfile] = useState('');
  const [resumeKey, setResume] = useState('');
  const [vacancyKey, setVacancy] = useState('');
  const [facts, setFacts] = useState<string[]>([]);
  const [notes, setNotes] = useState(false);
  const [url, setUrl] = useState('');
  const [operations, setOperations] = useState<string[]>(['search']);
  const [selectionNotice, setSelectionNotice] = useState('');
  const profiles = latest(view.profiles);
  const selectableFacts = latest(view.facts).filter((fact) => fact.confirmed);
  const profile = profiles.find((item) => refKey(item) === profileKey);
  const resume = view.documents.find((item) => refKey(item) === resumeKey);
  const vacancy = view.vacancies.find((item) => JSON.stringify(item.reference) === vacancyKey);
  const enabled = view.model.state === 'available';
  const staleFacts = facts.some((key) => !selectableFacts.some((fact) => refKey(fact) === key));
  useEffect(() => {
    let cleared = false;
    if (profileKey && !latest(view.profiles).some((item) => refKey(item) === profileKey)) {
      setProfile('');
      setNotes(false);
      cleared = true;
    }
    const confirmed = latest(view.facts).filter((item) => item.confirmed);
    const retained = facts.filter((key) => confirmed.some((fact) => refKey(fact) === key));
    if (retained.length !== facts.length) {
      setFacts(retained);
      cleared = true;
    }
    if (vacancyKey && !view.vacancies.some((item) => JSON.stringify(item.reference) === vacancyKey)) {
      setVacancy('');
      cleared = true;
    }
    if (cleared) setSelectionNotice('Выбранные сведения изменились. Устаревший выбор снят; проверьте версии перед новым запросом.');
  }, [profileKey, facts, vacancyKey, view.profiles, view.facts, view.vacancies]);
  return (
    <div>
      <section className="job-panel">
        <h2>Содержательная помощь</h2>
        {selectionNotice && (
          <p role="status" className="job-alert">
            {selectionNotice}
          </p>
        )}
        <p>{view.model.reason}</p>
        <p className="job-muted">
          В задание передаются выбранные ниже материалы. Неизменные входы используют сохранённый результат. Предложения не меняют опыт,
          обязательные фильтры или права отправки.
        </p>
        <div className="job-two-fields">
          <Field label="Версия профиля">
            <select
              value={profileKey}
              onChange={(e) => {
                setProfile(e.target.value);
                setNotes(false);
                setSelectionNotice('');
              }}
            >
              <option value="">Выберите профиль</option>
              {latest(view.profiles).map((value) => (
                <option value={refKey(value)} key={refKey(value)}>
                  {value.name} · v{value.version}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Сохранённая вакансия">
            <select value={vacancyKey} onChange={(e) => setVacancy(e.target.value)}>
              <option value="">Выберите вакансию</option>
              {view.vacancies.map((value) => (
                <option value={JSON.stringify(value.reference)} key={JSON.stringify(value.reference)}>
                  {value.title} · {value.company}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {!view.vacancies.length && (
          <p className="job-muted">
            После разрешённого импорта здесь появятся вакансии. Отсутствие подключения не мешает редактировать профиль и резюме.
          </p>
        )}
        <label className="job-check">
          <input type="checkbox" checked={notes} onChange={(e) => setNotes(e.target.checked)} />
          Передать выбранной задаче свободные заметки этого профиля
        </label>
        {profile && notes && <blockquote>{profile.notes || 'В этом профиле нет заметок.'}</blockquote>}
        <div className="job-actions">
          <Button
            type="button"
            disabled={!enabled || !profile || !vacancy}
            onClick={() => {
              if (profile && vacancy)
                void apply({
                  kind: 'evaluateVacancy',
                  profile: { id: profile.id, version: profile.version },
                  vacancy: vacancy.reference,
                  includeNotes: notes,
                });
            }}
          >
            Оценить вакансию
          </Button>
          <Button
            type="button"
            disabled={!enabled || !profile}
            onClick={() => {
              if (profile) void apply({ kind: 'interpretProfile', profile: { id: profile.id, version: profile.version } });
            }}
          >
            Предложить структуру заметок профиля
          </Button>
        </div>
        <p className="job-muted">
          «Предложить структуру» передаёт заметки выбранного профиля для их разбора. Полученные ограничения сначала показываются как
          предложения.
        </p>
        <h3>Вариант резюме под вакансию</h3>
        <Field label="Сохранённая основа">
          <select value={resumeKey} onChange={(e) => setResume(e.target.value)}>
            <option value="">Выберите основу</option>
            {view.documents
              .filter((d) => d.kind !== 'cover-letter')
              .map((value) => (
                <option key={refKey(value)} value={refKey(value)}>
                  {value.title} · v{value.version}
                </option>
              ))}
          </select>
        </Field>
        <details>
          <summary>Подтверждённый опыт для этой задачи · {facts.length}</summary>
          {latest(view.facts)
            .filter((fact) => fact.confirmed)
            .map((fact) => (
              <label className="job-check" key={refKey(fact)}>
                <input
                  type="checkbox"
                  checked={facts.includes(refKey(fact))}
                  onChange={(e) => setFacts(e.target.checked ? [...facts, refKey(fact)] : facts.filter((key) => key !== refKey(fact)))}
                />
                {fact.title} · v{fact.version}
              </label>
            ))}
        </details>
        <Button
          type="button"
          disabled={!enabled || !profile || !vacancy || !resume || staleFacts}
          onClick={() => {
            if (profile && vacancy && resume && !staleFacts)
              void apply({
                kind: 'adaptResume',
                profile: { id: profile.id, version: profile.version },
                vacancy: vacancy.reference,
                resume: { id: resume.id, version: resume.version },
                facts: selectableFacts.filter((fact) => facts.includes(refKey(fact))).map(({ id, version }) => ({ id, version })),
                includeNotes: notes,
              });
          }}
        >
          Предложить вариант
        </Button>
      </section>
      <section className="job-panel">
        <h2>Новая площадка</h2>
        <p>
          Сначала проверьте готовые подключения. Если нужного пакета нет, модель может подготовить предложение интеграции; код пакета,
          проверка и подключение остаются отдельными шагами.
        </p>
        <Field label="Адрес площадки · HTTPS без паролей и параметров">
          <Input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
        </Field>
        <div className="job-actions">
          {Object.entries({
            search: 'Поиск',
            'read-recruiter-messages': 'Сообщения рекрутера',
            'read-mail': 'Почта',
            apply: 'Отклик',
            'update-resume': 'Обновление резюме',
          }).map(([key, label]) => (
            <label className="job-check" key={key}>
              <input
                type="checkbox"
                checked={operations.includes(key)}
                onChange={(e) => setOperations(e.target.checked ? [...operations, key] : operations.filter((op) => op !== key))}
              />
              {label}
            </label>
          ))}
        </div>
        <Button
          type="button"
          disabled={!enabled || !url || !operations.length}
          onClick={() => void apply({ kind: 'proposeSource', url, operations })}
        >
          Подготовить предложение интеграции
        </Button>
        <p className="job-muted">
          URL не даёт доступ к аккаунту. Вход, одноразовый код и CAPTCHA выполняет владелец. Предложение не является установленным
          адаптером.
        </p>
      </section>
      <section className="job-panel">
        <h2>Сохранённые результаты</h2>
        {!view.analyses.length && <p className="job-muted">Здесь будут предложения и оценки с версиями входов и измерениями вызова.</p>}
        {[...view.analyses].reverse().map((entry) => (
          <article className="job-resume-section" key={entry.id}>
            <h3>{entry.result.output.summary}</h3>
            <p className="job-muted">{analysisInputLabel(entry, view)}</p>
            <p className="job-muted">
              {taskLabels[entry.command.kind]} · {entry.result.cacheHit ? 'сохранённые входы' : 'новые входы'} · модельных вызовов:{' '}
              {entry.result.modelCalls ?? 'неизвестно'} · стоимость исходного анализа:{' '}
              {entry.result.measurement.costUsd === null ? 'неизвестна' : `$${entry.result.measurement.costUsd}`}
            </p>
            <p className="job-muted">Вызовов исполнителя исходного анализа: {entry.result.runnerCalls}</p>
            {entry.result.measurement.execution && (
              <details>
                <summary>Сведения исходного запуска</summary>
                <p>
                  Начало: {entry.result.measurement.execution.startedAt ?? 'неизвестно'} · окончание:{' '}
                  {entry.result.measurement.execution.finishedAt ?? 'неизвестно'}
                </p>
                <p>
                  Модель: {entry.result.measurement.execution.model ?? 'неизвестна'} · сессия:{' '}
                  {entry.result.measurement.execution.sessionId ?? 'неизвестна'}
                </p>
                <p>
                  Сообщённые исполнителем токены: вход {entry.result.measurement.execution.reportedUsage?.input ?? 'неизвестно'} · выход{' '}
                  {entry.result.measurement.execution.reportedUsage?.output ?? 'неизвестно'} · чтение кэша{' '}
                  {entry.result.measurement.execution.reportedUsage?.cacheRead ?? 'неизвестно'} · запись кэша{' '}
                  {entry.result.measurement.execution.reportedUsage?.cacheWrite ?? 'неизвестно'}
                </p>
                <p>
                  Инструменты:{' '}
                  {entry.result.measurement.execution.tools === null
                    ? 'сведения недоступны'
                    : entry.result.measurement.execution.tools.length
                      ? entry.result.measurement.execution.tools.map((tool) => `${tool.name}: ${tool.calls}`).join('; ')
                      : 'вызовы не сообщены'}
                </p>
              </details>
            )}
            {entry.lastRetrieval && (
              <p className="job-muted">
                Последнее получение: {entry.lastRetrieval.cacheHit ? 'из сохранённого результата' : 'новая генерация'} · новых модельных
                вызовов: {entry.lastRetrieval.modelCalls ?? 'неизвестно'} · вызовов исполнителя: {entry.lastRetrieval.runnerCalls}
              </p>
            )}
            {entry.result.output.score !== null && <p>Оценка: {entry.result.output.score}/100</p>}
            {entry.result.output.proposedConstraints.length > 0 && (
              <>
                <h4>Предложенные ограничения · ещё не применены</h4>
                <ul>
                  {entry.result.output.proposedConstraints.map((rule, index) => (
                    <li key={index}>
                      {fieldLabels[rule.field]} {operators[rule.operator]} {rule.value}
                    </li>
                  ))}
                </ul>
                <p className="job-muted">
                  Откройте редактор профиля, выберите предложение и исправьте условия перед сохранением. Здесь они не применяются
                  автоматически.
                </p>
                {entry.command.kind === 'interpretProfile' && (
                  <Button type="button" onClick={() => onUse(entry)}>
                    Открыть редактор профиля
                  </Button>
                )}
              </>
            )}
            {entry.result.output.unsupportedClaims.length > 0 && (
              <>
                <h4>Не хватает подтверждения</h4>
                <ul>
                  {entry.result.output.unsupportedClaims.map((claim, index) => (
                    <li key={index}>{claim}</li>
                  ))}
                </ul>
              </>
            )}
            {entry.result.output.sections.map((section, index) => (
              <div key={index}>
                <h4>{section.heading}</h4>
                <p style={{ whiteSpace: 'pre-wrap' }}>{section.text}</p>
                <small>Предложение · не подтверждено владельцем</small>
              </div>
            ))}
            {entry.command.kind === 'adaptResume' && entry.result.output.sections.length > 0 && (
              <Button type="button" onClick={() => onUse(entry)}>
                Открыть предложения в конструкторе
              </Button>
            )}
          </article>
        ))}
      </section>
    </div>
  );
}
