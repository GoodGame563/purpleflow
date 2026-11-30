// Сессия «Дизайн»: макет .pen и чат с агентом. Без chatId — первый шаг новой сессии: выбрать файл макета
// (из проекта, недавний, открыть с диска или создать новый). С chatId — редактор: слои, холст, инспектор, чат.
// Этап 1 — просмотр: холст показывает и выделяет, агент читает макет как JSON.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Layers,
  PanelLeftClose,
  Ellipsis,
  ChevronRight,
  FolderOpen,
  FolderSearch,
  Maximize,
  MessagesSquare,
  Palette,
  Minus,
  PanelRightOpen,
  PenTool,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
} from 'lucide-react';
import { affectedRoots, applyOps, type DesignOp, type PenDocument, type PenNode, type RawNode, type RawPen } from '@purpleflow/design';
import type { DesignOpWire, DesignRaw } from '../../../shared/ipc';
import type { AgentKind, ChatFile, ChatMessage, ProjectListItem } from '@purpleflow/core';
import { useStore } from '../lib/store';
import { bridge, cleanErr } from '../lib/api';
import { shortPath, when } from '../lib/format';
import { DesignResources } from '../lib/designResources';
import { buildDoc, nodeAt, pathOf } from '../lib/designDoc';
import { exportSvg } from '../lib/designSvg';
import { DesignThumb } from '../components/DesignThumb';
import { Button } from '../components/ui';
import { Select, useOutside } from '../components/Dropdown';
import { DesignCanvas, exportPng, isFree, rootOf, type AgentMark, type DesignCanvasApi } from '../components/DesignCanvas';
import { ChatScreen } from './Chat';
import { Inspector, LayerIcon } from './DesignInspector';
import { DesignSystem } from './DesignSystem';
import { blockRef } from '../lib/designRef';
import type { BindApi } from './DesignBind';
import { extractToLibrary, freeName, textStyles, tokensOf, typeForProp } from '../lib/designTokens';
import { closeLibs, importsOf, LIB_ALIAS, LIB_FILE, openLibs, relImport, type Lib } from '../lib/designLibs';
import { usePaneWidth } from '../lib/usePaneWidth';

const LAYERS_W_KEY = 'purpleflow.designLayersWidth';
const PROPS_W_KEY = 'purpleflow.designPropsWidth';
const PROPS_HIDDEN_KEY = 'purpleflow.designPropsHidden';
const SIDE_KEY = 'purpleflow.designSide';
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const dirName = (p: string) => p.replace(/[\\/][^\\/]*$/, '') || p;

export function DesignScreen({ chatId, initialProject }: { chatId?: string; initialProject?: string }) {
  return chatId ? <DesignEditor key={chatId} chatId={chatId} /> : <DesignPicker initialProject={initialProject} />;
}

/** Проект, в чьей папке лежит файл (самый глубокий из подходящих); нет — без проекта. */
function projectOf(file: string, projects: ProjectListItem[]): string | undefined {
  return projects
    .map((p) => p.path)
    .filter((p) => file.startsWith(p.endsWith('/') ? p : `${p}/`))
    .sort((a, b) => b.length - a.length)[0];
}

// ——— Первый шаг: выбор файла ———

