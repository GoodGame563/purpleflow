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
  disabled,
}: {
  label: string;
  value: ProjectAccessLevel;
  onLevel: (level: ProjectAccessLevel) => void;
  disabled: boolean;
}) {
  type Interaction = { opening: ProjectAccessLevel; preview: ProjectAccessLevel; label: string; element: HTMLSelectElement };
  const element = useRef<HTMLSelectElement | null>(null);
  const interaction = useRef<Interaction | null>(null);
  const cancelled = useRef<Interaction | null>(null);
  const detach = useRef<(() => void) | null>(null);
  const alive = useRef(false);
  const latest = useRef({ label, value, onLevel, disabled });
  latest.current = { label, value, onLevel, disabled };
  const finish = useCallback(() => {
    detach.current?.();
    detach.current = null;
    interaction.current = null;
  }, []);
  const invalidate = useCallback(() => {
    finish();
    cancelled.current = null;
  }, [finish]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      invalidate();
    };
  }, [invalidate]);
  useEffect(() => invalidate, [label, disabled, invalidate]);

  const owns = (session: Interaction) =>
    alive.current &&
    !latest.current.disabled &&
    session.label === latest.current.label &&
    session.element === element.current &&
    session.element.isConnected;
  const begin = (target: HTMLSelectElement) => {
    if (!alive.current || disabled || target !== element.current) return;
    if (interaction.current && owns(interaction.current)) return;
    invalidate();
    const session: Interaction = { opening: value, preview: value, label, element: target };
    interaction.current = session;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || interaction.current !== session) return;
      const eventTarget = event.target as HTMLSelectElement | null;
      if (eventTarget?.tagName === 'SELECT' && eventTarget !== target) {
        invalidate();
        return;
      }
      if (!owns(session)) {
        invalidate();
        return;
      }
      finish();
      // A late native change belongs to this cancelled gesture, not a new edit.
      cancelled.current = session;
      latest.current.onLevel(session.opening);
    };
    // Native popup keyup need not bubble through React's delegated root.
    // This listener exists only for this select's active gesture and consumes no command.
    window.addEventListener('keyup', cancel, { capture: true, passive: true });
    detach.current = () => window.removeEventListener('keyup', cancel, true);
  };
  return (
    <select
      ref={element}
      aria-label={label}
      value={value}
      disabled={disabled}
      onPointerDown={(event) => {
        if (event.button === 0) begin(event.currentTarget);
      }}
      onKeyDown={(event) => {
        const opens =
          (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) ||
          event.key === 'F4' ||
          event.key === ' ' ||
          event.key === 'Enter';
        if (opens) begin(event.currentTarget);
        else if (!interaction.current && event.key !== 'Escape') cancelled.current = null;
      }}
      onClick={(event) => {
        // Windows native Enter and option clicks deliver this closing click;
        // the opening pointer click has button 0 and must retain the snapshot.
        if (event.nativeEvent.button === -1 && interaction.current && owns(interaction.current)) invalidate();
      }}
      onBlur={finish}
      onFocus={() => {
        // Refocusing starts a fresh accessibility/native selection action.
        cancelled.current = null;
      }}
      onChange={(event) => {
        if (!alive.current || latest.current.disabled || event.currentTarget !== element.current || !event.currentTarget.isConnected)
          return;
        const next = event.currentTarget.value as ProjectAccessLevel;
        const cancelledSession = cancelled.current;
        cancelled.current = null;
        if (cancelledSession && owns(cancelledSession)) {
          if (next === cancelledSession.opening) return;
          if (next === cancelledSession.preview) {
            latest.current.onLevel(cancelledSession.opening);
            return;
          }
        }
        const active = interaction.current;
        if (active && owns(active)) active.preview = next;
        latest.current.onLevel(next);
      }}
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
  const selectedOwner = useRef({ id: '', generation: 0 });
  const mounted = useRef(true);
  const accessRequest = useRef(0);
  const operation = useRef(0);
  const activeOperation = useRef(false);
  const folderPending = useRef(false);
  const listRequest = useRef(0);
  const listRefresh = useRef<{ id: string; generation: number; request: number; promise: Promise<boolean> } | null>(null);
  const nameRevision = useRef(0);
  const current = useMemo(() => projects.find((p) => p.projectId === selected) ?? null, [projects, selected]);

  type Ticket = { id: string; generation: number };
  const owns = useCallback(
    (ticket: Ticket) => mounted.current && selectedOwner.current.id === ticket.id && selectedOwner.current.generation === ticket.generation,
    [],
  );
  const ticketNow = useCallback((): Ticket => ({ ...selectedOwner.current }), []);
  const selectProject = useCallback((id: string) => {
    if (selectedOwner.current.id === id) return;
    selectedOwner.current = { id, generation: selectedOwner.current.generation + 1 };
    accessRequest.current++;
    operation.current++;
    activeOperation.current = false;
    setBusy(false);
    setSelected(id);
    setAccess(null);
    setError('');
    setNotice('');
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      selectedOwner.current = { ...selectedOwner.current, generation: selectedOwner.current.generation + 1 };
    };
  }, []);

  const refresh = useCallback(
    async (ticket: Ticket): Promise<boolean> => {
      if (!owns(ticket)) return false;
      const pending = listRefresh.current;
      if (pending?.id === ticket.id && pending.generation === ticket.generation && pending.request === listRequest.current)
        return pending.promise;
      const request = ++listRequest.current;
      const promise = (async () => {
        try {
          const list = await bridge.core.listProjectMembers();
          if (!owns(ticket) || request !== listRequest.current) return false;
          setProjects(list);
          if (ticket.id && !list.some((p) => p.projectId === ticket.id) && owns(ticket)) selectProject('');
          return true;
        } catch (e) {
          if (owns(ticket) && request === listRequest.current) {
            setError(cleanErr(e));
          }
          return false;
        } finally {
          if (listRefresh.current?.request === request) listRefresh.current = null;
        }
      })();
      listRefresh.current = { id: ticket.id, generation: ticket.generation, request, promise };
      return promise;
    },
    [owns, selectProject],
  );
  const invalidateList = () => {
    listRequest.current++;
    listRefresh.current = null;
  };
  useEffect(() => {
    const ticket = ticketNow();
    void refresh(ticket);
  }, [refresh, selected, owns, ticketNow]);
  useEffect(() => {
    const ticket = ticketNow();
    const request = ++accessRequest.current;
    setAccess(null);
    if (!ticket.id) {
      setAccess(null);
      return;
    }
    void bridge.core
      .getProjectAccess(ticket.id)
      .then((reply) => {
        if (!owns(ticket) || request !== accessRequest.current) return;
        if (reply.projectId !== ticket.id) {
          setError('Не удалось подтвердить права выбранного проекта');
          return;
        }
        setAccess(reply);
      })
      .catch((e) => {
        if (owns(ticket) && request === accessRequest.current) setError(cleanErr(e));
      });
  }, [selected, owns, ticketNow]);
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
  }, [current?.projectId, current?.members.length, access?.projectId]);

  type OperationResult = void | { projectId: string; nameRevision?: number };
  const run = async (ticket: Ticket, fn: () => Promise<OperationResult>, message: string) => {
    if (!owns(ticket) || activeOperation.current) return;
    let ownOperation = ++operation.current;
    let owner = ticket;
    activeOperation.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await fn();
      if (!owns(owner) || operation.current !== ownOperation) return;
      if (result) {
        invalidateList();
        selectProject(result.projectId);
        owner = ticketNow();
        ownOperation = operation.current;
        activeOperation.current = true;
        setBusy(true);
        if (result.nameRevision !== undefined && result.nameRevision === nameRevision.current) setName('');
      }
      const refreshed = await refresh(owner);
      if (refreshed && owns(owner) && operation.current === ownOperation) setNotice(message);
    } catch (e) {
      if (owns(owner) && operation.current === ownOperation) setError(cleanErr(e));
    } finally {
      if (owns(owner) && operation.current === ownOperation) setBusy(false);
      if (owns(owner) && operation.current === ownOperation) activeOperation.current = false;
    }
  };
  const createChild = async () => {
    if (busy || activeOperation.current || folderPending.current) return;
    if (!name.trim()) {
      setError('Укажите имя папки проекта');
      return;
    }
    const ticket = ticketNow();
    const submittedName = name.trim();
    const submittedDirection = direction;
    const submittedRevision = nameRevision.current;
    folderPending.current = true;
    let parent: string | null;
    try {
      parent = await bridge.pickFolder('Выберите родительскую папку');
    } catch (e) {
      if (owns(ticket)) setError(cleanErr(e));
      return;
    } finally {
      folderPending.current = false;
    }
    if (!owns(ticket)) return;
    if (!parent) return;
    await run(
      ticket,
      async () => {
        const created = await bridge.core.createProject({ parent, name: submittedName, direction: submittedDirection });
        return { projectId: created.projectId, nameRevision: submittedRevision };
      },
      'Дочерний Git-проект создан и зарегистрирован.',
    );
  };
  const attachRepo = async () => {
    if (busy || activeOperation.current) return;
    const ticket = ticketNow();
    await run(
      ticket,
      async () => {
        const attached = await bridge.core.attachProject(repo);
        return { projectId: attached.projectId };
      },
      'Репозиторий подключён как отдельный проект Harness.',
    );
  };
  const addMember = async () => {
    if (busy || activeOperation.current || folderPending.current) return;
    if (!current) {
      setError('Сначала выберите проект в реестре');
      return;
    }
    const ticket = ticketNow();
    const snapshot = current;
    folderPending.current = true;
    let root: string | null;
    try {
      root = await bridge.pickFolder('Выберите корень Git-репозитория');
    } catch (e) {
      if (owns(ticket)) setError(cleanErr(e));
      return;
    } finally {
      folderPending.current = false;
    }
    if (!root || !owns(ticket) || !snapshot || snapshot.projectId !== ticket.id) return;
    await run(
      ticket,
      async () => {
        const updated = await bridge.core.changeMembers(snapshot.projectId, snapshot.version, [
          ...snapshot.members.map((m) => m.root),
          root,
        ]);
        if (!owns(ticket)) return;
        invalidateList();
        setProjects((all) => all.map((p) => (p.projectId === updated.projectId ? updated : p)));
        const req = ++accessRequest.current;
        const next = await bridge.core.getProjectAccess(updated.projectId);
        if (owns(ticket) && req === accessRequest.current && next.projectId === ticket.id) setAccess(next);
      },
      'Участник добавлен. Его права по умолчанию отсутствуют.',
    );
  };
  const removeMember = async (memberRoot: string) => {
    if (!current || busy || activeOperation.current) return;
    const ticket = ticketNow();
    const snapshot = current;
    await run(
      ticket,
      async () => {
        const updated = await bridge.core.changeMembers(
          snapshot.projectId,
          snapshot.version,
          snapshot.members.filter((m) => m.root !== memberRoot).map((m) => m.root),
        );
        if (!owns(ticket)) return;
        invalidateList();
        setProjects((all) => all.map((p) => (p.projectId === updated.projectId ? updated : p)));
        const req = ++accessRequest.current;
        const next = await bridge.core.getProjectAccess(updated.projectId);
        if (owns(ticket) && req === accessRequest.current && next.projectId === ticket.id) setAccess(next);
      },
      'Состав проекта обновлён; доступ удалённого участника отозван.',
    );
  };
  const setLevel = (stage: string, repoId: string, level: ProjectAccessLevel) => {
    const ticket = ticketNow();
    if (busy || activeOperation.current || !access || access.projectId !== ticket.id) return;
    setAccess((a) => {
      if (!a || !owns(ticket) || busy || activeOperation.current || a.projectId !== ticket.id) return a;
      const stages = { ...a.stages, [stage]: { ...(a.stages[stage] ?? {}) } };
      if (level === 'none') delete stages[stage][repoId];
      else stages[stage][repoId] = level;
      return { ...a, stages };
    });
  };
  const saveAccess = async () => {
    const ticket = ticketNow();
    const snapshot = access;
    if (busy || activeOperation.current || !snapshot || !current || snapshot.projectId !== ticket.id || !owns(ticket)) return;
    await run(
      ticket,
      async () => {
        const saved = await bridge.core.saveProjectAccess(
          snapshot.projectId,
          snapshot.memberVersion,
          snapshot.accessVersion,
          snapshot.stages,
        );
        if (owns(ticket) && saved.projectId === ticket.id) setAccess(saved);
      },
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
          <input
            value={name}
            onChange={(e) => {
              nameRevision.current++;
              setName(e.target.value);
            }}
            placeholder="Имя папки"
          />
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
          <select value={selected} onChange={(e) => selectProject(e.target.value)}>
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
                  <button
                    disabled={busy}
                    className="link"
                    aria-label={`Удалить участника ${m.root}`}
                    onClick={() => void removeMember(m.root)}
                  >
                    Удалить участника
                  </button>
                )}
              </div>
            ))}
          </div>
          {access?.projectId === current.projectId && selectedOwner.current.id === current.projectId && (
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
                            disabled={busy}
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
              <Button disabled={busy || access.projectId !== selected} onClick={() => void saveAccess()}>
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
