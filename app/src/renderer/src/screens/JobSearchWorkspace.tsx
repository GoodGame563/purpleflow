import { useCallback, useEffect, useRef, useState } from 'react';
import type { HarnessGraph, Json, ProjectMembers } from '@purpleflow/core';
import type { JobSourceRef } from '../../../../../core/src/model/job-search-source-workspace.js';
import { Briefcase } from 'lucide-react';
import { Button, Empty, Topbar } from '../components/ui';
import { bridge, cleanErr } from '../lib/api';
import { JobSearchScreen } from './job-search/JobSearchScreen';
import { JobSourceReadPanel } from './harness/JobSourceReadPanel';
import { ProgramAdapters } from './harness/ProgramAdapters';
import type { JobSourceTaskTarget } from './job-search/SourceOnboarding';
import { resolveJobSourceTask } from './job-search/open-source-task';
import { RunScreen } from './Run';

type ReadSelection = { source: JobSourceRef; optionId: string; key: string };
type TaskSelection = JobSourceTaskTarget & { key: string };
const saveRead = (root: string, workflow: HarnessGraph) => bridge.core.saveHarnessWorkflow(root, workflow);

function SourceRead({ projectId, selection, onBack }: { projectId: string; selection: ReadSelection; onBack(): void }) {
  const { id, version } = selection.source;
  const optionId = selection.optionId;
  const prepare = useCallback(
    async (input?: Json) => {
      const current = await bridge.core.getJobSearchWorkspace(projectId);
      const result = await bridge.core.applyJobSearchCommand(projectId, {
        kind: 'prepareSourceRead',
        source: { id, version },
        optionId,
        ...(input === undefined ? {} : { input }),
        expectedRevision: current.revision,
      });
      if (!result.ok) throw new Error(result.message);
      if (!result.sourceRead) throw new Error('Форма чтения недоступна');
      return result.sourceRead;
    },
    [projectId, id, version, optionId],
  );
  return <JobSourceReadPanel prepare={prepare} save={saveRead} onBack={onBack} />;
}

function SourceTask({ projectId, target, onBack }: { projectId: string; target: TaskSelection; onBack(): void }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof resolveJobSourceTask>> | null>(null);
  useEffect(() => {
    let active = true;
    void resolveJobSourceTask(projectId, target, bridge.core).then((value) => {
      if (active) setResult(value);
    });
    return () => {
      active = false;
    };
  }, [projectId, target]);
  return (
    <section>
      <Button onClick={onBack}>Вернуться к поиску работы</Button>
      {!result && <p role="status">Проверяем сохранённую задачу подготовки…</p>}
      {result?.state === 'unavailable' && (
        <p role="alert" className="harness-error">
          {result.message}
        </p>
      )}
      {result?.state === 'ready' && <RunScreen runId={result.id} />}
    </section>
  );
}