function DesignPicker({ initialProject }: { initialProject?: string }) {
  const { state, go } = useStore();
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [project, setProject] = useState<string>(initialProject ?? '');
  const [files, setFiles] = useState<{ path: string; mtime: number }[] | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void bridge.core
      .listProjects()
      .then((list) => {
        const ok = list.filter((p) => p.exists);
        setProjects(ok);
        if (!initialProject && ok[0]) setProject((cur) => cur || ok[0].path);
      })
      .catch(() => {});
  }, [initialProject]);
  useEffect(() => {
    if (!project) return setFiles([]);
    setFiles(null);
    let live = true;
    void bridge.core
      .listDesignFiles(project)
      .then((f) => live && setFiles(f))
      .catch(() => live && setFiles([]));
    return () => {
      live = false;
    };
  }, [project]);

  // Недавние — файлы прошлых сессий дизайна, по одному на файл.
  const recent = useMemo(() => {
    const seen = new Set<string>();
    return state.chats.filter((c) => c.design && !c.design.missing && !seen.has(c.design.file) && seen.add(c.design.file)).slice(0, 6);
  }, [state.chats]);
  const q = query.trim().toLowerCase();
  const shown = (files ?? []).filter((f) => !q || f.path.toLowerCase().includes(q));

  const open = async (file: string) => {
    setBusy(true);
    setError(null);
    try {
      const chat = await bridge.core.createChat({
        designFile: file,
        projectPath: projectOf(file, projects),
        agent: state.settings?.agents.executor,
      });
      go({ name: 'design', chatId: chat.id });
    } catch (e) {
      setError(cleanErr(e));
      setBusy(false);
    }
  };
  const openFromDisk = async () => {
    const f = await bridge.pickDesign(project || undefined);
    if (f) await open(f);
  };
  const create = async () => {
    const f = await bridge.saveDesign(project || undefined);
    if (!f) return;
    try {
      await open(await bridge.core.newDesignFile(f));
    } catch (e) {
      setError(cleanErr(e));
    }
  };

  return (
    <div className="screen design-pick">
      <header className="design-pick-head">
        <span className="design-pick-icon">
          <PenTool size={20} />
        </span>
        <div>
          <h1>Новый дизайн</h1>
          <p className="muted">Выберите макет .pen — его будете править вы мышью и агент по просьбе.</p>
        </div>
      </header>
      {error && <p className="inline-error">{error}</p>}
      <div className="design-pick-actions">
        <Button tone="primary" icon={<Plus size={15} />} onClick={() => void create()} disabled={busy}>
          Новый макет…
        </Button>
        <Button icon={<FolderOpen size={15} />} onClick={() => void openFromDisk()} disabled={busy}>
          Открыть файл…
        </Button>
      </div>

      <section className="panel design-pick-panel">
        <header className="design-pick-bar">
          <h3>Макеты в проекте</h3>
          <Select<string>
            className="design-pick-project"
            ariaLabel="Проект"
            icon={<FolderOpen size={14} />}
            value={project}
            minWidth={300}
            placeholder="Выберите проект"
            onChange={setProject}
            options={projects.map((p) => ({ value: p.path, label: baseName(p.path), hint: shortPath(p.path) }))}
          />
          <label className="design-pick-search">
            <Search size={13} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Найти макет" aria-label="Найти макет" />
          </label>
        </header>
        {!project ? (
          <p className="muted">Проектов пока нет — откройте файл с диска или создайте новый макет.</p>
        ) : files === null ? (
          <p className="muted">Ищу макеты…</p>
        ) : shown.length === 0 ? (
          <p className="muted">{q ? 'Ничего не нашлось.' : 'В этом проекте макетов .pen нет — создайте новый или откройте файл.'}</p>
        ) : (
          <ul className="design-files" aria-label="Макеты в проекте">
            {shown.map((f) => (
              <li key={f.path}>
                <button type="button" disabled={busy} onClick={() => void open(`${project}/${f.path}`)}>
                  <DesignThumb file={`${project}/${f.path}`} />
                  <span className="design-file-name">{baseName(f.path)}</span>
                  <span className="design-file-dir">{dirName(f.path) === f.path ? '' : dirName(f.path)}</span>
                  <span className="design-file-when">{when(new Date(f.mtime).toISOString())}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {recent.length > 0 && (
        <section className="panel design-pick-panel">
          <header className="design-pick-bar">
            <h3>Недавние</h3>
          </header>
          <ul className="design-files" aria-label="Недавние макеты">
            {recent.map((c) => (
              <li key={c.id}>
                <button type="button" disabled={busy} onClick={() => void open(c.design!.file)}>
                  <DesignThumb file={c.design!.file} />
                  <span className="design-file-name">{baseName(c.design!.file)}</span>
                  <span className="design-file-dir">{shortPath(dirName(c.design!.file))}</span>
                  <span className="design-file-when">{when(c.updatedAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

// ——— Редактор ———

type Loaded = { doc: PenDocument; ms: number } | { error: string; missing?: boolean } | null;

function DesignEditor({ chatId }: { chatId: string }) {
  const { go } = useStore();
  const [chat, setChat] = useState<ChatFile | null>(null);
  const [loaded, setLoaded] = useState<Loaded>(null);
  const [selected, setSelected] = useState<PenNode | null>(null);
  const [zoom, setZoom] = useState(0.1);
  const [tick, setTick] = useState(0);
  const [filter, setFilter] = useState('');
  // Ширины дерева слева и свойств справа — тянутся за край (как панель навигации), запоминаются.
  const layers = usePaneWidth(LAYERS_W_KEY, 300, 220, 560, 'right');
  const props = usePaneWidth(PROPS_W_KEY, 288, 248, 440, 'left');
  // Боковые панели сворачиваются — холст занимает их место; выбор запоминается.
  const [propsHidden, toggleProps] = useHidden(PROPS_HIDDEN_KEY);
  const layersRef = useRef<HTMLElement>(null);
  /** Ветки дерева, которые человек раскрыл или свернул сам (по адресу узла); остальные — по выделению. */
  const [toggled, setToggled] = useState<Map<string, boolean>>(() => new Map());
  // Выбрали блок — путь к нему снова раскрыт, даже если ветку раньше свернули стрелкой.
  useEffect(() => {
    if (!selected) return;
    setToggled((m) => {
      let next: Map<string, boolean> | null = null;
      for (let n: PenNode | null = selected; n; n = n.$.parent) {
        const key = pathOf(n);
        if (m.get(key) === false) (next ??= new Map(m)).delete(key);
      }
      return next ?? m;
    });
  }, [selected]);
  // Выбрали на холсте — строка в дереве прокручивается в вид (после раскрытия ветки).
  useEffect(() => {
    if (!selected) return;
    const key = pathOf(selected);
    requestAnimationFrame(() => layersRef.current?.querySelector(`[data-path="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'nearest' }));
  }, [selected]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useOutside(more, [moreRef], () => {
    setMore(false);
    setConfirmDelete(false);
  });
  const [exporting, setExporting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const canvasApi = useRef<DesignCanvasApi>(null);
  const file = chat?.design?.file;
  const resources = useMemo(() => (file ? new DesignResources(dirName(file), () => setTick((t) => t + 1)) : null), [file]);
  useEffect(() => () => resources?.dispose(), [resources]);

  useEffect(() => {
    let live = true;
    void bridge.core.getChat(chatId).then((r) => live && setChat(r?.chat ?? null));
    return () => {
      live = false;
    };
  }, [chatId]);

  // Живой документ: исходник — копия документа из main (один на файл для всех сессий), правки приходят событиями.
  const raw = useRef<RawPen | null>(null);
  const opened = useRef<string | null>(null);
  const [flash, setFlash] = useState<string[]>([]);
  const selPath = useRef<string | null>(null);
  selPath.current = selected ? pathOf(selected) : null;

  // Пересборка после правки — только задетых фреймов верхнего уровня: остальные берутся из прошлого документа.
  // Сборки идут по очереди: следующая строится на результате предыдущей, иначе потеряла бы её правки.
  const built = useRef<PenDocument | null>(null);
  const dirty = useRef<Set<string> | 'all'>('all');
  const queue = useRef<Promise<void>>(Promise.resolve());
  const markDirty = (d: Set<string> | 'all') => {
    if (d === 'all' || dirty.current === 'all') dirty.current = 'all';
    else for (const id of d) dirty.current.add(id);
  };
  /** Пересобрать документ из исходника; keep — сохранить камеру и выделение (по адресу). */
  const rebuild = (keep: boolean) =>
    (queue.current = queue.current
      .then(async () => {
        if (!raw.current || !resources) return;
        const d = keep && built.current ? dirty.current : 'all';
        dirty.current = new Set();
        const t0 = performance.now();
        const doc = await buildDoc(
          raw.current,
          resources,
          built.current && d !== 'all' ? { prev: built.current, dirty: d } : undefined,
          importsOf(libs.current),
        );
        built.current = doc;
        setLoaded({ doc, ms: Math.round(performance.now() - t0) });
        const p = selPath.current;
        setSelected(keep && p ? nodeAt(doc, p) : null);
        if (!keep) fitOnLoad.current = true;
      })
      .catch(() => {}));
  // «Показать всё» после открытия — когда холст уже получил документ: из кадра раньше он мог ещё не отрисоваться
  // (большой макет), и камера оставалась по умолчанию — макет мелко в углу.
  const fitOnLoad = useRef(false);
  useEffect(() => {
    if (!fitOnLoad.current || !loaded || !('doc' in loaded) || !canvasApi.current) return;
    fitOnLoad.current = false;
    canvasApi.current.fitAll();
  }, [loaded]);
  // Общая дизайн-система: библиотеки из imports макета — открыты рядом с ним; меняются — перерисовывается всё.
  const libs = useRef<Lib[]>([]);
  const [libState, setLibState] = useState<{ libs: Lib[]; missing: string[]; candidates: string[] }>({
    libs: [],
    missing: [],
    candidates: [],
  });
  const syncLibs = async () => {
    if (!file || !raw.current) return;
    const next = await openLibs(file, raw.current);
    closeLibs(libs.current);
    libs.current = next.libs;
    const candidates = (await bridge.design.libraries(dirName(file)).catch(() => [] as string[])).filter(
      (f) => !next.libs.some((l) => l.file === f),
    );
    setLibState({ libs: next.libs, missing: next.missing, candidates });
  };
  /** Открыть файл у хозяина документа (main); повторно — перечитать с диска. */
  const load = async (fresh = false) => {
    if (!file || !resources) return;
    try {
      if (fresh && opened.current) {
        await bridge.design.close(opened.current);
        opened.current = null;
      }
      const r = await bridge.design.open(file);
      opened.current = file;
      raw.current = r.raw as unknown as RawPen;
      await syncLibs();
      await rebuild(fresh);
    } catch (e) {
      const msg = cleanErr(e);
      setLoaded({ error: msg, missing: /ENOENT|no such file/i.test(msg) });
    }
  };
  useEffect(() => {
    void load();
    return () => {
      if (opened.current) void bridge.design.close(opened.current);
      opened.current = null;
      closeLibs(libs.current);
      libs.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- открываем при смене файла
  }, [file]);
  // Правки (свои, другой сессии этого файла, агента) и перечитанный файл — от хозяина документа.
  useEffect(() => {
    if (!file) return;
    return bridge.design.onEvent((e) => {
      if (e.type === 'focus') return;
      // Правка общей системы — у её копии; макет перерисовывается целиком (токены могут стоять где угодно).
      const lib = libs.current.find((l) => l.file === e.file);
      if (lib) {
        if (e.type === 'reset') lib.raw = e.raw as unknown as RawPen;
        else
          try {
            applyOps(lib.raw, e.batch.applied as unknown as DesignOp[]);
          } catch {
            void syncLibs().then(() => (markDirty('all'), rebuild(true)));
            return;
          }
        setLibState((s) => ({ ...s, libs: [...libs.current] }));
        markDirty('all');
        void rebuild(true);
        return;
      }
      if (e.file !== file || !raw.current) return;
      if (e.type === 'reset') {
        raw.current = e.raw as unknown as RawPen;
        markDirty('all');
        void syncLibs().then(() => rebuild(true));
        return;
      } else {
        const ops = e.batch.applied as unknown as DesignOp[];
        if (ops.some((o) => o.op === 'imports')) {
          try {
            applyOps(raw.current, ops);
          } catch {
            void load(true);
            return;
          }
          markDirty('all');
          void syncLibs().then(() => rebuild(true));
          return;
        }
        // Задетые фреймы: откуда (до правки — удалённый узел потом не найти) и куда (после).
        const ids = ops.flatMap((o) => [
          'path' in o ? o.path : '',
          'parent' in o && o.parent ? o.parent : '',
          o.op === 'insert' && o.node.id ? o.node.id : '',
        ]);
        const before = affectedRoots(raw.current, ids.filter(Boolean));
        try {
          applyOps(raw.current, ops);
          markDirty(
            ops.some((o) => o.op === 'var' || o.op === 'themes')
              ? 'all'
              : new Set([...before, ...affectedRoots(raw.current, [...ids, ...e.batch.touched].filter(Boolean))]),
          );
        } catch {
          // Копия разошлась с документом — перечитываем целиком.
          void load(true);
          return;
        }
        if (e.batch.by === 'agent') {
          setFlash(e.batch.touched);
          window.setTimeout(() => setFlash([]), 1600);
        }
      }
      void rebuild(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  // Ходы агента с правками макета — под ними кнопка отмены; обновляются с каждой правкой.
  const [turns, setTurns] = useState<string[]>([]);
  const [undoNote, setUndoNote] = useState<{ turn: string; text: string; force?: boolean } | null>(null);
  useEffect(() => {
    if (!file || !chat) return;
    const refresh = () =>
      void bridge.design
        .turns(file, chat.id)
        .then(setTurns)
        .catch(() => {});
    refresh();
    return bridge.design.onEvent((e) => e.file === file && e.type !== 'focus' && refresh());
  }, [file, chat]);
  // Левая панель — вкладки «Слои» и «Чат». Пока чат не на виду, ответ агента — всплывашкой на холсте.
  // Слева — вкладки «Слои» и «Чат» над панелью; повторное нажатие на открытую вкладку закрывает панель.
  const [side, setSideState] = useState<SidePanel | null>(() => {
    try {
      const v = localStorage.getItem(SIDE_KEY);
      return v === 'none' ? null : v === 'chat' || v === 'system' ? v : 'layers';
    } catch {
      return 'layers';
    }
  });
  const setSide = (v: SidePanel | null) => {
    setSideState(v);
    try {
      localStorage.setItem(SIDE_KEY, v ?? 'none');
    } catch {
      /* без запоминания */
    }
  };
  const openChat = () => setSide('chat');
  // Панели лежат поверх холста: сколько его закрыто слева и справа — для «вписать», таблетки масштаба и всплывашки.
  const insets = {
    left: side ? GAP + layers.width + GAP : GAP,
    right: propsHidden ? GAP : props.width + GAP * 2,
    top: 64,
    bottom: 80,
  };
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hiddenFor, setHiddenFor] = useState<string | null>(null);
  const [hover, setHover] = useState(false);
  const last = messages.at(-1);
  const reply = last?.role === 'assistant' ? last : null;
  // Открыли сессию — старый ответ всплывашкой не показываем.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !messages.length) return;
    seeded.current = true;
    if (reply && !reply.pending) setHiddenFor(reply.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- только первая порция сообщений
  }, [messages]);
  useEffect(() => {
    if (!reply || reply.pending || hover || hiddenFor === reply.id) return;
    const t = window.setTimeout(() => setHiddenFor(reply.id), 8000);
    return () => window.clearTimeout(t);
  }, [reply, hover, hiddenFor]);
  // Агент спрашивает или просит разрешения — ответить можно только в ленте: открываем её сами.
  const asks = Boolean(
    reply &&
    (reply.needsFullAccess ||
      reply.parts?.some((p) => p.kind === 'question' || p.kind === 'offer' || (p.kind === 'permission' && p.state === 'pending'))),
  );
  useEffect(() => {
    if (asks && seeded.current && hiddenFor !== reply?.id) openChat();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asks, reply?.id]);
  const chatShown = side === 'chat';
  // Пока агент работает — всплывашки нет, это видно по самому полю ввода; всплывает уже ответ.
  const bubble = reply && !reply.pending && hiddenFor !== reply.id && !chatShown ? reply : null;
  // Где сейчас агент: узлы, за которые он взялся в этом ходе; ход кончился — курсор чуть погодя уходит.
  const [agentAt, setAgentAt] = useState<{ paths: string[]; edit: boolean } | null>(null);
  useEffect(() => {
    if (!file || !chat) return;
    return bridge.design.onEvent((e) => {
      if (e.type === 'focus' && e.file === file && e.session === chat.id) setAgentAt({ paths: e.paths, edit: e.edit });
    });
  }, [file, chat]);
  const working = Boolean(reply?.pending);
  useEffect(() => {
    if (working || !agentAt) return;
    const t = window.setTimeout(() => setAgentAt(null), 1800);
    return () => window.clearTimeout(t);
  }, [working, agentAt]);
  // ——— Правка человеком: операции хозяину документа; правка вернётся событием (как и у других сессий файла). ———
  // Правки идут в макет или в его общую систему; ⌘Z отменяет последнюю — в том файле, куда она ушла.
  const edits = useRef<string[]>([]);
  const redos = useRef<string[]>([]);
  const commitTo = async (target: string, ops: DesignOp[]) => {
    if (!chat || !ops.length) return;
    try {
      await bridge.design.apply(target, chat.id, ops as unknown as DesignOpWire[]);
      edits.current.push(target);
      redos.current = [];
    } catch (e) {
      setNote(cleanErr(e));
    }
  };
  const commit = async (ops: DesignOp[]) => {
    if (file) await commitTo(file, ops);
  };
  const undoLast = async () => {
    if (!file || !chat) return;
    const target = edits.current.pop() ?? file;
    const r = await bridge.design.undo(target, { session: chat.id });
    if (r.ok) redos.current.push(target);
  };
  const redoLast = async () => {
    if (!file || !chat) return;
    const target = redos.current.pop() ?? file;
    const r = await bridge.design.redo(target, chat.id);
    if (r.ok) edits.current.push(target);
  };
  const [textEdit, setTextEdit] = useState<{
    node: PenNode;
    rect: { x: number; y: number; w: number; h: number };
    value: string;
    fontSize: number;
  } | null>(null);
  const startTextEdit = (n: PenNode) => {
    const rect = canvasApi.current?.screenRect(n);
    if (!rect) return;
    setTextEdit({
      node: n,
      rect,
      value: String(n.content ?? ''),
      fontSize: Math.max(10, (n.$.fs ?? 14) * (canvasApi.current?.zoom() ?? 1)),
    });
  };
  const finishTextEdit = (value: string) => {
    const t = textEdit;
    setTextEdit(null);
    if (t && value !== t.value) void commit([{ op: 'set', path: pathOf(t.node), props: { content: value } }]);
  };
  // ——— Картинки: в <макет>.assets/ рядом с макетом, в .pen — относительный путь. ———
  const imageFill = (url: string) => ({ type: 'image', url, mode: 'fill' });
  /** Бросили картинки на холст: на фигуру — её заливкой; на фрейм или пустое место — новым прямоугольником её размера. */
  const dropImages = async (files: File[], at: { x: number; y: number }, hit: PenNode | null) => {
    if (!file) return;
    try {
      for (const [i, f] of files.entries()) {
        const src = bridge.pathForFile(f);
        if (!src) continue;
        const url = await bridge.design.addImage(file, src);
        if (hit && (hit.type === 'rectangle' || hit.type === 'ellipse') && files.length === 1) {
          await commit([{ op: 'set', path: pathOf(hit), props: { fill: imageFill(url) } }]);
          continue;
        }
        const bmp = await createImageBitmap(f).catch(() => null);
        const k = bmp ? Math.min(1, 480 / Math.max(bmp.width, bmp.height)) : 1;
        const w = Math.round((bmp?.width ?? 240) * k);
        const h = Math.round((bmp?.height ?? 160) * k);
        // Фрейм под точкой (сам или родитель того, что под ней) со свободной раскладкой — внутрь, иначе — на холст.
        let frame: PenNode | null = hit;
        while (frame && !(frame.type === 'frame' && frame.layout === 'none' && !pathOf(frame).includes('/'))) frame = frame.$.parent;
        const ox = frame ? at.x - frame.$.ax : at.x;
        const oy = frame ? at.y - frame.$.ay : at.y;
        await commit([
          {
            op: 'insert',
            parent: frame?.id ?? null,
            node: {
              type: 'rectangle',
              name: f.name.replace(/\.[^.]+$/, ''),
              x: Math.round(ox + i * 20),
              y: Math.round(oy + i * 20),
              width: w,
              height: h,
              fill: imageFill(url),
            },
          },
        ]);
      }
    } catch (e) {
      setNote(cleanErr(e));
    }
  };
  const pickImageFor = async (n: PenNode) => {
    if (!file) return;
    const src = await bridge.design.pickImage();
    if (!src) return;
    try {
      const url = await bridge.design.addImage(file, src);
      await commit([{ op: 'set', path: pathOf(n), props: { fill: imageFill(url) } }]);
    } catch (e) {
      setNote(cleanErr(e));
    }
  };

  /** Поддерево узла из исходника (для копирования и дублирования) — без id: при вставке выдадутся новые. */
  const rawCopy = (n: PenNode): RawNode | null => {
    const id = pathOf(n);
    if (!raw.current || id.includes('/')) return null;
    const found = findRaw(raw.current.children, id);
    return found ? stripIds(structuredClone(found)) : null;
  };
  /** Вставить узлы рядом с выделенным (в тот же родитель, следом) или внутрь выделенного фрейма. */
  const paste = (nodes: RawNode[], into: PenNode | null, after: PenNode | null, before: DesignOp[] = []) => {
    const parent = into ?? after?.$.parent ?? null;
    if (parent && pathOf(parent).includes('/')) return setNote('Внутрь экземпляра компонента вставлять нельзя');
    const index =
      after && after.$.parent === parent ? (parent ? parent.children!.indexOf(after) : doc!.children.indexOf(after)) + 1 : undefined;
    const shift = (n: RawNode) => (after && isFree(after) ? { ...n, x: Number(n.x ?? 0) + 20, y: Number(n.y ?? 0) + 20 } : n);
    void commit([
      ...before,
      ...nodes.map((node, i): DesignOp => ({
        op: 'insert',
        parent: parent?.id ?? null,
        index: index === undefined ? undefined : index + i,
        node: shift(node),
      })),
    ]);
  };
  /** Блоки из Pen или Figma: на верхний уровень — в середину видимой части холста, во фрейм — от его угла. */
  const pasteForeign = (r: { source: 'pen' | 'figma'; nodes: RawNode[]; variables?: Record<string, unknown>; skipped: string[] }) => {
    const into = selected?.type === 'frame' && !isFree(selected) ? selected : null;
    const parent = into ?? selected?.$.parent ?? null;
    const nodes = r.nodes.map((n) => stripIds(structuredClone(n)));
    const num = (v: unknown) => (typeof v === 'number' ? v : 0);
    const x0 = Math.min(...nodes.map((n) => num(n.x)));
    const y0 = Math.min(...nodes.map((n) => num(n.y)));
    const x1 = Math.max(...nodes.map((n) => num(n.x) + num(n.width)));
    const y1 = Math.max(...nodes.map((n) => num(n.y) + num(n.height)));
    const c = parent ? null : canvasApi.current?.center();
    const at = c ? { x: c.x - (x1 - x0) / 2, y: c.y - (y1 - y0) / 2 } : { x: 0, y: 0 };
    for (const n of nodes) {
      n.x = Math.round(num(n.x) - x0 + at.x);
      n.y = Math.round(num(n.y) - y0 + at.y);
    }
    // Переменные Pen, которых в макете нет, — вместе с узлами, одной правкой.
    const vars = Object.entries(r.variables ?? {})
      .filter(([name]) => !(name in (doc?.vars ?? {})))
      .map(([name, value]): DesignOp => ({ op: 'var', name, value }));
    paste(nodes, into, selected, vars);
    const from = r.source === 'figma' ? 'Figma' : 'Pen';
    setNote(r.skipped.length ? `Вставлено из ${from}. Не перенеслось: ${r.skipped.join(', ')}` : `Вставлено из ${from}`);
  };
  // Клавиши редактора — когда фокус не в поле ввода (чат, инспектор).
  useEffect(() => {
    if (!file || !chat) return;
    const onKey = async (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) await redoLast();
        else await undoLast();
        return;
      }
      if (mod && key === 'y') {
        e.preventDefault();
        await redoLast();
        return;
      }
      if (e.key === 'Escape') return setSelected(null);
      if (mod && key === 'v') {
        e.preventDefault();
        const text = await navigator.clipboard.readText().catch(() => '');
        const nodes = parseClip(text);
        if (nodes) return paste(nodes, selected?.type === 'frame' && !isFree(selected) ? selected : null, selected);
        // Не наше — может, блоки из Pen или Figma (разбирает main).
        const r = await bridge.design.clipboard().catch(() => null);
        if (!r) return;
        if ('error' in r) return setNote(`Не удалось разобрать буфер: ${r.error}`);
        pasteForeign(r);
        return;
      }
      if (!selected) return;
      const sel = selected;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        if (pathOf(sel).includes('/')) return setNote('Узел внутри экземпляра не удаляется — скройте его в инспекторе');
        setSelected(null);
        await commit([{ op: 'remove', path: pathOf(sel) }]);
      } else if (mod && key === 'd') {
        e.preventDefault();
        const copy = rawCopy(sel);
        if (copy) paste([copy], null, sel);
      } else if (mod && key === 'c') {
        // В буфер — копия блока (вставить на холст) и указатель на него (вставить в чат чипом).
        const copy = rawCopy(sel);
        e.preventDefault();
        await navigator.clipboard.writeText(
          JSON.stringify({ ...(copy ? { purpleflowPen: [copy] } : {}), purpleflowRef: blockRef(sel, file) }),
        );
        setNote('Скопировано — ⌘V на холсте вставит копию, в чате — ссылку на блок');
      } else if (e.key.startsWith('Arrow') && isFree(sel)) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        await commit([{ op: 'set', path: pathOf(sel), props: { x: Math.round(sel.$.x + dx), y: Math.round(sel.$.y + dy) } }]);
      }
    };
    const h = (e: KeyboardEvent) => void onKey(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  const undoTurn = async (turn: string) => {
    if (!file || !chat) return;
    const force = undoNote?.turn === turn && undoNote.force;
    const r = await bridge.design.undo(file, { session: chat.id, turn, force });
    if (r.ok) setUndoNote(null);
    else if (r.conflicts.length)
      setUndoNote({
        turn,
        force: true,
        text: `Эти узлы с тех пор меняли: ${r.conflicts.join(', ')}. Нажмите ещё раз, чтобы отменить всё равно.`,
      });
    else setUndoNote({ turn, text: 'Нечего отменять' });
  };

  const doc = loaded && 'doc' in loaded ? loaded.doc : null;
  // Дизайн-система: токены и стили текста для свойств; пересчёт — с каждой правкой (loaded меняется).
  // Общая система макета (если подключена): её токены — «ds:имя», новые токены из значений — туда.
  const lib = libState.libs.find((l) => l.alias === LIB_ALIAS) ?? libState.libs[0] ?? null;
  // Признак правки макета или системы и библиотеки по псевдониму — одни и те же объекты, пока ничего не менялось.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- новый объект — ровно когда сменился макет или система
  const sysVersion = useMemo(() => ({}), [loaded, libState]);
  const libImports = useMemo(() => importsOf(libState.libs), [libState]);
  const tokens = useMemo(
    () => [...(lib ? tokensOf(lib.raw, lib.alias) : []), ...tokensOf(raw.current)],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loaded, libState],
  );
  const styles = useMemo(() => textStyles(tokens), [tokens]);
  const bindApi: BindApi | undefined = selected
    ? {
        tokens,
        // Отвязать — оставить нынешнее значение числом или цветом.
        bind: (prop, token) =>
          void commit([{ op: 'set', path: pathOf(selected), props: { [prop]: token ? `$${token}` : (selected[prop] ?? null) } }]),
        create: (prop, name) => {
          const n = freeName(lib ? lib.raw : raw.current, name);
          const v: DesignOp = { op: 'var', name: n, value: { type: typeForProp(prop), value: selected[prop] } };
          const set: DesignOp = { op: 'set', path: pathOf(selected), props: { [prop]: `$${lib ? `${lib.alias}:` : ''}${n}` } };
          if (lib) void commitTo(lib.file, [v]).then(() => commit([set]));
          else void commit([v, set]);
        },
      }
    : undefined;
  // ——— Общая система: создать из токенов макета, подключить готовую, перенести токены макета в неё ———
  const sepOf = (p: string) => (p.includes('\\') && !p.includes('/') ? '\\' : '/');
  const connectLibrary = async (libFile: string) => {
    if (!file || !raw.current) return;
    const imports = (raw.current.imports ?? {}) as Record<string, string>;
    let alias = LIB_ALIAS;
    for (let i = 2; alias in imports; i++) alias = `${LIB_ALIAS}${i}`;
    await commit([{ op: 'imports', value: { ...imports, [alias]: relImport(file, libFile) } }]);
    setNote(`Подключена общая система ${libFile.split(/[\\/]/).pop()}`);
  };
  const createLibrary = async () => {
    if (!file || !raw.current) return;
    const target = `${dirName(file)}${sepOf(file)}${LIB_FILE}`;
    const r = extractToLibrary(raw.current, null, LIB_ALIAS);
    const libRaw: RawPen = { version: '2.25', children: [] };
    applyOps(libRaw, r.libOps);
    try {
      await bridge.design.createLibrary(target, libRaw as unknown as DesignRaw);
    } catch (e) {
      return setNote(cleanErr(e));
    }
    const imports = (raw.current.imports ?? {}) as Record<string, string>;
    await commit([{ op: 'imports', value: { ...imports, [LIB_ALIAS]: relImport(file, target) } }, ...r.mockOps]);
    setNote(`Общая система — ${LIB_FILE} рядом с макетом`);
  };
  const extractLocal = async () => {
    if (!raw.current || !lib) return;
    const r = extractToLibrary(raw.current, lib.raw, lib.alias);
    if (r.libOps.length) await commitTo(lib.file, r.libOps);
    if (r.mockOps.length) await commit(r.mockOps);
    setNote(
      r.kept.length ? `Остались в макете — в системе у них другое значение: ${r.kept.join(', ')}` : 'Токены перенесены в общую систему',
    );
  };
  // Агент на холсте: узлы, за которые он взялся в этом ходе, — светятся переливом прямо в рисунке холста.
  const agentMark = useMemo<AgentMark | null>(
    () =>
      doc && agentAt
        ? {
            nodes: agentAt.paths.map((p) => nodeAt(doc, p)).filter((n): n is PenNode => Boolean(n)),
            paths: agentAt.paths,
            edit: agentAt.edit,
            leaving: !working,
            name: agentName(chat?.agent),
          }
        : null,
    [doc, agentAt, working, chat?.agent],
  );
  const root = rootOf(selected);
  const frames = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (doc?.children ?? []).filter((n) => !q || (n.name ?? n.id ?? '').toLowerCase().includes(q));
  }, [doc, filter]);

  const remove = async () => {
    if (!confirmDelete) return setConfirmDelete(true);
    await bridge.core.deleteChat(chatId).catch(() => {});
    go({ name: 'design' });
  };
  const exportSelected = async (format: 'png' | 'svg', scale = 2) => {
    const target = selected ?? root ?? doc?.children[0];
    if (!doc || !target || !resources) return;
    setExporting(true);
    try {
      await resources.preload(target);
      const name = (target.name ?? 'макет').replace(/[\\/:*?"<>|]+/g, '-');
      const data =
        format === 'svg' ? new TextEncoder().encode(exportSvg(doc, target, resources)) : await exportPng(doc, target, resources, scale);
      const saved = await bridge.mediaSave(data, format === 'svg' ? `${name}.svg` : `${name}${scale > 1 ? `@${scale}x` : ''}.png`);
      if (saved) setNote(`Сохранено: ${shortPath(saved)}`);
    } catch (e) {
      setNote(cleanErr(e));
    } finally {
      setExporting(false);
    }
  };

  if (!chat) return <div className="screen design-editor" aria-busy="true" />;
  return (
    <div className="screen design-editor">
      <div
        className={`design-body ${propsHidden ? 'is-props-hidden' : ''} ${side ? '' : 'is-layers-hidden'}`}
        style={{
          ['--design-layers-w' as string]: `${layers.width}px`,
          ['--design-props-w' as string]: `${props.width}px`,
          ['--inset-left' as string]: `${insets.left}px`,
          // Верхняя таблетка не должна наезжать на вкладки, даже когда панель закрыта.
          ['--dock-left' as string]: `${Math.max(insets.left, GAP + TABS_CLOSED_W + GAP)}px`,
          ['--inset-right' as string]: `${insets.right}px`,
        }}
      >
        <SideTabs
          active={side}
          count={doc?.children.length}
          working={working}
          onOpen={(v) => setSide(side === v ? null : v)}
          onClose={() => setSide(null)}
        />
        <div className="design-layers-wrap" aria-hidden={!side || undefined}>
          <aside
            className="design-layers run-main"
            aria-label={side === 'chat' ? 'Чат' : side === 'system' ? 'Система' : 'Слои'}
            ref={layersRef}
          >
            <div className="design-side-pane" hidden={side !== 'layers'}>
              <label className="design-pick-search">
                <Search size={13} />
                <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Найти фрейм" aria-label="Найти фрейм" />
              </label>
              {/* Одно дерево: фреймы верхнего уровня раскрываются стрелкой до любой глубины; ветка выделенного — сама. */}
              <ul className="design-frames design-tree" aria-label="Слои">
                {frames.map((n, i) => (
                  <LayerTree
                    key={n.id ?? i}
                    node={n}
                    depth={0}
                    selected={selected}
                    toggled={toggled}
                    onToggle={(key, open) => setToggled((m) => new Map(m).set(key, open))}
                    onSelect={(x) => {
                      setSelected(x);
                      if (!x.$.parent) canvasApi.current?.fitNode(x);
                    }}
                  />
                ))}
              </ul>
            </div>
            <div className="design-side-pane design-side-chat" hidden={side !== 'chat'}>
              <ChatScreen
                chatId={chatId}
                embedded
                layout="feed"
                onMessages={setMessages}
                messageExtra={(m) =>
                  file && turns.includes(m.id) && !m.pending ? (
                    <div className="design-turn">
                      <Button tone="quiet" icon={<Undo2 size={14} />} onClick={() => void undoTurn(m.id)}>
                        Отменить правки макета
                      </Button>
                      {undoNote?.turn === m.id && <span className="design-note">{undoNote.text}</span>}
                    </div>
                  ) : null
                }
              />
            </div>
            <div className="design-side-pane design-side-system" hidden={side !== 'system'}>
              <DesignSystem
                mock={raw.current}
                version={sysVersion}
                selected={selected}
                commit={(ops) => void commit(ops)}
                library={lib ? { ...lib, commit: (ops) => void commitTo(lib.file, ops) } : null}
                missing={libState.missing}
                candidates={libState.candidates}
                onCreate={() => void createLibrary()}
                onConnect={(f) => void connectLibrary(f)}
                onExtract={() => void extractLocal()}
                imports={libImports}
                onExportTokens={(f) =>
                  file &&
                  void bridge.design
                    .exportTokens(file, f, chat.projectPath)
                    .then((p) => p && setNote(`Токены сохранены: ${shortPath(p)}`))
                    .catch((e) => setNote(cleanErr(e)))
                }
                frame={root}
                onSelect={(p) => {
                  const n = doc ? nodeAt(doc, p) : null;
                  if (n) setSelected(n);
                }}
              />
            </div>
            <PaneHandle side="right" label="Ширина дерева" handle={layers.handle} />
          </aside>
        </div>

        <div className="design-center">
          {loaded && 'error' in loaded ? (
            <div className="design-missing">
              <TriangleAlert size={20} />
              <strong>{loaded.missing ? 'Файл макета не найден' : 'Не удалось открыть макет'}</strong>
              <p className="muted">{loaded.missing ? file : loaded.error}</p>
              {loaded.missing && (
                <Button
                  icon={<FolderSearch size={15} />}
                  onClick={async () => {
                    const f = await bridge.pickDesign(file ? dirName(file) : undefined);
                    if (!f) return;
                    const fresh = await bridge.core.createChat({ designFile: f, projectPath: chat.projectPath, agent: chat.agent });
                    await bridge.core.deleteChat(chatId).catch(() => {});
                    go({ name: 'design', chatId: fresh.id });
                  }}
                >
                  Указать файл…
                </Button>
              )}
            </div>
          ) : (
            <DesignCanvas
              ref={canvasApi}
              doc={doc}
              resources={resources!}
              selected={selected}
              onSelect={setSelected}
              onZoom={setZoom}
              tick={tick}
              insets={insets}
              flash={doc ? flash.map((id) => nodeAt(doc, id)).filter((n): n is PenNode => Boolean(n)) : []}
              agent={agentMark}
              edit={{ commit: (ops) => void commit(ops), editText: startTextEdit, dropFiles: (f, at, hit) => void dropImages(f, at, hit) }}
            />
          )}
          {textEdit && (
            <textarea
              className="design-text-edit"
              aria-label="Текст блока"
              autoFocus
              style={{
                left: textEdit.rect.x,
                top: textEdit.rect.y,
                width: Math.max(80, textEdit.rect.w + 8),
                minHeight: textEdit.rect.h + 4,
                fontSize: textEdit.fontSize,
              }}
              defaultValue={textEdit.value}
              onBlur={(e) => finishTextEdit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setTextEdit(null);
                else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) (e.target as HTMLTextAreaElement).blur();
              }}
            />
          )}
          {/* Верхняя панель — небольшой таблеткой по центру над холстом: название (правится на месте), файл, масштаб,
              остальное — в меню «…». */}
          <div className="design-dock drag-none" role="toolbar" aria-label="Вид">
            <input
              className="design-title"
              aria-label="Название сессии"
              value={titleDraft ?? chat.title}
              onFocus={() => setTitleDraft(chat.title)}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={(e) => {
                const title = e.target.value.trim() || chat.title;
                setTitleDraft(null);
                if (title === chat.title) return;
                setChat({ ...chat, title });
                bridge.core.updateChat(chat.id, { title }).catch((err) => setNote(cleanErr(err)));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                else if (e.key === 'Escape') {
                  setTitleDraft(chat.title);
                  requestAnimationFrame(() => (e.target as HTMLInputElement).blur());
                }
              }}
              style={{ width: `calc(${Math.min(40, Math.max(4, (titleDraft ?? chat.title).length + 1))}ch + 22px)` }}
            />
            {file && (
              <button
                type="button"
                className="design-file-chip"
                title={`${file}\nПоказать в папке`}
                onClick={() => void bridge.openPath(dirName(file))}
              >
                <PenTool size={12} /> <span>{baseName(file)}</span>
              </button>
            )}
            <span className="design-dock-sep" aria-hidden />
            <button type="button" aria-label="Уменьшить" title="Уменьшить" onClick={() => canvasApi.current?.zoomBy(0.8)}>
              <Minus size={14} />
            </button>
            <span className="design-zoom">{zoom < 0.1 ? (zoom * 100).toFixed(1) : Math.round(zoom * 100)}%</span>
            <button type="button" aria-label="Увеличить" title="Увеличить" onClick={() => canvasApi.current?.zoomBy(1.25)}>
              <Plus size={14} />
            </button>
            <span className="design-dock-sep" aria-hidden />
            <button type="button" aria-label="Показать всё" title="Показать всё" onClick={() => canvasApi.current?.fitAll()}>
              <Maximize size={14} />
            </button>
            <button type="button" aria-label="Перечитать файл" title="Перечитать файл" onClick={() => void load(true)}>
              <RefreshCw size={14} />
            </button>
            <span className="design-dock-sep" aria-hidden />
            <div className="design-more" ref={moreRef}>
              <button
                type="button"
                className="insp-icon-btn"
                aria-label="Ещё"
                title="Файл, проект, удаление"
                aria-expanded={more}
                onClick={() => {
                  setMore(!more);
                  setConfirmDelete(false);
                }}
              >
                <Ellipsis size={16} />
              </button>
              {more && (
                <div className="design-menu" role="menu" aria-label="Сессия">
                  {file && (
                    <button
                      type="button"
                      role="menuitem"
                      title={file}
                      onClick={() => {
                        setMore(false);
                        void bridge.openPath(dirName(file));
                      }}
                    >
                      <PenTool size={14} />
                      <span>
                        Показать файл в папке
                        <small>{shortPath(file)}</small>
                      </span>
                    </button>
                  )}
                  <div className="design-menu-info" title={chat.projectPath ?? 'Макет вне подключённых проектов'}>
                    <FolderOpen size={14} />
                    <span>
                      {chat.projectPath ? baseName(chat.projectPath) : 'Без проекта'}
                      <small>{chat.projectPath ? shortPath(chat.projectPath) : 'Макет вне подключённых проектов'}</small>
                    </span>
                  </div>
                  <span className="design-menu-sep" />
                  <button type="button" role="menuitem" className={confirmDelete ? 'is-danger' : ''} onClick={() => void remove()}>
                    <Trash2 size={14} />
                    <span>
                      {confirmDelete ? 'Точно удалить сессию?' : 'Удалить сессию'}
                      <small>Файл макета останется</small>
                    </span>
                  </button>
                </div>
              )}
            </div>
          </div>
          {propsHidden && (
            <button
              type="button"
              className="design-props-open"
              aria-label="Показать панель свойств"
              title="Показать панель свойств"
              onClick={() => toggleProps(false)}
            >
              <PanelRightOpen size={15} />
            </button>
          )}
          {note && (
            <span key={note} className="design-toast" role="status">
              {note}
            </span>
          )}

          {/* Поле ввода — одной строкой внизу холста; лента — в панели «Чат» слева. */}
          <div className={`design-compose ${working ? 'is-working' : ''}`}>
            <ChatScreen chatId={chatId} embedded layout="pill" />
          </div>
          {/* Чат не на виду — ответ агента всплывает над полем и сам прячется. */}
          {bubble && (
            <div className="design-chat-bar">
              <div
                key={bubble.id}
                className={`design-bubble ${bubble.error ? 'is-error' : ''}`}
                role="status"
                aria-label="Ответ агента"
                onMouseEnter={() => setHover(true)}
                onMouseLeave={() => setHover(false)}
              >
                <div className="design-bubble-text">
                  <span>{bubbleText(bubble)}</span>
                </div>
                <div className="design-bubble-actions">
                  {turns.includes(bubble.id) && (
                    <button type="button" onClick={() => void undoTurn(bubble.id)}>
                      <Undo2 size={13} /> Отменить правки
                    </button>
                  )}
                  <button type="button" onClick={openChat}>
                    Открыть чат
                  </button>
                  <button type="button" className="design-bubble-close" aria-label="Скрыть ответ" onClick={() => setHiddenFor(bubble.id)}>
                    <X size={13} />
                  </button>
                </div>
                {undoNote?.turn === bubble.id && <p className="design-note">{undoNote.text}</p>}
              </div>
            </div>
          )}
        </div>

        {/* Свойства выбранного — колонкой справа: тянется за левый край, сворачивается. */}
        <div className="design-props" aria-hidden={propsHidden || undefined}>
          <PaneHandle side="left" label="Ширина панели свойств" handle={props.handle} />
          <Inspector
            node={selected}
            onSet={selected ? (p) => void commit([{ op: 'set', path: pathOf(selected), props: p }]) : undefined}
            onPickImage={selected ? () => void pickImageFor(selected) : undefined}
            onExport={(f, sc) => void exportSelected(f, sc)}
            exporting={exporting}
            onCollapse={() => toggleProps(true)}
            bindApi={bindApi}
            themes={doc?.themes && Object.keys(doc.themes).length ? doc.themes : undefined}
            styles={styles}
          />
        </div>
      </div>
    </div>
  );
}

type SidePanel = 'layers' | 'chat' | 'system';

const AGENT_NAMES: Partial<Record<AgentKind, string>> = { claude: 'Claude', codex: 'Codex', agy: 'Gemini', opencode: 'OpenCode' };
/** Имя на курсоре агента. */
const agentName = (a: AgentKind | undefined) => (a && AGENT_NAMES[a]) ?? 'Агент';
/** Зазор между карточками экрана — как у панелей чата. */
const GAP = 12;
/** Ширина вкладок, пока панель закрыта. */
const TABS_CLOSED_W = 276;

/** Вкладки над левой панелью: подложка выбранной переезжает, повторное нажатие закрывает панель. */
function SideTabs({
  active,
  count,
  working,
  onOpen,
  onClose,
}: {
  active: SidePanel | null;
  count?: number;
  working: boolean;
  onOpen: (p: SidePanel) => void;
  onClose: () => void;
}) {
  const items: { id: SidePanel; label: string; icon: ReactNode; extra?: ReactNode }[] = [
    {
      id: 'layers',
      label: 'Слои',
      icon: <Layers size={14} />,
      extra: active && count ? <span className="design-tab-count">{count}</span> : null,
    },
    {
      id: 'chat',
      label: 'Чат',
      icon: <MessagesSquare size={14} />,
      extra: working ? <span className="tab-live" aria-label="Агент работает" /> : null,
    },
    { id: 'system', label: 'Система', icon: <Palette size={14} /> },
  ];
  const at = items.findIndex((it) => it.id === active);
  return (
    <div className="design-tabs">
      <div className="design-tabs-seg" role="tablist" aria-label="Панели макета">
        <span className="design-tabs-thumb" style={{ ['--i' as string]: Math.max(0, at) }} data-off={at < 0 || undefined} />
        {items.map((it) => (
          <button
            key={it.id}
            type="button"
            role="tab"
            aria-selected={active === it.id}
            aria-label={it.label}
            className={active === it.id ? 'is-on' : ''}
            onClick={() => onOpen(it.id)}
          >
            {it.icon}
            <span>{it.label}</span>
            {it.extra}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="design-tabs-close"
        aria-label="Закрыть панель"
        title="Закрыть панель"
        tabIndex={active ? 0 : -1}
        onClick={onClose}
      >
        <PanelLeftClose size={15} />
      </button>
    </div>
  );
}

/** Свёрнута ли панель — с памятью между запусками. */
function useHidden(key: string): [boolean, (hidden: boolean) => void] {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(key) === '1';
    } catch {
      return false;
    }
  });
  const toggle = (h: boolean) => {
    setHidden(h);
    try {
      localStorage.setItem(key, h ? '1' : '');
    } catch {
      /* без запоминания */
    }
  };
  return [hidden, toggle];
}

/** Ручка ширины панели: капсула на краю, как у панели навигации; двойной щелчок — ширина по умолчанию. */
function PaneHandle({ side, label, handle }: { side: 'left' | 'right'; label: string; handle: ReturnType<typeof usePaneWidth>['handle'] }) {
  return (
    <div
      className={`pane-resize is-${side}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title="Потяните, чтобы изменить ширину. Двойной щелчок — как было"
      {...handle}
    />
  );
}

/** Текст всплывашки: ошибка, последние строки ответа или «работаю». */
function bubbleText(m: ChatMessage): string {
  if (m.error) return m.error;
  // Без разметки: таблицы, заголовки, выделение и код — простым текстом.
  const t = m.text
    .split('\n')
    .filter((l) => !/^\s*\|?\s*:?-{3,}/.test(l))
    .map((l) =>
      l
        .replace(/^\s*#{1,6}\s+/, '')
        .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
        .replace(/\s*\|\s*/g, ' · '),
    )
    .join('\n')
    .replace(/\*\*|__|`{1,3}/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (t) return t.length > 280 ? `…${t.slice(-280)}` : t;
  if (m.stopped) return 'Остановлено';
  return 'Готово';
}

/** Дерево слоёв выбранного фрейма: раскрыты предки выделенного. */
function LayerTree({
  node,
  depth,
  selected,
  toggled,
  onToggle,
  onSelect,
}: {
  node: PenNode;
  depth: number;
  selected: PenNode | null;
  toggled: Map<string, boolean>;
  onToggle: (key: string, open: boolean) => void;
  onSelect: (n: PenNode) => void;
}) {
  const key = pathOf(node) || String(depth);
  const kids = node.children ?? [];
  // Само раскрыто: предок выделенного или выделенный фрейм верхнего уровня. Стрелкой — как решил человек.
  const auto = selected !== null && isAncestor(node, selected) && (node !== selected || depth === 0);
  const open = kids.length > 0 && (toggled.get(key) ?? auto);
  const name = node.name ?? (node.type === 'text' ? String(node.content ?? '') : node.id);
  return (
    <li>
      <div className={`design-layer-row ${node === selected ? 'is-on' : ''}`} style={{ paddingLeft: 4 + depth * 14 }} data-path={key}>
        {kids.length ? (
          <button
            type="button"
            className={`design-layer-chev ${open ? 'is-open' : ''}`}
            aria-label={open ? 'Свернуть' : 'Раскрыть'}
            aria-expanded={open}
            onClick={() => onToggle(key, !open)}
          >
            <ChevronRight size={13} />
          </button>
        ) : (
          <span className="design-layer-chev" aria-hidden />
        )}
        <button type="button" className="design-layer" onClick={() => onSelect(node)} title={node.name ?? node.id}>
          <LayerIcon node={node} />
          <span className="design-layer-name">{name || 'без имени'}</span>
          {depth === 0 && (
            <span className="design-frame-size">
              {Math.round(node.$.w)}×{Math.round(node.$.h)}
            </span>
          )}
        </button>
      </div>
      {open ? (
        <ul>
          {kids.slice(0, 500).map((c, i) => (
            <LayerTree
              key={c.id ?? i}
              node={c}
              depth={depth + 1}
              selected={selected}
              toggled={toggled}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function isAncestor(a: PenNode, n: PenNode | null): boolean {
  for (let p = n?.$.parent; p; p = p.$.parent) if (p === a) return true;
  return a === n;
}

function findRaw(list: RawNode[], id: string): RawNode | undefined {
  for (const n of list) {
    if (n.id === id) return n;
    const inner = n.children && findRaw(n.children, id);
    if (inner) return inner;
  }
  return undefined;
}

function stripIds(n: RawNode): RawNode {
  delete n.id;
  n.children?.forEach(stripIds);
  return n;
}

/** Узлы из буфера: свои (скопированные в PurpleFlow) или просто JSON узла .pen. */
function parseClip(text: string): RawNode[] | null {
  try {
    const v = JSON.parse(text) as { purpleflowPen?: RawNode[]; type?: string };
    if (Array.isArray(v.purpleflowPen)) return v.purpleflowPen.map((n) => stripIds(n));
    if (v && typeof v.type === 'string') return [stripIds(v as RawNode)];
  } catch {
    /* не JSON — не наше */
  }
  return null;
}
