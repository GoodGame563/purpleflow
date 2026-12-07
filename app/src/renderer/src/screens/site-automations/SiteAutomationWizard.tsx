import { useCallback, useEffect, useRef, useState } from 'react';
import type { SiteAutomationApi, SiteBrief, SiteBriefInput } from '../../../../../../core/src/model/site-automation.js';
import type { SiteAutomationCodeCandidate, SiteAutomationTaskView } from '../../../../../../core/src/model/site-automation-owner.js';
import type { SiteTaskRef } from '../../../../../../core/src/model/site-automation-tasks.js';
import { Button, Field, Input } from '../../components/ui';

const empty = (): SiteBriefInput => ({ url: '', goal: '', operations: [{ id: 'collect', title: 'Собрать новые записи', access: 'read' }] });
const toInput = (brief: SiteBrief): SiteBriefInput => ({
  id: brief.id,
  url: brief.url,
  goal: brief.goal,
  operations: brief.operations.map((operation) => ({ ...operation })),
});
const briefIdentity = (brief: SiteBrief) =>
  JSON.stringify([
    brief.id,
    brief.projectId,
    brief.revision,
    brief.url,
    brief.goal,
    brief.operations.map(({ id, title, access }) => [id, title, access]),
  ]);
const sameRef = (a: SiteTaskRef, b: SiteTaskRef) =>
  a.automationId === b.automationId && a.briefRevision === b.briefRevision && a.requestKey === b.requestKey;
type TaskState = {
  ref: SiteTaskRef | null;
  task: SiteBrief['task'];
  candidate: SiteAutomationCodeCandidate | null;
  state: 'linked' | 'unknown' | 'unavailable';
  readEpoch?: number;
};
const retainedTask = (brief: SiteBrief): TaskState | null =>
  brief.task
    ? {
        ref: { automationId: brief.id, briefRevision: brief.revision, requestKey: brief.task.requestKey },
        task: { ...brief.task },
        candidate: null,
        state: 'linked',
      }
    : null;
function safeCode(failure: unknown): string {
  if (!failure || typeof failure !== 'object') return '';
  const code = 'code' in failure ? failure.code : undefined;
  const message = 'message' in failure ? failure.message : undefined;
  // Only fixed codes through the known preload core:call envelope are refusals.
  // Substrings, diagnostics and unknown postcommit errors must keep their hold.
  return (
    ['CONFLICT', 'INVALID'].find(
      (value) =>
        code === value ||
        message === value ||
        message === `Error invoking remote method 'core:call': Error: ${value}` ||
        message === `Error invoking remote method 'core:call': ${value}`,
    ) ?? ''
  );
}

