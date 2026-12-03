import type { ProjectAccess, ProjectMembers, ProjectAccessLevel } from '@purpleflow/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/ui';
import { bridge, cleanErr } from '../../lib/api';

const STAGES = [
  ['planner', 'Подготовка'],
  ['executor', 'Исполнитель'],
  ['checks', 'Проверки'],
  ['reviewer', 'Ревью'],
  ['visual', 'Визуальная приёмка'],
  ['auditor', 'Аудит'],
] as const;
const LEVELS: ProjectAccessLevel[] = ['none', 'read', 'write'];
const LEVEL_LABEL: Record<ProjectAccessLevel, string> = { none: 'Нет доступа', read: 'Чтение', write: 'Запись' };

function PermissionSelect({
  label,
  value,
  onLevel,
}: {
  label: string;
  value: ProjectAccessLevel;
  onLevel: (level: ProjectAccessLevel) => void;
}) {
  const openingValue = useRef<ProjectAccessLevel | null>(null);
  return (
    <select
      aria-label={label}
      value={value}
      onPointerDown={(event) => {
        if (event.button === 0) openingValue.current = value;
      }}
      onKeyDown={(event) => {
        if (event.currentTarget.matches(':open')) return;
        const opens =
          (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) ||
          event.key === 'F4' ||
          event.key === ' ' ||
          event.key === 'Enter';
        openingValue.current = opens ? value : null;
      }}
      onKeyUp={(event) => {
        const start = openingValue.current;
        // The native popup can still match :open during the Escape keyup that
        // carries its final input/change event. Reconcile that cancel signal first.
        if (event.key === 'Escape' && start !== null) {
          openingValue.current = null;
          onLevel(start);
          return;
        }
        if (event.currentTarget.matches(':open')) return;
        openingValue.current = null;
      }}
      onBlur={() => {
        openingValue.current = null;
      }}
      onChange={(event) => onLevel(event.currentTarget.value as ProjectAccessLevel)}
    >
      {LEVELS.map((level) => (
        <option key={level} value={level}>
          {LEVEL_LABEL[level]}
        </option>
      ))}
    </select>
  );
}

