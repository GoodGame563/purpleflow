import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  ArrowUp,
  PenTool,
  Brain,
  Clock,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  ListTodo,
  Paperclip,
  Pencil,
  Plus,
  ShieldOff,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { AgentKind, ChatFile, ChatMessage, ProjectListItem } from '@purpleflow/core';
import { AssistantMessage } from './ChatAnswer';
import { useMentions } from './ChatMentions';
import { Button } from '../components/ui';
import { Select, useOutside } from '../components/Dropdown';
import { AgentModelPicker } from '../components/AgentModelPicker';
import { useModelOptions } from '../lib/useModelOptions';
import { onCoreEvent, useStore } from '../lib/store';
import { shortPath } from '../lib/format';
import { enabledList } from '../lib/tools';
import { EFFORT_LEVELS, effortOf, effortOptions } from '../lib/effort';
import { ACCESS_OPTIONS, accessOf, accessPatch, type ChatAccess } from '../lib/chatAccess';
import { PICK_MARK, clipRef, expandPicks, insertPick, pickToken, refToken, splitPicks, type PickedElement } from '../lib/pickElement';
import { useChatWeb } from '../lib/chatWeb';
import { PATH_DRAG, chipRange, insertMention, mentionSegments } from '../lib/mentions';
import { ChatSide, ChatSideRail, useChatChanged, useSideExit, useSideWidth, type ChatPane } from './ChatSide';
import { DictationButton } from '../components/Dictation';
import { TitleSkeleton, useTypedTitle } from '../components/ChatTitle';
import { insertDictation } from '../lib/wav';
import { bridge, cleanErr } from '../lib/api';
import { useChatJobSources } from '../lib/useChatJobSources';
import { ChatJobSources, jobChatReadSelectionCurrent } from './ChatJobSources';

const SUGGEST_PROJECT = ['Как устроен этот проект?', 'Где обрабатываются ошибки API?', 'Найди и поправь опечатки в README'];
const SUGGEST_FREE = ['Объясни разницу между rebase и merge', 'Напиши регулярку для email', 'Набросай SQL-миграцию для таблицы заказов'];

const MAX_MB = 20;
const PANE_KEY = 'purpleflow.chatPane';
const isImage = (f: File) => /^image\/(png|jpe?g|gif|webp|bmp)$/.test(f.type);
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const shownName = (p: string) => baseName(p).replace(/^[a-z0-9]+-/, '');

interface Picked {
  id: string;
  file: File;
  url: string | null;
}