/** Keep explicitly opened editors mounted, including their unsaved public filters. */
function ProjectWorkspace({ projectId, memberRoot, active = true }: { projectId: string; memberRoot: string | null; active?: boolean }) {
  const [reads, setReads] = useState<ReadSelection[]>([]);
  const [selectedRead, setSelectedRead] = useState('');
  const [task, setTask] = useState<TaskSelection | null>(null);
  const [connectionsMounted, setConnectionsMounted] = useState(false);
  const [connectionsPath, setConnectionsPath] = useState<string | null>(null);
  const [connectionPanel, setConnectionPanel] = useState<{ connectionId: string | null; projectPath: string | null } | null>(null);
  const taskOpenSequence = useRef(0);
  const previousMemberRoot = useRef(memberRoot);
  const openRead = useCallback((source: JobSourceRef, optionId: string) => {
    const key = JSON.stringify([source.id, source.version, optionId]);
    setReads((current) => (current.some((item) => item.key === key) ? current : [...current, { source, optionId, key }]));
    setSelectedRead(key);
    setTask(null);
    setConnectionPanel(null);
  }, []);
  const openTask = useCallback((target: JobSourceTaskTarget) => {
    const key = JSON.stringify([target.kind, target.id, ++taskOpenSequence.current]);
    setTask({ ...target, key });
    setSelectedRead('');
    setConnectionPanel(null);
  }, []);
  const openConnections = useCallback(
    (connectionId: string | null) => {
      setConnectionsMounted(true);
      setConnectionsPath(memberRoot);
      setConnectionPanel({ connectionId, projectPath: memberRoot });
      setSelectedRead('');
      setTask(null);
    },
    [memberRoot],
  );
  const back = useCallback(() => {
    setSelectedRead('');
    setTask(null);
    setConnectionPanel(null);
  }, []);
  useEffect(() => {
    if (!active || previousMemberRoot.current !== memberRoot) setConnectionPanel(null);
    previousMemberRoot.current = memberRoot;
  }, [active, memberRoot]);
  return (
    <>
      <div hidden={!!selectedRead || !!task || !!connectionPanel}>
        <JobSearchScreen
          projectId={projectId}
          api={bridge.core}
          onOpenConnections={openConnections}
          onOpenSourceRead={openRead}
          onOpenSourceTask={openTask}
        />
      </div>
      {reads.map((selection) => (
        <div key={selection.key} hidden={selection.key !== selectedRead || !!connectionPanel}>
          <SourceRead projectId={projectId} selection={selection} onBack={back} />
        </div>
      ))}
      {active && task && <SourceTask key={task.key} projectId={projectId} target={task} onBack={back} />}
      {connectionsMounted && connectionsPath && (
        <div hidden={!connectionPanel || !active}>
          <section aria-label="Подключения проекта">
            <Button onClick={back}>Вернуться к поиску работы</Button>
            <ProgramAdapters
              key={connectionsPath}
              projectPath={connectionsPath}
              api={bridge.core}
              initialConnectionId={connectionPanel?.projectPath === connectionsPath ? connectionPanel.connectionId : undefined}
            />
          </section>
        </div>
      )}
      {connectionPanel && !connectionPanel.projectPath && active && (
        <section aria-label="Подключения проекта">
          <Button onClick={back}>Вернуться к поиску работы</Button>
          <p role="alert" className="harness-error">
            Для этого проекта не найден зарегистрированный корень участника. Подключения не открыты.
          </p>
        </section>
      )}
    </>
  );
}

/** Owner-only workspace selection. Stable project IDs, never a renderer-supplied data path. */
export function JobSearchWorkspaceScreen({ initialProjectId = '' }: { initialProjectId?: string }) {
  const [projects, setProjects] = useState<ProjectMembers[]>([]);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [openedProjects, setOpenedProjects] = useState<string[]>(initialProjectId ? [initialProjectId] : []);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    void bridge.core
      .listProjectMembers()
      .then((items) => {
        if (!active) return;
        setProjects(items);
        setOpenedProjects((opened) => opened.filter((id) => items.some((item) => item.projectId === id)));
        setProjectId((current) => (items.some((item) => item.projectId === current) ? current : ''));
      })
      .catch((error) => {
        if (active) setError(cleanErr(error));
      });
    return () => {
      active = false;
    };
  }, [reload]);
  const selected = projects.some((project) => project.projectId === projectId);
  return (
    <div className="screen">
      <Topbar title="Поиск работы" sub="Профиль поиска, опыт и версии документов хранятся в выбранном проекте.">
        <label>
          <span className="sr-only">Проект поиска работы</span>
          <select
            aria-label="Проект поиска работы"
            value={selected ? projectId : ''}
            onChange={(event) => {
              const next = event.target.value;
              setOpenedProjects((opened) => (next && !opened.includes(next) ? [...opened, next] : opened));
              setProjectId(next);
            }}
          >
            <option value="">{projects.length ? 'Выберите проект' : 'Нет подключённых проектов'}</option>
            {projects.map((project) => (
              <option key={project.projectId} value={project.projectId}>
                {project.members[0]?.root ?? project.projectId}
              </option>
            ))}
          </select>
        </label>
        <Button onClick={() => setReload((value) => value + 1)}>Обновить проекты</Button>
      </Topbar>
      {error && (
        <p role="alert" className="harness-error">
          {error}
        </p>
      )}
      {openedProjects
        .map((id) => projects.find((project) => project.projectId === id))
        .filter((project): project is ProjectMembers => !!project)
        .map((project) => (
          <div key={project.projectId} hidden={project.projectId !== projectId}>
            <ProjectWorkspace
              projectId={project.projectId}
              memberRoot={project.members[0]?.root ?? null}
              active={project.projectId === projectId}
            />
          </div>
        ))}
      {!selected && (
        <Empty icon={<Briefcase size={32} />} title="Подключите проект">
          Добавьте рабочую папку через раздел проектов, затем выберите её здесь.
        </Empty>
      )}
    </div>
  );
}
