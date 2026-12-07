import type { ProjectAccess, ProjectMembers, ProjectAccessLevel } from '@purpleflow/core';
import { useCallback, useEffect, useMemo, useRef, useState, useId, useLayoutEffect, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { usePopover, useOutside } from '../../components/Dropdown';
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
  type Session = { label: string; trigger: HTMLButtonElement };
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const alive = useRef(false);
  const current = useRef<Session | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [active, setActive] = useState(0);
  const latest = useRef({ label, value, disabled, onLevel });
  latest.current = { label, value, disabled, onLevel };
  const handledKey = useRef<string | null>(null);
  const id = `permission-${useId()}`;
  const close = useCallback(() => {
    current.current = null;
    setSession(null);
  }, []);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      current.current = null;
    };
  }, []);
  useLayoutEffect(() => close(), [label, disabled, close]);
  const open = session !== null && session.label === label && !disabled;
  const pop = usePopover(open, trigger, 150, 160);
  useOutside(open, [trigger, list], close);
  const owns = (owner: Session) =>
    alive.current &&
    current.current === owner &&
    owner.label === latest.current.label &&
    !latest.current.disabled &&
    owner.trigger === trigger.current &&
    owner.trigger.isConnected;
  const show = () => {
    if (!alive.current || latest.current.disabled || label !== latest.current.label || !trigger.current) return;
    // Give the unchanged scroll-container popover room at first/last rows too.
    trigger.current.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const next = { label, trigger: trigger.current };
    current.current = next;
    setActive(LEVELS.indexOf(latest.current.value));
    setSession(next);
  };
  const confirm = (owner: Session, level: ProjectAccessLevel) => {
    if (!owns(owner)) return;
    close();
    owner.trigger.focus({ preventScroll: true });
    if (level !== latest.current.value) latest.current.onLevel(level);
  };
  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!alive.current || latest.current.disabled || label !== latest.current.label || event.currentTarget !== trigger.current) return;
    // Leave modified application/system commands (notably Alt+F4) untouched.
    if (event.ctrlKey || event.metaKey || (event.altKey && event.key !== 'ArrowDown') || (event.shiftKey && event.key !== 'Tab')) return;
    if (event.key === 'Enter' && (event.repeat || handledKey.current === 'Enter')) {
      event.preventDefault();
      return;
    }
    if (!open) {
      if ((event.altKey && event.key === 'ArrowDown') || ['Enter', ' ', 'F4'].includes(event.key)) {
        event.preventDefault();
        handledKey.current = event.key;
        show();
      } else if (!event.altKey && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const index = LEVELS.indexOf(latest.current.value);
        const next = LEVELS[Math.max(0, Math.min(LEVELS.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
        if (next !== latest.current.value) latest.current.onLevel(next);
      }
      return;
    }
    if (!session || !owns(session)) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      setActive((index) =>
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? LEVELS.length - 1
            : Math.max(0, Math.min(LEVELS.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))),
      );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      handledKey.current = event.key;
      confirm(session, LEVELS[active]);
    } else if (event.key === ' ') {
      event.preventDefault();
      handledKey.current = event.key;
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
      trigger.current?.focus({ preventScroll: true });
    } else if (event.key === 'Tab') close();
  };
  const visible = open && pop.container !== null;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        role="combobox"
        className={`dd project-permission ${open ? 'is-open' : ''}`}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={visible ? id : undefined}
        aria-activedescendant={visible ? `${id}-${active}` : undefined}
        disabled={disabled}
        onClick={() => (open ? close() : show())}
        onKeyDown={onKey}
        onKeyUp={(event) => {
          if (handledKey.current === event.key) {
            if (!event.ctrlKey && !event.metaKey && (!event.altKey || event.key === 'ArrowDown')) event.preventDefault();
            handledKey.current = null;
          }
        }}
        onBlur={(event) => {
          handledKey.current = null;
          if (!list.current?.contains(event.relatedTarget as Node | null)) close();
        }}
      >
        <span className="dd-value">{LEVEL_LABEL[value]}</span>
        <ChevronDown size={14} className="dd-chev" />
      </button>
      {visible &&
        pop.container &&
        createPortal(
          <div ref={list} id={id} role="listbox" aria-label={label} className="dd-pop project-permission-pop" style={pop.style}>
            {LEVELS.map((level, index) => (
              <button
                key={level}
                id={`${id}-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={level === value}
                className={`dd-opt ${index === active ? 'is-active' : ''} ${level === value ? 'is-on' : ''}`}
                onMouseEnter={() => {
                  if (session && owns(session)) setActive(index);
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  if (session) confirm(session, level);
                }}
              >
                <span className="dd-opt-text">
                  <span className="dd-opt-label">{LEVEL_LABEL[level]}</span>
                </span>
                {level === value && <Check size={14} className="dd-opt-check" />}
              </button>
            ))}
          </div>,
          pop.container,
        )}
    </>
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