/** Чат с агентом вне конвейера: вопросы по проекту и небольшие правки без плана и ревью. */
export function ChatScreen({
  chatId,
  initialProject,
  initialText,
  embedded = false,
  messageExtra,
  onMessages,
  layout = 'full',
}: {
  chatId?: string;
  initialProject?: string;
  initialText?: string;
  /** Внутри экрана дизайна: без шапки и правой панели — их место занимает редактор макета. */
  embedded?: boolean;
  /** Под ответом агента — своё (у дизайна: «Отменить правки макета»). */
  messageExtra?: (m: ChatMessage) => ReactNode;
  /** Сообщения чата — при каждом изменении (у дизайна: всплывашка с ответом агента над холстом). */
  onMessages?: (messages: ChatMessage[]) => void;
  /**
   * full — лента и поле ввода; feed — только лента; pill — только поле в одну строку: редкое (вложения, папка,
   * картинка, рассуждения) — в меню «+» (у дизайна поле внизу холста, лента — в панели слева).
   */
  layout?: 'full' | 'feed' | 'pill';
}) {
  const { state, go } = useStore();
  const settings = state.settings;
  const [loadedChat, setChat] = useState<ChatFile | null>(null);
  const chat = loadedChat?.id === chatId ? loadedChat : null;
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(Boolean(chatId));
  // Черновик нового чата: проект, агент, модель и правки до первого сообщения.
  const [draft, setDraft] = useState<{
    projectPath?: string;
    agent: AgentKind;
    model: string;
    effort?: string;
    edits: boolean;
    fullAccess?: boolean;
  }>(() => ({
    projectPath: initialProject,
    agent: settings?.agents.executor ?? 'claude',
    model: '',
    edits: true,
  }));
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [text, setText] = useState(initialText ?? '');
  const [files, setFiles] = useState<Picked[]>([]);
  /** Папки для контекста нового чата — до первого сообщения чата ещё нет, они уйдут в createChat. */
  const [draftDirs, setDraftDirs] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** Что человек набирает в заголовке: события ответа агента приходят постоянно и иначе затирали бы ввод. */
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  // Название от модели: заглушка, пока думает, потом печать по буквам.
  const typedTitle = useTypedTitle(chat?.title ?? '', chat?.titling);
  const [toTask, setToTask] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const stick = useRef(true);
  // Правая панель: код или браузер; запоминается для всех чатов.
  const [pane, setPaneState] = useState<ChatPane | null>(() => {
    try {
      const v = localStorage.getItem(PANE_KEY);
      return v === 'session' || v === 'files' || v === 'code' || v === 'git' || v === 'run' || v === 'browser' || v === 'design' ? v : null;
    } catch {
      return null;
    }
  });
  const setPane = (p: ChatPane | null) => {
    setPaneState(p);
    try {
      localStorage.setItem(PANE_KEY, p ?? '');
    } catch {
      /* без памяти о панели */
    }
  };
  /** Инструмент справа из черновика: завести чат (с проектом и папками черновика) и открыть его на этой вкладке. */
  const opening = useRef(false);
  const openDraftPane = async (p: ChatPane) => {
    if (opening.current) return;
    opening.current = true;
    try {
      const created = await bridge.core.createChat(draftDirs.length ? { ...draft, dirs: draftDirs } : draft);
      setPane(p);
      go({ name: 'chat', chatId: created.id });
    } catch (e) {
      setError(cleanErr(e));
    } finally {
      opening.current = false;
    }
  };

  useEffect(() => {
    bridge.core
      .listProjects()
      .then((p) => setProjects(p.filter((x) => x.exists)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    setLoading(Boolean(chatId));
    if (!chatId) return;
    let alive = true;
    bridge.core
      .getChat(chatId)
      .then((r) => {
        if (!alive) return;
        setLoading(false);
        if (r) {
          setChat(r.chat);
          setBusy(r.busy);
        } else setError('Чат не найден — возможно, его удалили.');
      })
      .catch((e) => {
        if (alive) {
          setLoading(false);
          setError(cleanErr(e));
        }
      });
    const off = onCoreEvent((e) => {
      if (e.type === 'chat.updated' && e.chat.id === chatId) {
        setChat(e.chat);
        setBusy(e.busy);
      }
    });
    return () => {
      alive = false;
      off();
    };
  }, [chatId]);

  // Лента держится у низа, пока человек сам не прокрутил вверх.
  useLayoutEffect(() => {
    const el = list.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [chat?.messages, busy]);
  const onScroll = () => {
    const el = list.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  // Поле ввода висит поверх ленты: лента прокручивается под ним, а снизу у неё отступ ровно на высоту поля —
  // последнее сообщение всегда можно докрутить выше поля. Поле растёт — лента у низа остаётся у низа.
  const main = useRef<HTMLDivElement>(null);
  const composeWrap = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = composeWrap.current;
    if (!box) return;
    const ro = new ResizeObserver(() => {
      main.current?.style.setProperty('--compose-h', `${box.offsetHeight}px`);
      const el = list.current;
      if (el && stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  // Поле ввода растёт по тексту.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    // Высоту меряем через auto, но анимируем от прежней к новой: из auto переход не идёт.
    const prev = el.style.height;
    el.style.height = 'auto';
    const next = `${Math.min(el.scrollHeight, 240)}px`;
    el.style.height = prev;
    void el.offsetHeight;
    el.style.height = next;
  }, [text]);

  useEffect(() => input.current?.focus(), [chatId]);

  const dirs = chat ? (chat.dirs ?? []) : draftDirs;
  // Макеты, по которым верстают в этом чате (упомянули @файл.pen или вставили блок макета).
  const mockups = chat && !chat.design ? (chat.mockups ?? []) : [];
  const setDirs = (next: string[]) => {
    setError(null);
    if (!chat) return setDraftDirs(next);
    bridge.core.updateChat(chat.id, { dirs: next }).catch((e) => setError(cleanErr(e)));
  };
  const addDirs = (paths: string[]) => {
    const fresh = paths.filter((p) => p && !dirs.includes(p) && p !== projectPath);
    if (fresh.length) setDirs([...dirs, ...fresh]);
  };
  const pickDir = async () => {
    const d = await bridge.pickFolder('Папка для контекста чата');
    if (d) addDirs([d]);
  };
  const addFiles = (list: FileList | File[]) => {
    const all = [...list];
    const big = all.filter((f) => f.size > MAX_MB * 1024 * 1024);
    setError(big.length ? `Файлы больше ${MAX_MB} МБ пропущены: ${big.map((f) => f.name).join(', ')}` : null);
    const ok = all
      .filter((f) => f.size <= MAX_MB * 1024 * 1024)
      .map((f, i) => ({ id: `${Date.now()}-${i}`, file: f, url: isImage(f) ? URL.createObjectURL(f) : null }));
    setFiles((prev) => [...prev, ...ok]);
  };
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const pasted = [...(e.clipboardData?.files ?? [])];
      if (pasted.length) {
        e.preventDefault();
        addFiles(pasted);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  // Агент чата мог быть выключен в настройках — отвечает включённый, с моделью по умолчанию (так же решает ядро).
  const enabled = enabledList(settings?.enabledAgents);
  const raw = chat ?? draft;
  const conf = enabled.includes(raw.agent) ? raw : { ...raw, agent: enabled[0], model: '' };
  const access = accessOf(conf);
  const sourceUi =
    !embedded &&
    layout === 'full' &&
    conf.agent === 'codex' &&
    raw.agent === 'codex' &&
    Boolean(chat ? chat.projectPath : draft.projectPath);
  const composerKey = JSON.stringify([chatId ?? null, chat ? chat.projectPath : draft.projectPath, conf.agent]);
  const composerScope = useRef({ key: composerKey, epoch: 0 });
  if (composerScope.current.key !== composerKey) composerScope.current = { key: composerKey, epoch: composerScope.current.epoch + 1 };
  const composerAlive = useRef(true);
  useEffect(() => {
    composerAlive.current = true;
    return () => {
      composerAlive.current = false;
    };
  }, []);
  const draftCreation = JSON.stringify([composerKey, draft, draftDirs]);
  const currentDraftCreation = useRef(draftCreation);
  currentDraftCreation.current = draftCreation;
  const [creatingSourceChat, setCreatingSourceChat] = useState(false);
  const jobSources = useChatJobSources(
    sourceUi && chat?.agent === 'codex' ? composerKey : null,
    busy || creatingSourceChat,
    () => {
      if (!chat) throw new Error('Сначала создайте чат.');
      return bridge.core.getChatJobReadCatalog(chat.id);
    },
    (catalog, value) => (!value || value.sources.length <= 8) && jobChatReadSelectionCurrent(catalog, value),
  );
  const createSourceChat = async () => {
    if (chatId || opening.current || creatingSourceChat || !sourceUi) return;
    const epoch = composerScope.current.epoch;
    opening.current = true;
    setCreatingSourceChat(true);
    try {
      const created = await bridge.core.createChat(draftDirs.length ? { ...draft, dirs: draftDirs } : draft);
      if (composerAlive.current && composerScope.current.epoch === epoch && currentDraftCreation.current === draftCreation)
        go({ name: 'chat', chatId: created.id });
    } catch (error) {
      if (composerAlive.current && composerScope.current.epoch === epoch) setError(cleanErr(error));
    } finally {
      opening.current = false;
      if (composerAlive.current) setCreatingSourceChat(false);
    }
  };
  const setConf = async (patch: Partial<Pick<ChatFile, 'agent' | 'model' | 'effort' | 'edits' | 'fullAccess'>>) => {
    setError(null);
    if (!chat) return setDraft((d) => ({ ...d, ...patch, ...(patch.agent && patch.model === undefined ? { model: '' } : {}) }));
    try {
      setChat(await bridge.core.updateChat(chat.id, { ...patch, ...(patch.agent && patch.model === undefined ? { model: '' } : {}) }));
    } catch (e) {
      setError(cleanErr(e));
    }
  };

  const queued = Boolean(chat?.messages.some((m) => m.queued));

  // Модель по умолчанию — из настроек ролей; поле показывает её, даже когда у чата своей модели нет.
  const [defaultModel, setDefaultModel] = useState<{ agent: AgentKind; model: string } | null>(null);
  useEffect(() => {
    let alive = true;
    bridge.core
      .chatDefaultModel(conf.agent)
      .then((model) => alive && setDefaultModel({ agent: conf.agent, model }))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [conf.agent, settings?.models, settings?.agents]);
  // В настройках пусто — модель выбирает CLI; если он уже отвечал этим агентом, показываем, какую выбрал.
  const lastModel =
    chat?.session?.agent === conf.agent ? [...chat.messages].reverse().find((m) => m.role === 'assistant' && m.model)?.model : undefined;
  const fallbackModel = (defaultModel?.agent === conf.agent ? defaultModel.model : '') || lastModel || '';
  const shownModel = conf.model || fallbackModel;

  /** Текст очищается только после ответа ядра — без этого двойной Enter отправил бы сообщение дважды. */
  const sending = useRef(false);
  const send = async (override?: string) => {
    const t = (override ?? text).trim();
    if ((!t && !files.length) || sending.current || creatingSourceChat || (chatId && !chat)) return;
    const epoch = composerScope.current.epoch;
    let sourceTurn: ReturnType<typeof jobSources.beginSend> | undefined;
    let sent = false;
    sending.current = true;
    setError(null);
    stick.current = true;
    try {
      sourceTurn = jobSources.beginSend();
      const attachments = await Promise.all(
        files.map(async (f) => ({ name: f.file.name || 'screenshot.png', data: new Uint8Array(await f.file.arrayBuffer()) })),
      );
      sourceTurn.assertCurrent();
      if (!composerAlive.current || composerScope.current.epoch !== epoch) throw new Error('Чат изменился во время подготовки сообщения.');
      let id = chat?.id;
      if (!id) {
        const created = await bridge.core.createChat(draftDirs.length ? { ...draft, dirs: draftDirs } : draft);
        id = created.id;
      }
      sourceTurn.assertCurrent();
      if (!composerAlive.current || composerScope.current.epoch !== epoch) throw new Error('Чат изменился во время подготовки сообщения.');
      // Элементы страницы: в поле — чипы, агенту — полные описания в конце сообщения.
      const said = expandPicks(t);
      await bridge.core.sendChat(id, said, attachments, sourceTurn.selection);
      sent = true;
      if (!composerAlive.current || composerScope.current.epoch !== epoch) return;
      if (override === undefined) setText((current) => (current === text ? '' : current));
      for (const f of files) if (f.url) URL.revokeObjectURL(f.url);
      const sentFiles = new Set(files.map((file) => file.id));
      setFiles((current) => current.filter((file) => !sentFiles.has(file.id)));
      if (!chat) go({ name: 'chat', chatId: id });
    } catch (e) {
      if (composerAlive.current && composerScope.current.epoch === epoch) setError(cleanErr(e));
    } finally {
      sourceTurn?.finish(sent);
      sending.current = false;
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention.onKeyDown(e)) return;
    // Чип (⌖элемент, @файл, /скилл) стирается целиком — не оставляем огрызок вроде «⌖Прямоугольник «Кнопк».
    const box = e.currentTarget;
    if ((e.key === 'Backspace' || e.key === 'Delete') && box.selectionStart === box.selectionEnd && !e.altKey && !e.metaKey) {
      const r = chipRange(text, box.selectionStart, mention.skillNames, e.key === 'Backspace');
      if (r) {
        e.preventDefault();
        // Пробел после чипа уходит вместе с ним, если перед чипом тоже пробел (или начало строки).
        const end = text[r.end] === ' ' && (r.start === 0 || /\s/.test(text[r.start - 1])) ? r.end + 1 : r.end;
        setText(text.slice(0, r.start) + text.slice(end));
        requestAnimationFrame(() => box.setSelectionRange(r.start, r.start));
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const makeTask = async () => {
    if (!chat) return;
    setToTask(true);
    setError(null);
    try {
      const d = await bridge.core.chatToTask(chat.id);
      go({ name: 'new', project: d.projectPath || undefined, draft: d });
    } catch (e) {
      setError(cleanErr(e));
    } finally {
      setToTask(false);
    }
  };

  const remove = async () => {
    if (!chat) return;
    if (!confirmDelete) return setConfirmDelete(true);
    await bridge.core.deleteChat(chat.id).catch((e) => setError(cleanErr(e)));
    go({ name: 'chat' });
  };

  const pickProject = async (value: string) => {
    if (value === '__pick') {
      const dir = await bridge.pickFolder('Папка проекта для чата');
      if (dir) setDraft((d) => ({ ...d, projectPath: dir }));
      return;
    }
    setDraft((d) => ({ ...d, projectPath: value || undefined }));
  };

  const changed = useChatChanged(chat, busy);
  const side = useSideWidth();
  const messages = chat?.messages ?? [];
  // На вопросы агента отвечают, пока после них нет сообщения человека.
  const lastUser = messages.reduce((at, m, i) => (m.role === 'user' ? i : at), -1);
  const empty = !loading && messages.length === 0;
  const pill = layout === 'pill';
  const onMessagesRef = useRef(onMessages);
  onMessagesRef.current = onMessages;
  useEffect(() => onMessagesRef.current?.(chat?.messages ?? []), [chat?.messages]);
  const projectPath = chat ? chat.projectPath : draft.projectPath;
  const modelOptions = useModelOptions(projectPath);
  const mention = useMentions({ text, setText, input, projectPath });

  /** Элемент, указанный во вкладке «Браузер»: описание — в поле ввода, курсор — после него, чтобы дописать просьбу. */
  const mentionPath = (rel: string) => {
    const el = input.current;
    const r = insertMention(text, el && document.activeElement === el ? el.selectionStart : text.length, rel);
    setText(r.text);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(r.caret, r.caret);
    });
  };
  const onPick = (el: PickedElement) => {
    setText((t) => insertPick(t, pickToken(el)));
    requestAnimationFrame(() => {
      const box = input.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
      box.scrollTop = box.scrollHeight;
    });
  };
  const projectOptions = useMemo(() => {
    const paths = projects.map((p) => p.path);
    if (draft.projectPath && !paths.includes(draft.projectPath)) paths.unshift(draft.projectPath);
    return paths;
  }, [projects, draft.projectPath]);
  // Без проекта вкладок «Код» и «Запуск» нет — остаётся браузер.
  const sidePane: ChatPane | null = (pane === 'code' || pane === 'git' || pane === 'run') && !chat?.projectPath ? 'browser' : pane;
  // Агент открыл вкладку в браузере чата (webview) — показываем её.
  const agentOpened = useChatWeb(chat?.id ?? '').agentOpened;
  const seenOpened = useRef(agentOpened);
  useEffect(() => {
    if (agentOpened > seenOpened.current && pane !== 'browser') setPane('browser');
    seenOpened.current = agentOpened;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentOpened]);
  // Закрытая панель ещё доигрывает анимацию, прежде чем уступить место полосе.
  const [shownPane, closingPane] = useSideExit(sidePane);
  const toolOk = (a: AgentKind) => Boolean(state.tools?.[a]?.path && !state.tools[a].error);

  return (
    <div className={`screen chat-screen ${embedded ? 'is-embedded' : ''}`}>
      {!embedded && (
        <header className="chat-head">
          <div className="chat-head-title">
            {chat?.titling && titleDraft === null ? (
              <TitleSkeleton wide />
            ) : chat ? (
              <input
                className="chat-title"
                value={titleDraft ?? typedTitle}
                aria-label="Название чата"
                onFocus={() => setTitleDraft(chat.title)}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={(e) => {
                  const title = e.target.value;
                  setTitleDraft(null);
                  setChat({ ...chat, title });
                  bridge.core.updateChat(chat.id, { title }).catch((err) => setError(cleanErr(err)));
                }}
                onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              />
            ) : (
              <h1 className="chat-title">Новый чат</h1>
            )}
          </div>
          <div className="chat-head-actions">
            {chat ? (
              <span className="chat-project" title={projectPath ?? 'Чат без проекта: агент работает во временной папке чата'}>
                <FolderOpen size={14} /> <span>{projectPath ? baseName(projectPath) : 'Без проекта'}</span>
              </span>
            ) : (
              <Select<string>
                className="chat-project-pick"
                ariaLabel="Проект"
                icon={<FolderOpen size={14} />}
                value={draft.projectPath ?? ''}
                minWidth={320}
                onChange={(val) => void pickProject(val)}
                options={[
                  { value: '', label: 'Без проекта', hint: 'Обычный чат, агент не видит код' },
                  ...projectOptions.map((p) => ({ value: p, label: baseName(p), hint: shortPath(p) })),
                  { value: '__pick', label: 'Выбрать папку…', icon: <FolderPlus size={14} /> },
                ]}
              />
            )}
            {chat && (
              <>
                <span className="chat-head-end">
                  <Button
                    tone="ghost"
                    icon={<ListTodo size={15} />}
                    busy={toTask}
                    disabled={busy || !messages.length}
                    onClick={() => void makeTask()}
                    title="Сформулировать задачу по переписке и открыть её в «Новой задаче»"
                  >
                    Сделать задачей
                  </Button>
                  <Button
                    tone={confirmDelete ? 'danger' : 'quiet'}
                    icon={<Trash2 size={15} />}
                    title="Удалить чат"
                    onClick={() => void remove()}
                    onBlur={() => confirmDelete && setTimeout(() => setConfirmDelete(false), 150)}
                  >
                    {confirmDelete ? 'Удалить?' : undefined}
                  </Button>
                </span>
              </>
            )}
          </div>
        </header>
      )}

      <div className={`chat-body ${chat && !embedded ? 'has-side' : ''}`}>
        <div className="chat-main" ref={main}>
          <div className="chat-list" ref={list} onScroll={onScroll} hidden={layout === 'pill'}>
            <div className="chat-feed">
              {loading && (
                <div className="center">
                  <span className="spinner big" />
                </div>
              )}
              {empty && (
                <div className="chat-empty">
                  <h2>{projectPath ? `Спросите о ${baseName(projectPath)}` : 'О чём поговорим?'}</h2>
                  <p>
                    {projectPath
                      ? access === 'full'
                        ? 'Агент видит проект и работает без песочницы: правки, коммиты, процессы — по вашей просьбе, без плана, ревью и приёмки.'
                        : access === 'edits'
                          ? 'Агент видит проект и может вносить небольшие правки по вашей просьбе — без плана, ревью и приёмки. Для заметных изменений заведите задачу.'
                          : 'Агент видит проект, но только читает файлы.'
                      : 'Обычный чат с моделью. Выберите проект сверху, чтобы агент видел код.'}
                  </p>
                  <div className="chat-suggest">
                    {(projectPath ? SUGGEST_PROJECT : SUGGEST_FREE).map((s) => (
                      <button key={s} className="chip" onClick={() => void send(s)}>
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {messages.map((m, i) =>
                m.role === 'user' ? (
                  <UserMessage key={m.id} m={m} chatId={chat!.id} skills={mention.skillNames} />
                ) : (
                  <Fragment key={m.id}>
                    <AssistantMessage
                      m={m}
                      answerable={i > lastUser}
                      onAnswer={(t) => void send(t)}
                      onAllowMcp={(t, always) =>
                        chat && void bridge.core.allowChatMcp(chat.id, { ...t, always }).catch((e) => setError(cleanErr(e)))
                      }
                      onPermission={(rid, a) => (chat ? bridge.core.answerChatPermission(chat.id, rid, a) : Promise.resolve())}
                      onGrantFull={
                        access === 'edits' && chat
                          ? () => void bridge.core.grantChatFullAccess(chat.id).catch((e) => setError(cleanErr(e)))
                          : undefined
                      }
                    />
                    {messageExtra?.(m)}
                  </Fragment>
                ),
              )}
            </div>
          </div>

          <div className="chat-compose-wrap" ref={composeWrap} hidden={layout === 'feed'}>
            {error && <p className="chat-error">{error}</p>}
            {sourceUi && (
              <details className="harness-wrap">
                <summary>Данные поиска работы для этого запроса</summary>
                {chat ? (
                  <>
                    <ChatJobSources
                      catalog={jobSources.catalog}
                      value={jobSources.value}
                      loading={jobSources.loading}
                      disabled={busy || creatingSourceChat || jobSources.locked}
                      onChange={jobSources.change}
                      onRefresh={() => void jobSources.refresh()}
                    />
                    {jobSources.value && jobSources.value.sources.length > 8 && (
                      <p role="alert">Для одного запроса можно выбрать до восьми источников. Снимите лишние источники перед отправкой.</p>
                    )}
                  </>
                ) : (
                  <div className="adapter-panel">
                    <p>Создайте чат для выбора источников. Сообщение и вложения останутся в поле ввода.</p>
                    <Button type="button" disabled={Boolean(chatId) || creatingSourceChat} onClick={() => void createSourceChat()}>
                      Создать чат для выбора источников
                    </Button>
                  </div>
                )}
              </details>
            )}
            <form
              className={`chat-compose ${pill ? 'is-pill' : ''}`}
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                // Файл или папка из вкладки «Файлы» — упоминание, а не вложение.
                const rel = e.dataTransfer.getData(PATH_DRAG);
                if (rel) return mentionPath(rel);
                // Папки с диска — в контекст чата целиком, остальное — вложениями.
                const plain: File[] = [];
                const folders: string[] = [];
                for (const item of [...e.dataTransfer.items]) {
                  const file = item.getAsFile();
                  if (!file) continue;
                  if (item.webkitGetAsEntry()?.isDirectory) folders.push(bridge.pathForFile(file));
                  else plain.push(file);
                }
                if (folders.length) addDirs(folders);
                if (plain.length) addFiles(plain);
              }}
            >
              {mention.menu}
              {(files.length > 0 || dirs.length > 0 || mockups.length > 0) && (
                <div className="chat-files">
                  {mockups.map((m) => (
                    <span key={m} className="chat-file is-mockup" title={`Макет — агент верстает по нему (только чтение): ${m}`}>
                      <PenTool size={14} />
                      <span>{baseName(m)}</span>
                      <button
                        type="button"
                        aria-label={`Отключить макет ${baseName(m)}`}
                        onClick={() =>
                          chat &&
                          bridge.core.updateChat(chat.id, { mockups: mockups.filter((x) => x !== m) }).catch((e) => setError(cleanErr(e)))
                        }
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                  {dirs.map((d) => (
                    <span key={d} className="chat-file is-dir" title={d}>
                      <Folder size={14} />
                      <span>{baseName(d)}</span>
                      <button
                        type="button"
                        aria-label={`Убрать папку ${baseName(d)} из контекста`}
                        onClick={() => setDirs(dirs.filter((x) => x !== d))}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                  {files.map((f) => (
                    <span key={f.id} className="chat-file">
                      {f.url ? <img src={f.url} alt="" /> : <FileText size={14} />}
                      <span>{f.file.name || 'скриншот'}</span>
                      <button type="button" aria-label="Убрать" onClick={() => setFiles((x) => x.filter((y) => y.id !== f.id))}>
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="chat-compose-row">
                {pill && (
                  <ComposePlus
                    effort={EFFORT_LEVELS[conf.agent].length > 0 ? effortOf(conf.agent, conf.effort) : null}
                    effortOptions={effortOptions(conf.agent)}
                    onFiles={() => fileInput.current?.click()}
                    onFolder={() => void pickDir()}
                    onEffort={(effort) => void setConf({ effort })}
                    disabled={busy}
                  />
                )}
                <div className="compose-field">
                  {/* Подложка с тем же текстом: «/скилл» и «@путь» в ней — чипы; сам textarea прозрачный поверх. */}
                  <div className="compose-mirror" ref={mirror} aria-hidden>
                    {mentionSegments(text, mention.skillNames).map((seg, i) =>
                      seg.kind === 'pick' ? (
                        // Знак ⌖ занимает своё место в тексте, но виден вместо него значок — курсор не съезжает.
                        <span key={i} className="compose-chip is-pick">
                          <span className="pick-ico">{PICK_MARK}</span>
                          {seg.text.slice(PICK_MARK.length)}
                        </span>
                      ) : seg.kind ? (
                        <span key={i} className={`compose-chip is-${seg.kind}`}>
                          {seg.text}
                        </span>
                      ) : (
                        <span key={i}>{seg.text}</span>
                      ),
                    )}
                    {/* Пустая строка в конце текста иначе не занимает высоту. */}
                    {'\u200b'}
                  </div>
                  <textarea
                    ref={input}
                    rows={1}
                    value={text}
                    placeholder={
                      pill
                        ? busy
                          ? 'Агент работает — уточнение уйдёт следом'
                          : 'Опишите правку… @ — файл, / — скилл'
                        : busy
                          ? 'Агент отвечает — можно дописать уточнение, оно уйдёт следующим'
                          : conf.edits && projectPath
                            ? 'Спросите или попросите правку… @ — файл, / — скилл'
                            : projectPath
                              ? 'Напишите сообщение… @ — файл, / — скилл'
                              : 'Напишите сообщение… / — скилл'
                    }
                    onChange={(e) => {
                      setText(e.target.value);
                      mention.onInput();
                    }}
                    onSelect={mention.onCaret}
                    onPaste={(e) => {
                      // Скопированный блок макета (⌘C на холсте) — чипом-указателем, а не JSON-ом.
                      const ref = clipRef(e.clipboardData.getData('text/plain'));
                      if (!ref) return;
                      e.preventDefault();
                      const box = e.currentTarget;
                      const a = box.selectionStart;
                      const b = box.selectionEnd;
                      const before = text.slice(0, a);
                      const after = text.slice(b);
                      const insert = `${before && !/\s$/.test(before) ? ' ' : ''}${refToken(ref.label, ref.full)}${/^\s/.test(after) ? '' : ' '}`;
                      setText(before + insert + after);
                      requestAnimationFrame(() => box.setSelectionRange(a + insert.length, a + insert.length));
                    }}
                    onKeyDown={onKey}
                    onScroll={(e) => mirror.current && (mirror.current.scrollTop = e.currentTarget.scrollTop)}
                  />
                </div>
              </div>
              <div className="chat-compose-bar">
                {!pill && (
                  <>
                    <button type="button" className="chat-attach" aria-label="Прикрепить файлы" onClick={() => fileInput.current?.click()}>
                      <Paperclip size={16} />
                      <span className="compose-tip" role="tooltip">
                        <strong>Прикрепить файлы</strong>
                        <span>Файлы и картинки. Картинку можно вставить из буфера.</span>
                      </span>
                    </button>
                    <button type="button" className="chat-attach" aria-label="Добавить папку в контекст" onClick={() => void pickDir()}>
                      <FolderPlus size={16} />
                      <span className="compose-tip" role="tooltip">
                        <strong>Добавить папку</strong>
                        <span>Агент сможет читать её файлы. Папку можно перетащить в поле.</span>
                      </span>
                    </button>
                  </>
                )}
                <input
                  ref={fileInput}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    if (e.target.files) addFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <Select<ChatAccess>
                  className={`chat-mode is-${access}`}
                  ariaLabel="Режим"
                  title="Что агенту можно в этом чате"
                  icon={access === 'read' ? <Eye size={14} /> : access === 'edits' ? <Pencil size={14} /> : <ShieldOff size={14} />}
                  value={access}
                  minWidth={300}
                  disabled={busy}
                  onChange={(a) => a !== access && void setConf(accessPatch(a))}
                  options={ACCESS_OPTIONS}
                />
                <AgentModelPicker
                  agents={enabled}
                  agent={conf.agent}
                  model={conf.model}
                  fallback={fallbackModel}
                  options={modelOptions}
                  missing={(a) => !toolOk(a)}
                  disabled={busy}
                  onPick={(agent, model) => void setConf(agent === conf.agent ? { model } : { agent, model })}
                />
                {!pill && EFFORT_LEVELS[conf.agent].length > 0 && (
                  <Select<string>
                    className={`chat-effort${effortOf(conf.agent, conf.effort) ? '' : ' is-default'}`}
                    ariaLabel="Уровень рассуждений"
                    title="Уровень рассуждений (effort): выше — дольше и дороже, но тщательнее"
                    icon={<Brain size={14} />}
                    value={effortOf(conf.agent, conf.effort)}
                    minWidth={280}
                    disabled={busy}
                    onChange={(effort) => void setConf({ effort })}
                    options={effortOptions(conf.agent)}
                  />
                )}
                <span className="chat-compose-end">
                  <DictationButton
                    onText={(t) => {
                      const el = input.current;
                      setText((prev) => insertDictation(prev, t, el?.selectionStart ?? prev.length).value);
                      el?.focus();
                    }}
                  />
                  {busy && (
                    <button
                      type="button"
                      className="chat-send is-stop"
                      title={queued ? 'Остановить ответ — сообщения из очереди уйдут сразу' : 'Остановить ответ'}
                      onClick={() => chat && bridge.core.stopChat(chat.id).catch(() => {})}
                    >
                      <Square size={13} />
                    </button>
                  )}
                  {(!busy || text.trim() || files.length > 0) && (
                    <button
                      type="submit"
                      className="chat-send"
                      disabled={(!text.trim() && !files.length) || jobSources.blocked || creatingSourceChat || Boolean(chatId && !chat)}
                      aria-label={busy ? 'В очередь: уйдёт после ответа' : 'Отправить'}
                      title={busy ? 'В очередь: уйдёт после ответа' : undefined}
                    >
                      <ArrowUp size={16} />
                    </button>
                  )}
                </span>
              </div>
            </form>
          </div>
        </div>
        {chat && shownPane && !embedded && (
          <ChatSide
            chat={chat}
            busy={busy}
            closing={closingPane}
            pane={shownPane}
            model={shownModel}
            onPick={onPick}
            onRef={(r) => {
              setText((t) => insertPick(t, refToken(r.label, r.full)));
              requestAnimationFrame(() => {
                const box = input.current;
                if (!box) return;
                box.focus();
                box.setSelectionRange(box.value.length, box.value.length);
              });
            }}
            onMention={mentionPath}
            onPane={setPane}
            width={side.width}
            onResize={side.startResize}
            onResetWidth={side.reset}
          />
        )}
        {/* Полоса значков — всегда справа; выбранный инструмент открывается слева от неё. */}
        {chat && !embedded && <ChatSideRail chat={chat} changed={changed} active={sidePane} onOpen={setPane} />}
        {/* Черновик с проектом: инструменты справа доступны сразу — значок заводит чат и открывает его на этой вкладке
            (например, «Макет» — выбрать блок, который верстать, ещё до первого сообщения). */}
        {!chat && !embedded && draft.projectPath && (
          <ChatSideRail chat={draftRailChat(draft.projectPath)} changed={null} active={null} onOpen={(p) => p && void openDraftPane(p)} />
        )}
      </div>
    </div>
  );
}

function UserMessage({ m, chatId, skills }: { m: ChatMessage; chatId: string; skills: ReadonlySet<string> }) {
  // Раздел с полными описаниями элементов — для агента; в пузыре — только чипы.
  const shown = splitPicks(m.text);
  return (
    <div className={`chat-msg is-user ${m.queued ? 'is-queued' : ''}`}>
      {m.attachments?.length ? (
        <div className="chat-msg-files">
          {m.attachments.map((f) => (
            <button key={f} className="chat-file" title={f} onClick={() => void bridge.openPath(f)}>
              <FileText size={13} />
              <span>{shownName(f)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {m.text && (
        <p>
          {/* «/скилл», «@путь» и элементы страницы — чипами, как в поле ввода; описания элементов — в подсказке. */}
          {mentionSegments(shown.text, skills).map((seg, i) =>
            seg.kind === 'pick' ? (
              <span key={i} className="msg-chip is-pick" title={shown.details.get(seg.text.slice(PICK_MARK.length))}>
                <span className="pick-ico">{PICK_MARK}</span>
                {seg.text.slice(PICK_MARK.length)}
              </span>
            ) : seg.kind ? (
              <span key={i} className={`msg-chip is-${seg.kind}`}>
                {seg.text}
              </span>
            ) : (
              <span key={i}>{seg.text}</span>
            ),
          )}
        </p>
      )}
      {m.queued && (
        <div className="chat-queued">
          <Clock size={12} />
          <span>Уйдёт после ответа</span>
          <button
            type="button"
            onClick={() => void bridge.core.stopChat(chatId).catch(() => {})}
            title="Остановить текущий ответ и сразу отправить это сообщение"
          >
            Прервать и отправить
          </button>
          <button type="button" onClick={() => void bridge.core.unqueueChat(chatId, m.id).catch(() => {})}>
            Убрать
          </button>
        </div>
      )}
    </div>
  );
}

/** «+» у поля в одну строку: вложения, папка и уровень рассуждений — одним меню над полем. */
function ComposePlus({
  effort,
  effortOptions: levels,
  onFiles,
  onFolder,
  onEffort,
  disabled,
}: {
  effort: string | null;
  effortOptions: { value: string; label: ReactNode; hint?: ReactNode }[];
  onFiles: () => void;
  onFolder: () => void;
  onEffort: (e: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useOutside(open, [box], () => setOpen(false));
  const act = (f: () => void) => () => {
    setOpen(false);
    f();
  };
  return (
    <span className="compose-plus" ref={box}>
      <button
        type="button"
        className={`chat-attach compose-plus-btn ${open ? 'is-open' : ''}`}
        aria-label="Вложения и настройки"
        aria-expanded={open}
        title="Файлы, папка, рассуждения"
        onClick={() => setOpen(!open)}
      >
        <Plus size={17} />
      </button>
      {open && (
        <div className="compose-plus-menu" role="menu" aria-label="Вложения и настройки">
          <button type="button" role="menuitem" onClick={act(onFiles)}>
            <Paperclip size={14} /> Прикрепить файлы
          </button>
          <button type="button" role="menuitem" onClick={act(onFolder)}>
            <FolderPlus size={14} /> Добавить папку в контекст
          </button>
          {effort !== null && (
            <>
              <span className="compose-plus-sep" />
              <span className="compose-plus-head">
                <Brain size={13} /> Рассуждения
              </span>
              {levels.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={effort === o.value}
                  disabled={disabled}
                  className={effort === o.value ? 'is-on' : ''}
                  onClick={act(() => onEffort(o.value))}
                >
                  <span className="compose-plus-dot" aria-hidden />
                  {o.label}
                </button>
              ))}
            </>
          )}
        </div>
      )}
    </span>
  );
}

/** Чат-заготовка для полосы инструментов в черновике: проект выбран, сообщений ещё нет. */
function draftRailChat(projectPath: string): ChatFile {
  return { id: '', title: '', projectPath, agent: 'claude', messages: [], createdAt: '', updatedAt: '' } as unknown as ChatFile;
}
