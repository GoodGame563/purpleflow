import { useCallback, useEffect, useRef, useState } from 'react';
import { Globe } from 'lucide-react';
import type { ProjectMembers } from '@purpleflow/core';
import type { SiteBrief } from '../../../../../core/src/model/site-automation.js';
import type { SiteTaskRef } from '../../../../../core/src/model/site-automation-tasks.js';
import { Button, Empty, Topbar } from '../components/ui';
import { bridge, cleanErr } from '../lib/api';
import { SiteAutomationWizard } from './site-automations/SiteAutomationWizard';
import { resolveSiteAutomationTask } from './site-automations/open-site-task';
import { RunScreen } from './Run';

type Target = { ref: SiteTaskRef; key: number };
function SiteTask({ projectId, target, back }: { projectId: string; target: Target; back(): void }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof resolveSiteAutomationTask>> | null>(null);
  useEffect(() => {
    let active = true;
    void resolveSiteAutomationTask(projectId, target.ref, bridge.core).then((value) => {
      if (active) setResult(value);
    });
    return () => {
      active = false;
    };
  }, [projectId, target]);
  return (
    <section>
      <Button onClick={back}>Вернуться к автоматизации сайта</Button>
      {!result && <p role="status">Проверяем сохранённую кодовую задачу…</p>}
      {result?.state === 'unavailable' && (
        <p role="alert" className="harness-error">
          {result.message}
        </p>
      )}
      {result?.state === 'ready' && <RunScreen runId={result.id} />}
    </section>
  );
}
function ProjectSites({ projectId, active }: { projectId: string; active: boolean }) {
  const [target, setTarget] = useState<Target | null>(null);
  const opens = useRef(0);
  const prepare = useCallback((brief: SiteBrief) => bridge.core.prepareSiteAutomation(projectId, brief.id, brief.revision), [projectId]);
  const lookup = useCallback((ref: SiteTaskRef) => bridge.core.lookupSiteAutomationTask(projectId, ref), [projectId]);
  const open = useCallback((ref: SiteTaskRef) => setTarget({ ref: { ...ref }, key: ++opens.current }), []);
  return (
    <>
      <div hidden={Boolean(target)}>
        <SiteAutomationWizard
          projectId={projectId}
          active={active}
          api={bridge.core}
          onPrepare={prepare}
          onLookup={lookup}
          onOpenTask={open}
        />
      </div>
      {active && target && <SiteTask key={target.key} projectId={projectId} target={target} back={() => setTarget(null)} />}
    </>
  );
}
/** Owner projects only; opening this screen never prepares code or invokes a site. */
export function SiteAutomationWorkspaceScreen({ initialProjectId = '' }: { initialProjectId?: string }) {
  const [projects, setProjects] = useState<ProjectMembers[]>([]),
    [projectId, setProjectId] = useState(initialProjectId),
    [opened, setOpened] = useState<string[]>(initialProjectId ? [initialProjectId] : []),
    [error, setError] = useState(''),
    [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setError('');
    void bridge.core
      .listProjectMembers()
      .then((rows) => {
        if (!active) return;
        setProjects(rows);
        setOpened((current) => current.filter((id) => rows.some((row) => row.projectId === id)));
        setProjectId((current) => (rows.some((row) => row.projectId === current) ? current : ''));
      })
      .catch((failure) => {
        if (active) setError(cleanErr(failure));
      });
    return () => {
      active = false;
    };
  }, [reload]);
  const selected = projects.some((project) => project.projectId === projectId);
  return (
    <div className="screen">
      <Topbar
        title="Автоматизации сайтов"
        sub="Заявка, отдельная кодовая задача и проверенный код. Подключение и права операций задаются отдельно."
      >
        <label>
          <span className="sr-only">Проект автоматизации сайта</span>
          <select
            aria-label="Проект автоматизации сайта"
            value={selected ? projectId : ''}
            onChange={(event) => {
              const next = event.target.value;
              setOpened((current) => (next && !current.includes(next) ? [...current, next] : current));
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
      {opened
        .filter((id) => projects.some((project) => project.projectId === id))
        .map((id) => (
          <div key={id} hidden={id !== projectId}>
            <ProjectSites projectId={id} active={id === projectId} />
          </div>
        ))}
      {!selected && (
        <Empty icon={<Globe size={32} />} title="Выберите подключённый проект">
          Добавьте рабочую папку через раздел проектов, затем выберите её здесь.
        </Empty>
      )}
    </div>
  );
}