/** Host callbacks own task preparation and authority. Reading/editing this form never invokes them. */
export function SiteAutomationWizard(props: {
  projectId: string;
  active?: boolean;
  api: SiteAutomationApi;
  onPrepare?: (brief: SiteBrief) => Promise<SiteAutomationTaskView>;
  onLookup?: (ref: SiteTaskRef) => Promise<SiteAutomationTaskView>;
  onOpenTask?: (ref: SiteTaskRef) => void;
}) {
  return <Wizard key={props.projectId} {...props} />;
}
function Wizard({ projectId, active = true, api, onPrepare, onLookup, onOpenTask }: Parameters<typeof SiteAutomationWizard>[0]) {
  const [briefs, setBriefs] = useState<SiteBrief[]>([]);
  const [selected, setSelected] = useState<SiteBrief | null>(null);
  const [input, setInput] = useState<SiteBriefInput>(empty);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [tasks, setTasks] = useState<Record<string, TaskState>>({});
  const alive = useRef(true);
  const lock = useRef(false);
  const unconfirmedNewSave = useRef(false);
  const readEpoch = useRef(0);
  const confirmedRead = useRef(-1);
  const selectionEpoch = useRef(0);
  const lifecycle = useRef({ active, generation: 0 });
  if (lifecycle.current.active !== active) {
    lifecycle.current = { active, generation: lifecycle.current.generation + 1 };
    readEpoch.current++;
    selectionEpoch.current++;
  }
  const generation = lifecycle.current.generation;
  const selectedKey = selected ? briefIdentity(selected) : '';
  const currentKey = useRef(selectedKey);
  currentKey.current = selectedKey;
  const renderedSelection = selectionEpoch.current;
  const renderedRead = readEpoch.current;
  const currentSelection = () =>
    alive.current &&
    active &&
    lifecycle.current.active &&
    renderedSelection === selectionEpoch.current &&
    currentKey.current === selectedKey &&
    renderedRead === readEpoch.current;
  const dirty = !selected || JSON.stringify(input) !== JSON.stringify(toInput(selected));
  const readReady = active && loaded && confirmedRead.current === readEpoch.current;
  const authoritative = readReady && Boolean(selected && briefs.some((brief) => briefIdentity(brief) === briefIdentity(selected)));
  const currentBrief = selected && briefs.find((brief) => briefIdentity(brief) === selectedKey);
  const overlay = currentBrief ? retainedTask(currentBrief) : selected ? retainedTask(selected) : null;
  const localTask = tasks[selectedKey];
  const task =
    overlay?.ref && (!localTask?.ref || (localTask.readEpoch ?? 0) < readEpoch.current || !sameRef(overlay.ref, localTask.ref))
      ? overlay
      : (localTask ?? overlay);
  const refresh = useCallback(async () => {
    if (!active || !lifecycle.current.active || generation !== lifecycle.current.generation) return false;
    const epoch = ++readEpoch.current;
    setLoaded(false);
    try {
      const rows = await api.listSiteAutomations(projectId);
      if (rows.some((row) => row.projectId !== projectId)) throw new Error('PROJECT');
      if (alive.current && lifecycle.current.active && generation === lifecycle.current.generation && epoch === readEpoch.current) {
        confirmedRead.current = epoch;
        setBriefs(rows);
        setLoaded(true);
        return true;
      }
    } catch {
      if (alive.current && lifecycle.current.active && generation === lifecycle.current.generation && epoch === readEpoch.current)
        setError('Не удалось открыть заявки сайта. Проверьте доступ к проекту и обновите список.');
    }
    return false;
  }, [api, projectId, active, generation]);
  useEffect(() => {
    alive.current = true;
    if (active) void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh, active]);
  function choose(brief: SiteBrief | null) {
    if (!currentSelection()) return;
    selectionEpoch.current++;
    unconfirmedNewSave.current = false;
    setSelected(brief);
    setInput(brief ? toInput(brief) : empty());
    setError('');
    setNotice('');
  }
  async function save() {
    if (lock.current || unconfirmedNewSave.current || !readReady || !dirty || !currentSelection()) return;
    const epoch = selectionEpoch.current;
    const submitted = JSON.stringify(input);
    const creating = !selected;
    if (creating) unconfirmedNewSave.current = true;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await api.saveSiteAutomation(projectId, input, selected?.revision ?? 0);
      if (
        !alive.current ||
        !lifecycle.current.active ||
        epoch !== selectionEpoch.current ||
        saved.projectId !== projectId ||
        saved.revision !== (selected?.revision ?? 0) + 1 ||
        (selected && saved.id !== selected.id)
      )
        return;
      unconfirmedNewSave.current = false;
      setSelected(saved);
      setInput((current) => (JSON.stringify(current) === submitted ? toInput(saved) : { ...current, id: saved.id }));
      const refreshed = await refresh();
      if (alive.current && lifecycle.current.active && epoch === selectionEpoch.current)
        setNotice(
          refreshed
            ? 'Заявка сохранена. Сайт ещё не открыт, создание адаптера не запускалось.'
            : 'Заявка сохранена, но список не обновился. Обновите список перед следующим действием.',
        );
    } catch (failure) {
      if (!alive.current || !lifecycle.current.active || epoch !== selectionEpoch.current) return;
      const code = safeCode(failure);
      if (creating && (code === 'INVALID' || code === 'CONFLICT')) unconfirmedNewSave.current = false;
      if (code !== 'INVALID') setLoaded(false);
      setError(
        code === 'CONFLICT'
          ? 'Заявка изменилась. Ваш ввод сохранён в форме; обновите список и явно выберите нужную версию.'
          : code === 'INVALID'
            ? 'Проверьте публичный HTTPS-адрес без логина, query и fragment, непустую задачу и разные ID операций.'
            : 'Сохранение не подтверждено. Ввод сохранён в форме; обновите список и выберите актуальную версию перед следующим действием.',
      );
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  async function prepare() {
    if (
      lock.current ||
      !authoritative ||
      !selected ||
      selected.projectId !== projectId ||
      task ||
      dirty ||
      !onPrepare ||
      !currentSelection()
    )
      return;
    await updateTask('prepare');
  }
  async function lookup() {
    if (lock.current || !authoritative || !selected || selected.projectId !== projectId || !task?.ref || !onLookup || !currentSelection())
      return;
    await updateTask('lookup');
  }
  async function updateTask(action: 'prepare' | 'lookup') {
    if (!selected) return;
    const key = selectedKey;
    const epoch = selectionEpoch.current;
    const read = readEpoch.current;
    const ref = task?.ref ? { ...task.ref } : null;
    const current = () =>
      alive.current &&
      lifecycle.current.active &&
      epoch === selectionEpoch.current &&
      currentKey.current === key &&
      read === readEpoch.current;
    const pending: TaskState = { ref, task: task?.task ?? null, candidate: null, state: 'unknown', readEpoch: read };
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    setTasks((values) => ({ ...values, [key]: pending }));
    try {
      const result =
        action === 'prepare'
          ? await onPrepare!({ ...selected, operations: selected.operations.map((operation) => ({ ...operation })) })
          : await onLookup!({ ...ref! });
      if (!current()) return;
      if (result.state === 'linked') {
        if (
          result.ref.automationId !== selected.id ||
          result.ref.briefRevision !== selected.revision ||
          result.ref.requestKey !== result.task.requestKey ||
          (ref && !sameRef(ref, result.ref))
        ) {
          setError('Ответ относится к другой заявке или назначению. Обновите список и сохранённую задачу.');
          return;
        }
        setTasks((values) => ({
          ...values,
          [key]: {
            ref: { ...result.ref },
            task: { ...result.task },
            candidate: result.candidate ? { ...result.candidate } : null,
            state: 'linked',
            readEpoch: read,
          },
        }));
        setNotice(
          result.candidate
            ? 'Код проверен и сохранён в Git. Подключение пакета и права операций ещё не выданы.'
            : 'Назначение сохранено. Результат можно сверить кнопкой «Обновить задачу».',
        );
      } else {
        setTasks((values) => ({ ...values, [key]: { ...pending, state: result.state } }));
        setNotice('Исход задачи пока не подтверждён. Сохранённое назначение удерживается; новый запуск не создаётся.');
      }
    } catch {
      if (current()) {
        setError('Исход задачи не подтверждён. Обновите список и сохранённую задачу; повторная подготовка не выполняется.');
      }
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return (
    <section className="panel" aria-label="Мастер автоматизации сайта">
      <h2>Автоматизация сайта</h2>
      <p className="muted">
        Опишите сайт и задачу. Harness подготовит программный адаптер отдельной кодовой задачей. Проверенный пакет и права операций
        подключаются отдельно.
      </p>
      <div className="row">
        <Button disabled={busy || !active} onClick={() => choose(null)}>
          Новая заявка
        </Button>
        <Button disabled={busy || !active} onClick={() => void refresh()}>
          Обновить список
        </Button>
      </div>
      <Field label="Сохранённая заявка">
        <select
          className="input"
          value={selected?.id ?? ''}
          disabled={busy || !active}
          onChange={(event) => choose(briefs.find((brief) => brief.id === event.target.value) ?? null)}
        >
          <option value="">Новая заявка</option>
          {briefs.map((brief) => (
            <option key={brief.id} value={brief.id}>
              {brief.url} · версия {brief.revision}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Публичный URL сайта">
        <Input
          value={input.url}
          disabled={busy || !active}
          placeholder="https://example.org/news"
          onChange={(event) => setInput({ ...input, url: event.target.value })}
        />
      </Field>
      <Field label="Задача">
        <textarea
          className="input"
          value={input.goal}
          disabled={busy || !active}
          rows={3}
          onChange={(event) => setInput({ ...input, goal: event.target.value })}
        />
      </Field>
      <p className="muted">
        Вводите только публичные сведения. Пароли, cookies, токены и личные данные сюда не добавляйте. Их место — защищённое подключение.
        Адрес не проверяется сетевым запросом при сохранении.
      </p>
      <fieldset disabled={busy || !active}>
        <legend>Требуемые операции</legend>
        {input.operations.map((operation, index) => (
          <div key={index} className="row">
            <Field label={`ID операции ${index + 1}`}>
              <Input
                value={operation.id}
                onChange={(event) =>
                  setInput({
                    ...input,
                    operations: input.operations.map((item, i) => (i === index ? { ...item, id: event.target.value } : item)),
                  })
                }
              />
            </Field>
            <Field label={`Название операции ${index + 1}`}>
              <Input
                value={operation.title}
                onChange={(event) =>
                  setInput({
                    ...input,
                    operations: input.operations.map((item, i) => (i === index ? { ...item, title: event.target.value } : item)),
                  })
                }
              />
            </Field>
            <Field label={`Эффект операции ${index + 1}`}>
              <select
                className="input"
                value={operation.access}
                onChange={(event) =>
                  setInput({
                    ...input,
                    operations: input.operations.map((item, i) =>
                      i === index ? { ...item, access: event.target.value as 'read' | 'write' } : item,
                    ),
                  })
                }
              >
                <option value="read">Чтение</option>
                <option value="write">Изменение сайта</option>
              </select>
            </Field>
            <Button
              disabled={input.operations.length === 1}
              onClick={() => setInput({ ...input, operations: input.operations.filter((_, i) => i !== index) })}
            >
              Убрать
            </Button>
          </div>
        ))}
        <Button
          disabled={input.operations.length >= 32}
          onClick={() => setInput({ ...input, operations: [...input.operations, { id: '', title: '', access: 'read' }] })}
        >
          Добавить операцию
        </Button>
      </fieldset>
      <p className="muted">
        Этот список описывает цель и не выдаёт права. Для каждой изменяющей операции при подключении отдельно выбирается «Запрещено /
        Спрашивать / Автоматически»; до выбора действует «Спрашивать».
      </p>
      <div className="row">
        <Button disabled={busy || !readReady || !dirty || unconfirmedNewSave.current} onClick={() => void save()}>
          Сохранить заявку
        </Button>
        <Button disabled={busy || !authoritative || !selected || dirty || !onPrepare || Boolean(task)} onClick={() => void prepare()}>
          Создать адаптер
        </Button>
        {task?.ref && (
          <Button disabled={busy || !authoritative || !onLookup} onClick={() => void lookup()}>
            Обновить задачу
          </Button>
        )}
        {task?.ref && (
          <Button
            disabled={busy || !authoritative || !onOpenTask}
            onClick={() => {
              if (!lock.current && authoritative && task.ref && currentSelection() && onOpenTask) onOpenTask({ ...task.ref });
            }}
          >
            Открыть задачу
          </Button>
        )}
      </div>
      {unconfirmedNewSave.current && (
        <p role="status">
          Создание новой заявки ещё не подтверждено. Обновите список и явно выберите сохранённую заявку. Для отдельной заявки нажмите «Новая
          заявка».
        </p>
      )}
      {!onPrepare && (
        <p className="muted">Запуск подготовки в этом окне пока не подключён. Заявку можно сохранить; модель не запускалась.</p>
      )}
      {task && (
        <div aria-label="Сохранённая задача">
          <p>
            Задача:{' '}
            {task.state === 'unknown'
              ? 'исход не подтверждён'
              : task.state === 'unavailable'
                ? 'сверка недоступна'
                : task.task?.state === 'running'
                  ? 'в работе'
                  : task.task?.state === 'ready'
                    ? 'есть сохранённый результат'
                    : task.task?.state === 'failed'
                      ? 'завершена без проверенного пакета'
                      : 'исход не подтверждён'}
            . {task.ref ? `Назначение ${task.ref.requestKey}.` : 'Ссылка пока не получена; обновите список.'}
          </p>
          {!onLookup && <p className="muted">Сверка задачи в этом окне пока не подключена.</p>}
          {!onOpenTask && <p className="muted">Открытие сохранённой задачи в этом окне пока не подключено.</p>}
          {task.candidate && (
            <p>
              Проверенный код: Git {task.candidate.gitSha}, каталог {task.candidate.directory}, bundleHash {task.candidate.bundleHash}. Это
              не установленный пакет и не разрешение операций.
            </p>
          )}
        </div>
      )}
      {selected && (
        <p>
          Сохранена версия {selected.revision}.{' '}
          {!authoritative
            ? 'Сведения о пакете не подтверждены.'
            : currentBrief?.package
              ? `Пакет: Git ${currentBrief.package.gitSha}.`
              : 'Проверенного пакета пока нет.'}
        </p>
      )}
      {selected && !authoritative && (
        <p role="status">
          Выбранная версия не подтверждена текущим списком. Ввод остаётся в форме; обновите список и явно выберите актуальную версию перед
          созданием адаптера.
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
