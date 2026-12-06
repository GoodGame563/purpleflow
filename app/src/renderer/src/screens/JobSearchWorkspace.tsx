import { useEffect, useState } from 'react';
import type { ProjectMembers } from '@purpleflow/core';
import { Briefcase } from 'lucide-react';
import { Button, Empty, Topbar } from '../components/ui';
import { bridge, cleanErr } from '../lib/api';
import { JobSearchScreen } from './job-search/JobSearchScreen';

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
        .filter((id) => projects.some((project) => project.projectId === id))
        .map((id) => (
          <div key={id} hidden={id !== projectId}>
            <JobSearchScreen projectId={id} api={bridge.core} />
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