export function ProjectRegistryPanel({ repo }: { repo: string }) {
  const [projects, setProjects] = useState<ProjectMembers[]>([]);
  const [selected, setSelected] = useState('');
  const [access, setAccess] = useState<ProjectAccess | null>(null);
  const [name, setName] = useState('');
  const [direction, setDirection] = useState('code');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showAccessScrollHint, setShowAccessScrollHint] = useState(false);
  const accessScrollRef = useRef<HTMLDivElement>(null);
  const current = useMemo(() => projects.find((p) => p.projectId === selected) ?? null, [projects, selected]);

  const refresh = useCallback(async () => {
    const list = await bridge.core.listProjectMembers();
    setProjects(list);
    if (selected && !list.some((p) => p.projectId === selected)) setSelected('');
  }, [selected]);
  useEffect(() => {
    void refresh().catch((e) => setError(cleanErr(e)));
  }, [refresh]);
  useEffect(() => {
    if (!selected) {
      setAccess(null);
      return;
    }
    void bridge.core
      .getProjectAccess(selected)
      .then(setAccess)
      .catch((e) => setError(cleanErr(e)));
  }, [selected]);
  useEffect(() => {
    const node = accessScrollRef.current;
    if (!node) {
      setShowAccessScrollHint(false);
      return;
    }
    const updateOverflow = () => setShowAccessScrollHint(node.scrollWidth > node.clientWidth + 1);
    updateOverflow();
    const observer = new ResizeObserver(updateOverflow);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [current?.projectId, current?.members.length]);

  const run = async (fn: () => Promise<unknown>, message: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      await refresh();
      setNotice(message);
    } catch (e) {
      setError(cleanErr(e));
    } finally {
      setBusy(false);
    }
  };
  const createChild = async () => {
    if (!name.trim()) {
      setError('Укажите имя папки проекта');
      return;
    }
    const parent = await bridge.pickFolder('Выберите родительскую папку');
    if (!parent) return;
    await run(async () => {
      const created = await bridge.core.createProject({ parent, name: name.trim(), direction });
      setSelected(created.projectId);
    }, 'Дочерний Git-проект создан и зарегистрирован.');
    setName('');
  };
  const attachRepo = async () => {
    await run(
      async () => setSelected((await bridge.core.attachProject(repo)).projectId),
      'Репозиторий подключён как отдельный проект Harness.',
    );
  };
  const addMember = async () => {
    if (!current) {
      setError('Сначала выберите проект в реестре');
      return;
    }
    const root = await bridge.pickFolder('Выберите корень Git-репозитория');
    if (!root) return;
    await run(async () => {
      const updated = await bridge.core.changeMembers(current.projectId, current.version, [...current.members.map((m) => m.root), root]);
      setProjects((all) => all.map((p) => (p.projectId === updated.projectId ? updated : p)));
      setAccess(await bridge.core.getProjectAccess(updated.projectId));
    }, 'Участник добавлен. Его права по умолчанию отсутствуют.');
  };
  const removeMember = async (memberRoot: string) => {
    if (!current) return;
    await run(async () => {
      const updated = await bridge.core.changeMembers(
        current.projectId,
        current.version,
        current.members.filter((m) => m.root !== memberRoot).map((m) => m.root),
      );
      setAccess(await bridge.core.getProjectAccess(updated.projectId));
      return updated;
    }, 'Состав проекта обновлён; доступ удалённого участника отозван.');
  };
  const setLevel = (stage: string, repoId: string, level: ProjectAccessLevel) => {
    setAccess((a) => {
      if (!a) return a;
      const stages = { ...a.stages, [stage]: { ...(a.stages[stage] ?? {}) } };
      if (level === 'none') delete stages[stage][repoId];
      else stages[stage][repoId] = level;
      return { ...a, stages };
    });
  };
  const saveAccess = async () => {
    if (!access || !current) return;
    await run(
      async () =>
        setAccess(await bridge.core.saveProjectAccess(current.projectId, access.memberVersion, access.accessVersion, access.stages)),
      'Права этапов сохранены.',
    );
  };

  return (
    <section className="panel overview-card project-registry">
      <h3>Проекты Harness</h3>
      <p className="muted">Реестр хранится в данных владельца. Старые настройки соседних репозиториев не выдают доступ.</p>
      <div className="project-registry-actions">
        <label>
          Создать дочернюю папку
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Имя папки" />
          <select value={direction} onChange={(e) => setDirection(e.target.value)} aria-label="Направление проекта">
            <option value="code">Код</option>
            <option value="jobs">Поиск работы</option>
            <option value="investments">Инвестиции</option>
          </select>
          <Button disabled={busy || !name.trim()} onClick={() => void createChild()}>
            Создать
          </Button>
        </label>
        <div>
          <strong>Подключить репозиторий</strong>
          <p className="muted">Текущая папка станет отдельным зарегистрированным проектом.</p>
          <Button disabled={busy} onClick={() => void attachRepo()}>
            Подключить текущую папку
          </Button>
        </div>
        <div>
          <strong>Добавить участника</strong>
          <p className="muted">Выберите проект ниже, затем укажите ещё один Git-репозиторий.</p>
          <Button disabled={busy || !current} onClick={() => void addMember()}>
            Добавить репозиторий
          </Button>
        </div>
      </div>
      {projects.length > 0 && (
        <label className="project-registry-select">
          Зарегистрированный проект
          <select value={selected} onChange={(e) => setSelected(e.target.value)}>
            <option value="">Выберите проект…</option>
            {projects.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.members.map((m) => m.root.split(/[\\/]/).filter(Boolean).at(-1)).join(' + ')}
              </option>
            ))}
          </select>
        </label>
      )}
      {current && (
        <>
          <div className="project-registry-members">
            <strong>Участники и физические корни</strong>
            {current.members.map((m) => (
              <div key={m.repoId} className="project-registry-member">
                <code title={m.root}>{m.root}</code>
                <span className="muted">repo {m.repoId.slice(0, 8)}</span>
                {current.members.length > 1 && (
                  <button className="link" aria-label={`Удалить участника ${m.root}`} onClick={() => void removeMember(m.root)}>
                    Удалить участника
                  </button>
                )}
              </div>
            ))}
          </div>
          {access && (
            <div className="project-access-wrap">
              <strong>Права по этапам</strong>
              <div
                className="project-access-scroll"
                role="region"
                aria-label="Права участников проекта по этапам, прокручиваемая таблица"
                tabIndex={0}
                ref={accessScrollRef}
                onKeyDown={(event) => {
                  if (event.target === event.currentTarget && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
                    event.preventDefault();
                    event.currentTarget.scrollBy({ left: event.key === 'ArrowRight' ? 120 : -120 });
                  }
                }}
              >
                <div className="project-access-table" role="table" aria-label="Права участников проекта по этапам">
                  <div
                    className="project-access-row is-head"
                    role="row"
                    style={{ gridTemplateColumns: `minmax(130px, 1.2fr) repeat(${current.members.length}, minmax(110px, 1fr))` }}
                  >
                    <span role="columnheader">Этап</span>
                    {current.members.map((m) => (
                      <span key={m.repoId} role="columnheader" title={m.root} aria-label={m.root}>
                        {m.root.split(/[\\/]/).filter(Boolean).at(-1)}
                      </span>
                    ))}
                  </div>
                  {STAGES.map(([stage, label]) => (
                    <div
                      className="project-access-row"
                      role="row"
                      key={stage}
                      style={{ gridTemplateColumns: `minmax(130px, 1.2fr) repeat(${current.members.length}, minmax(110px, 1fr))` }}
                    >
                      <span role="rowheader">{label}</span>
                      {current.members.map((m) => (
                        <div key={m.repoId} role="cell">
                          <PermissionSelect
                            key={current.projectId}
                            label={`${label}, ${m.root}`}
                            value={access.stages[stage]?.[m.repoId] ?? 'none'}
                            onLevel={(level) => setLevel(stage, m.repoId, level)}
                          />
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
              {showAccessScrollHint && (
                <p className="project-access-scroll-hint" role="status">
                  Прокрутите таблицу по горизонтали, чтобы увидеть все репозитории.
                </p>
              )}
              <Button disabled={busy} onClick={() => void saveAccess()}>
                Сохранить права
              </Button>
            </div>
          )}
        </>
      )}
      {error && (
        <p className="actionbar-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="muted" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
