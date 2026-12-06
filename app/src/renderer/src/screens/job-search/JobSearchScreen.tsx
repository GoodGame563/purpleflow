import { useEffect, useState } from 'react';
import type {
  JobCommandInput,
  JobCommandResult,
  JobSearchApi,
  JobVersionRef,
  JobWorkspaceView,
} from '../../../../../../core/src/model/job-search.js';
import type { JobSourceRef } from '../../../../../../core/src/model/job-search-source-workspace.js';
import { JOB_SOURCE_OPERATIONS } from '../../../../../../core/src/model/job-search-source-workspace.js';
import { Button, Topbar } from '../../components/ui';
import { ProfileEditor, ExperienceEditor } from './ProfileEditors';
import { FilterPanel } from './FilterPanel';
import { DocumentEditor } from './DocumentEditor';
import { TemplateEditor } from './TemplateEditor';
import { executeJobCommand } from './operations';
import { AnalysisPanel } from './AnalysisPanel';
import { ApplicationPanel } from './Applications';
import { SourceOnboarding, SourceHistory, type JobSourceTaskTarget } from './SourceOnboarding';
import './job-search.css';

export type JobApply = (command: JobCommandInput) => Promise<JobVersionRef | null>;
type Tab = 'profile' | 'experience' | 'documents' | 'platforms' | 'analysis' | 'applications' | 'history';
const tabs: { id: Tab; label: string }[] = [
  { id: 'profile', label: 'Поиск' },
  { id: 'experience', label: 'Мой опыт' },
  { id: 'documents', label: 'Резюме и письма' },
  { id: 'platforms', label: 'Площадки' },
  { id: 'analysis', label: 'Помощь модели' },
  { id: 'applications', label: 'Отклики' },
  { id: 'history', label: 'История' },
];
const actions: Record<string, string> = {
  saveProfile: 'Профиль поиска',
  saveFact: 'Запись опыта',
  saveDocument: 'Версия документа',
  saveExportTemplate: 'Поля площадки',
  exportDocument: 'Экспорт документа',
  evaluateVacancy: 'Оценка вакансии',
  adaptResume: 'Предложение резюме',
  interpretProfile: 'Структура заметок',
  proposeSource: 'Предложение подключения',
  'reuse-analysis': 'Повторное использование анализа',
  prepareApplication: 'Подготовка отклика',
  'submitApplication.requested': 'Запрос передачи отклика',
  'decideApplication.requested': 'Решение по запросу разрешения',
  'reconcileApplication.requested': 'Запрос сверки отклика',
};

