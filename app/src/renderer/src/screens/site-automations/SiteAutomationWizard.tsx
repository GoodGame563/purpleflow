import { useCallback, useEffect, useRef, useState } from 'react';
import type { SiteAutomationApi, SiteBrief, SiteBriefInput } from '../../../../../../core/src/model/site-automation.js';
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
    brief.task && [brief.task.requestKey, brief.task.runId, brief.task.state],
    brief.package && [brief.package.gitSha, brief.package.digest, brief.package.directory],
    brief.connectionId,
    brief.incidentId,
    brief.createdAt,
  ]);

/** Host callbacks own task preparation and authority. Reading/editing this form never invokes them. */
export function SiteAutomationWizard(props: {
  projectId: string;
  api: SiteAutomationApi;
  onPrepare?: (brief: SiteBrief) => Promise<SiteBrief>;
  onOpenTask?: (runId: string) => void;
}) {
  return <Wizard key={props.projectId} {...props} />;
}
function Wizard({ projectId, api, onPrepare, onOpenTask }: Parameters<typeof SiteAutomationWizard>[0]) {
  const [briefs, setBriefs] = useState<SiteBrief[]>([]);
  const [selected, setSelected] = useState<SiteBrief | null>(null);
  const [input, setInput] = useState<SiteBriefInput>(empty);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const alive = useRef(true);
  const lock = useRef(false);
  const readEpoch = useRef(0);
  const dirty = !selected || JSON.stringify(input) !== JSON.stringify(toInput(selected));
  const authoritative = loaded && Boolean(selected && briefs.some((brief) => briefIdentity(brief) === briefIdentity(selected)));
  const refresh = useCallback(async () => {
    const epoch = ++readEpoch.current;
    setLoaded(false);
    try {
      const rows = await api.listSiteAutomations(projectId);
      if (alive.current && epoch === readEpoch.current) {
        setBriefs(rows);
        setLoaded(true);
        return true;
      }
    } catch {
      if (alive.current && epoch === readEpoch.current)
        setError('Не удалось открыть заявки сайта. Проверьте доступ к проекту и обновите список.');
    }
    return false;
  }, [api, projectId]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);
  function choose(brief: SiteBrief | null) {
    setSelected(brief);
    setInput(brief ? toInput(brief) : empty());
    setError('');
    setNotice('');
  }
  async function save() {
    if (lock.current || !loaded) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await api.saveSiteAutomation(projectId, input, selected?.revision ?? 0);
      if (!alive.current) return;
      setSelected(saved);
      setInput(toInput(saved));
      const refreshed = await refresh();
      if (alive.current)
        setNotice(
          refreshed
            ? 'Заявка сохранена. Сайт ещё не открыт, создание адаптера не запускалось.'
            : 'Заявка сохранена, но список не обновился. Обновите список перед следующим действием.',
        );
    } catch (failure) {
      if (!alive.current) return;
      const code = failure && typeof failure === 'object' && 'code' in failure ? failure.code : '';
      setError(
        code === 'CONFLICT'
          ? 'Заявка изменилась. Ваш ввод сохранён в форме; обновите список и явно выберите нужную версию.'
          : 'Заявка не сохранена. Нужны публичный HTTPS-адрес без логина, query и fragment, непустая задача и разные ID операций.',
      );
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  async function prepare() {
    if (lock.current || !authoritative || !selected || selected.task || dirty || !onPrepare) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const prepared = await onPrepare(selected);
      if (alive.current) {
        setSelected(prepared);
        setInput(toInput(prepared));
        await refresh();
        if (alive.current)
          setNotice('Запрос подготовки передан. Готовность пакета подтверждается проверками и Git-версией в сохранённой задаче.');
      }
    } catch {
      if (alive.current) {
        setLoaded(false);
        setError('Исход подготовки не подтверждён. Обновите сохранённую задачу; повторный запуск может быть недоступен до сверки.');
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
        <Button disabled={busy} onClick={() => choose(null)}>
          Новая заявка
        </Button>
        <Button disabled={busy} onClick={() => void refresh()}>
          Обновить список
        </Button>
      </div>
      <Field label="Сохранённая заявка">
        <select
          className="input"
          value={selected?.id ?? ''}
          disabled={busy}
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
          disabled={busy}
          placeholder="https://example.org/news"
          onChange={(event) => setInput({ ...input, url: event.target.value })}
        />
      </Field>
      <Field label="Задача">
        <textarea
          className="input"
          value={input.goal}
          disabled={busy}
          rows={3}
          onChange={(event) => setInput({ ...input, goal: event.target.value })}
        />
      </Field>
      <p className="muted">
        Вводите только публичные сведения. Пароли, cookies, токены и личные данные сюда не добавляйте. Их место — защищённое подключение.
        Адрес не проверяется сетевым запросом при сохранении.
      </p>
      <fieldset disabled={busy}>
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
        <Button disabled={busy || !loaded || !dirty} onClick={() => void save()}>
          Сохранить заявку
        </Button>
        <Button
          disabled={busy || !authoritative || !selected || dirty || !onPrepare || Boolean(selected.task)}
          onClick={() => void prepare()}
        >
          Создать адаптер
        </Button>
        {selected?.task && onOpenTask && (
          <Button disabled={busy || !authoritative} onClick={() => onOpenTask(selected.task!.runId)}>
            Открыть задачу
          </Button>
        )}
      </div>
      {!onPrepare && (
        <p className="muted">Запуск подготовки в этом окне пока не подключён. Заявку можно сохранить; модель не запускалась.</p>
      )}
      {selected && (
        <p>
          Сохранена версия {selected.revision}.{' '}
          {selected.package ? `Пакет: Git ${selected.package.gitSha}.` : 'Проверенного пакета пока нет.'}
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