/** A new project resets every editor; an old pending read cannot populate the next project. */
type WorkspaceProps = {
  projectId: string;
  api: JobSearchApi;
  onOpenConnections?: (connectionId: string | null) => void;
  onOpenSourceRead?: (source: JobSourceRef, optionId: string) => void;
  onOpenSourceTask?: (task: JobSourceTaskTarget) => void;
};
export function JobSearchScreen(props: WorkspaceProps) {
  return <Workspace key={props.projectId} {...props} />;
}
function Workspace({ projectId, api, onOpenConnections, onOpenSourceRead, onOpenSourceTask }: WorkspaceProps) {
  const [view, setView] = useState<JobWorkspaceView | null>(null);
  const [tab, setTab] = useState<Tab>('profile');
  const [pendingProposal, setPendingProposal] = useState<{ id: string; request: number }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [refreshRequired, setRefreshRequired] = useState(true);
  useEffect(() => {
    let active = true;
    void api
      .getJobSearchWorkspace(projectId)
      .then((next) => {
        if (active) {
          setView(next);
          setRefreshRequired(false);
          setError('');
        }
      })
      .catch(() => {
        if (active) {
          setRefreshRequired(true);
          setError('Не удалось открыть данные поиска работы. Повторите загрузку.');
        }
      });
    return () => {
      active = false;
    };
  }, [api, projectId, reload]);
  const run = async (
    command: JobCommandInput,
    expectedRevision?: number,
  ): Promise<{ result: JobCommandResult; view: JobWorkspaceView | null } | null> => {
    if (!view || busy || refreshRequired) return null;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const {
        result,
        view: refreshed,
        refreshFailed,
      } = await executeJobCommand(api, projectId, expectedRevision ?? view.revision, command);
      if (refreshed) {
        setView(refreshed);
        setRefreshRequired(false);
      }
      if (refreshFailed) setRefreshRequired(true);
      if (!result.ok) {
        setError(result.message);
        return null;
      }
      if (refreshFailed) setError('Изменение сохранено, но список не обновился. Нажмите «Обновить».');
      if (result.exported) {
        const url = URL.createObjectURL(new Blob([result.exported.text], { type: result.exported.mime }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = result.exported.filename;
        try {
          anchor.click();
        } catch {
          setError('Документ сохранён, но файл не открылся. Повторите экспорт.');
        }
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setNotice('Файл подготовлен. Сохранённая версия документа осталась в истории.');
      } else if (result.application) setNotice('Состояние отклика обновлено. Итог отправки показан в его карточке.');
      else setNotice('Изменение сохранено. Предыдущие версии доступны в истории.');
      return { result, view: refreshed };
    } catch {
      if (['submitApplication', 'decideApplication', 'reconcileApplication'].includes(command.kind)) {
        setRefreshRequired(true);
        setError('Ответ на действие с откликом не получен. Исход неизвестен. Обновите и сверьте исходную операцию.');
      } else setError('Не удалось выполнить действие. Проверьте данные и повторите.');
      return null;
    } finally {
      setBusy(false);
    }
  };
  const apply: JobApply = async (command) => {
    const outcome = await run(command);
    return outcome?.result.ok ? outcome.result.reference : null;
  };
  const proposeSource = async (source: JobSourceRef) => {
    const records = view?.sourceWorkspace.sources.filter((item) => item.id === source.id) ?? [];
    const selected = records.find((item) => item.version === source.version);
    if (!selected || records.some((item) => item.version > source.version)) {
      setError('Версия источника изменилась. Выберите источник заново.');
      return;
    }
    const outcome = await run({ kind: 'proposeSource', url: selected.address, operations: [...selected.desiredOperations] });
    if (outcome?.result.ok && outcome.result.analysis && outcome.view)
      await run({ kind: 'linkSourceProposal', source, analysisKey: outcome.result.analysis.key }, outcome.view.revision);
  };
  return (
    <div className="screen job-search-screen">
      <Topbar title="Поиск работы" sub="Ваш опыт → версия под вакансию → проверенный отклик">
        <Button
          type="button"
          onClick={() => {
            setRefreshRequired(true);
            setReload((n) => n + 1);
          }}
          disabled={busy}
        >
          Обновить
        </Button>
      </Topbar>
      <div className="scroll">
        <div className="job-workspace">
          <nav className="job-tabs" aria-label="Разделы поиска работы">
            {tabs.map((item) => (
              <button key={item.id} type="button" aria-current={tab === item.id ? 'page' : undefined} onClick={() => setTab(item.id)}>
                {item.label}
              </button>
            ))}
          </nav>
          {error && (
            <div role="alert" className="job-alert">
              {error}
            </div>
          )}
          {notice && (
            <p role="status" className="job-notice">
              {notice}
            </p>
          )}
          {!view ? (
            <p>{error ? 'Данные не открыты.' : 'Открываем ваше рабочее пространство…'}</p>
          ) : (
            <fieldset disabled={busy || refreshRequired} className="job-fieldset">
              <div hidden={tab !== 'profile'}>
                <ProfileEditor
                  view={view}
                  apply={apply}
                  pendingProposalId={pendingProposal?.id}
                  pendingProposalRequest={pendingProposal?.request}
                  onProposalLoaded={() => setPendingProposal(undefined)}
                />
                <FilterPanel profiles={view.profiles} vacancies={view.vacancies} connections={view.connections} />
              </div>
              <div hidden={tab !== 'experience'}>
                <ExperienceEditor view={view} apply={apply} />
              </div>
              <div hidden={tab !== 'documents'}>
                <DocumentEditor
                  view={view}
                  apply={apply}
                  pendingProposalId={pendingProposal?.id}
                  pendingProposalRequest={pendingProposal?.request}
                  onProposalLoaded={() => setPendingProposal(undefined)}
                />
              </div>
              <div hidden={tab !== 'platforms'}>
                <SourceOnboarding
                  workspace={view.sourceWorkspaceView}
                  proposals={view.analyses.flatMap((entry) =>
                    entry.command.kind === 'proposeSource' &&
                    entry.command.operations.every((op) => JOB_SOURCE_OPERATIONS.some((value) => value === op))
                      ? [
                          {
                            key: entry.result.key,
                            label: entry.result.output.summary,
                            address: entry.command.url,
                            operations: entry.command.operations as (typeof JOB_SOURCE_OPERATIONS)[number][],
                          },
                        ]
                      : [],
                  )}
                  canPropose={view.model.state === 'available'}
                  onCommand={apply}
                  onPropose={proposeSource}
                  onOpenConnections={onOpenConnections}
                  onOpenRead={onOpenSourceRead}
                  onOpenTask={onOpenSourceTask}
                />
                <section className="job-panel">
                  <h2>Подключения</h2>
                  <p>{view.connections.reason}</p>
                  <p className="job-muted">
                    Адрес площадки сам по себе не даёт доступ. Поиск, сообщения и отправка проверяются отдельно. Пароли здесь не вводятся.
                  </p>
                </section>
                <TemplateEditor view={view} apply={apply} />
                <SourceHistory data={view.sourceWorkspace} />
              </div>
              <div hidden={tab !== 'analysis'}>
                <AnalysisPanel
                  view={view}
                  apply={apply}
                  onUse={(entry) => {
                    setPendingProposal((old) => ({ id: entry.id, request: (old?.request ?? 0) + 1 }));
                    setTab(entry.command.kind === 'interpretProfile' ? 'profile' : 'documents');
                  }}
                />
              </div>
              <div hidden={tab !== 'applications'}>
                <ApplicationPanel
                  workspace={view.applications}
                  vacancies={view.vacancies}
                  documents={view.documents}
                  templates={view.templates}
                  previews={view.previews}
                  onCommand={apply}
                />
              </div>
              {tab === 'history' && (
                <section className="job-panel">
                  <h2>История изменений</h2>
                  {view.history.length === 0 ? (
                    <p>Сохраните первый профиль или документ — здесь появится его история.</p>
                  ) : (
                    <ol className="job-history">
                      {[...view.history].reverse().map((entry) => (
                        <li key={entry.id}>
                          <span>{actions[entry.kind] ?? entry.kind}</span>
                          <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time>
                          <small>{entry.reference ? `${entry.reference.id} · версия ${entry.reference.version}` : ''}</small>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
              )}
            </fieldset>
          )}
        </div>
      </div>
    </div>
  );
}
