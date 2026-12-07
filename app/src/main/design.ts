// Сессии дизайна в main-процессе: живой документ .pen на файл (DesignHost) и MCP-сервер для агента.
//
// Документ один на файл, сколько бы сессий его ни открыли: правки человека (окно) и агента (MCP) — операциями
// над исходным JSON, по одной пачке, в порядке прихода. Окна получают применённые операции и держат свою копию.
// Файл сохраняет только хозяин (атомарно, в формате исходного), правки снаружи (git pull, редактор) подхватываются.
//
// MCP: http://127.0.0.1:<порт>/mcp/<чат>/<ход>/<файл>/<подпись> — путь подписан ключом запуска, ядро строит его
// само (core/src/designbridge.ts); «ход» — id ответа агента: по нему отменяются все правки этого хода.
import crypto from 'node:crypto';
import { handleJobAgentMcp, type JobAgentMcpPort } from './job-agent-mcp';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BrowserWindow, app, clipboard, dialog, ipcMain, type WebContents } from 'electron';
import { nodesFromClipboard } from '../../../design/src/clipboard';
import { fixOps, lintDesign, rawValues, tokensForLint } from '../../../design/src/lint';
import { tokenSet, tokensCss, tokensJson, tokensTailwind } from '../../../design/src/codegen';
import type { PenFile } from '../../../design/src/types';
import { applyOps, OpError, penFormat, stringifyPen, touched, type DesignOp, type RawNode, type RawPen } from '../../../design/src/ops';

export interface Batch {
  id: string;
  session: string;
  by: 'human' | 'agent';
  /** Ход агента (id ответа в чате) — для «Отменить ход». */
  turn?: string;
  applied: DesignOp[];
  inverse: DesignOp[];
  version: number;
  touched: string[];
  undone?: boolean;
}

interface Live {
  file: string;
  raw: RawPen;
  format: { indent: number | string; newline: boolean };
  version: number;
  /** Версия, на которой узел (корневой id) менялся в последний раз — конфликт при отмене. */
  nodeVersion: Map<string, number>;
  history: Batch[];
  /** Отменённые правки человека по сессиям — для повтора (⇧⌘Z); новая правка сессии его очищает. */
  redo: Map<string, Batch[]>;
  saveTimer: NodeJS.Timeout | null;
  /** Текст, который записали мы сами: событие fs.watch от своей записи не считается правкой снаружи. */
  lastText: string;
  watcher: fs.FSWatcher | null;
  refs: number;
}

export type DesignEvent =
  | { type: 'ops'; file: string; version: number; batch: Omit<Batch, 'inverse'> }
  | { type: 'reset'; file: string; version: number; raw: RawPen; reason: 'external' | 'undo' }
  /** Агент взялся за узлы (смотрит или правит) — окно показывает его курсор и подсветку. */
  | { type: 'focus'; file: string; session: string; paths: string[]; edit: boolean };

const docs = new Map<string, Live>();
let getWin: () => WebContents | null = () => null;
const emit = (e: DesignEvent) => getWin()?.send('design:event', e);

const historyFile = (file: string) =>
  path.join(app.getPath('userData'), 'data', 'designs', `${crypto.createHash('sha1').update(file).digest('hex').slice(0, 16)}.jsonl`);

function load(file: string): Live {
  const cur = docs.get(file);
  if (cur) return cur;
  if (!file.toLowerCase().endsWith('.pen')) throw new Error('Макет — файл .pen');
  const text = fs.readFileSync(file, 'utf8');
  const raw = JSON.parse(text) as RawPen;
  if (!Array.isArray(raw.children)) throw new Error('Это не макет .pen: нет children');
  const live: Live = {
    file,
    raw,
    format: penFormat(text),
    version: 0,
    nodeVersion: new Map(),
    history: readHistory(file),
    redo: new Map(),
    saveTimer: null,
    lastText: text,
    watcher: null,
    refs: 0,
  };
  watch(live);
  docs.set(file, live);
  return live;
}

/** Журнал пачек (ходы агента переживают перезапуск: «Отменить ход» работает и потом). */
function readHistory(file: string): Batch[] {
  try {
    return fs
      .readFileSync(historyFile(file), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Batch)
      .slice(-500)
      .map((b) => ({ ...b, version: -1 })); // версии прошлого запуска не сравнимы с нынешними
  } catch {
    return [];
  }
}
function appendHistory(file: string, b: Batch) {
  try {
    fs.mkdirSync(path.dirname(historyFile(file)), { recursive: true });
    fs.appendFileSync(historyFile(file), `${JSON.stringify(b)}\n`);
  } catch {
    /* журнал — удобство, не обязанность */
  }
}

function scheduleSave(live: Live) {
  if (live.saveTimer) clearTimeout(live.saveTimer);
  live.saveTimer = setTimeout(() => save(live), 500);
}
function save(live: Live) {
  if (live.saveTimer) clearTimeout(live.saveTimer);
  live.saveTimer = null;
  const text = stringifyPen(live.raw, live.format);
  if (text === live.lastText) return;
  const tmp = `${live.file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, live.file);
  live.lastText = text;
}

function watch(live: Live) {
  let timer: NodeJS.Timeout | null = null;
  const check = () => {
    let text: string;
    try {
      text = fs.readFileSync(live.file, 'utf8');
    } catch {
      return; // удалили — окно узнает при перечитывании
    }
    if (text === live.lastText) return;
    try {
      const raw = JSON.parse(text) as RawPen;
      if (!Array.isArray(raw.children)) return;
      // Правка снаружи побеждает несохранённое: файл на диске — то, что человек видит в git.
      if (live.saveTimer) clearTimeout(live.saveTimer);
      live.saveTimer = null;
      live.raw = raw;
      live.format = penFormat(text);
      live.lastText = text;
      live.version++;
      for (const n of raw.children) if (n.id) live.nodeVersion.set(n.id, live.version);
      emit({ type: 'reset', file: live.file, version: live.version, raw, reason: 'external' });
    } catch {
      /* файл дописывается — дождёмся следующего события */
    }
  };
  try {
    // Следим за папкой, а не за файлом: атомарная запись (своя и редакторов, git) подменяет файл через rename,
    // и наблюдение за самим файлом после первой записи смотрело бы на удалённый.
    const name = path.basename(live.file);
    live.watcher = fs.watch(path.dirname(live.file), (_ev, f) => {
      if (f && f.toString() !== name) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, 250);
    });
  } catch {
    live.watcher = null;
  }
}

/** Пачка операций сессии; by — человек или агент. Ошибка — документ не меняется. */
export function applyBatch(file: string, o: { session: string; by: 'human' | 'agent'; turn?: string; ops: DesignOp[] }): Batch {
  const live = load(file);
  if (!o.ops.length) throw new OpError('Пустая пачка');
  const { applied, inverse } = applyOps(live.raw, o.ops);
  live.version++;
  const ids = [...new Set(applied.flatMap(touched))];
  for (const id of ids) live.nodeVersion.set(id, live.version);
  const batch: Batch = {
    id: crypto.randomUUID(),
    session: o.session,
    by: o.by,
    ...(o.turn ? { turn: o.turn } : {}),
    applied,
    inverse,
    version: live.version,
    touched: ids,
  };
  live.history.push(batch);
  if (o.by === 'human') live.redo.delete(o.session);
  appendHistory(file, batch);
  scheduleSave(live);
  const { inverse: _drop, ...pub } = batch;
  void _drop;
  emit({ type: 'ops', file, version: live.version, batch: pub });
  return batch;
}

/**
 * Отменить пачки сессии: ход агента (turn) или последнюю правку человека. Если те же узлы с тех пор менял кто-то ещё —
 * без force не отменяет, а возвращает их список.
 */
export function undo(
  file: string,
  o: { session: string; turn?: string; force?: boolean },
): { ok: true; version: number } | { ok: false; conflicts: string[]; nothing?: boolean } {
  const live = load(file);
  const mine = o.turn
    ? live.history.filter((b) => !b.undone && b.session === o.session && b.turn === o.turn)
    : (() => {
        const last = [...live.history].reverse().find((b) => !b.undone && b.session === o.session && b.by === 'human');
        return last ? [last] : [];
      })();
  if (!mine.length) return { ok: false, conflicts: [], nothing: true };
  const set = new Set(mine);
  const after = live.history.filter((b) => !b.undone && !set.has(b) && b.version > Math.min(...mine.map((m) => m.version)));
  const conflicts = [...new Set(mine.flatMap((b) => b.touched).filter((id) => after.some((a) => a.touched.includes(id))))];
  if (conflicts.length && !o.force) return { ok: false, conflicts };
  for (const b of [...mine].reverse()) {
    try {
      applyOps(live.raw, b.inverse);
    } catch {
      /* часть уже изменена другими — отменяем, что можно */
    }
    b.undone = true;
  }
  if (!o.turn) live.redo.set(o.session, [...(live.redo.get(o.session) ?? []), ...mine]);
  live.version++;
  scheduleSave(live);
  emit({ type: 'reset', file, version: live.version, raw: live.raw, reason: 'undo' });
  return { ok: true, version: live.version };
}

/** Повторить последнюю отменённую правку человека сессии — новой пачкой. */
export function redo(file: string, session: string): { ok: boolean; version: number } {
  const live = load(file);
  const stack = live.redo.get(session) ?? [];
  const b = stack.pop();
  if (!b) return { ok: false, version: live.version };
  const kept = [...stack];
  const next = applyBatch(file, { session, by: 'human', ops: b.applied });
  live.redo.set(session, kept); // applyBatch очистил повтор — возвращаем оставшееся
  return { ok: true, version: next.version };
}

/** Есть ли у хода агента правки (для кнопки «Отменить правки» под ответом). */
export const turnEdits = (file: string, session: string): string[] => {
  const live = docs.get(file) ?? (fs.existsSync(file) ? load(file) : null);
  return live ? [...new Set(live.history.filter((b) => !b.undone && b.session === session && b.turn).map((b) => b.turn!))] : [];
};

// ——— IPC окна ———

export function registerDesignIpc(win: () => WebContents | null) {
  getWin = win;
  ipcMain.handle('design:open', (_e, file: string) => {
    const live = load(file);
    live.refs++;
    return { raw: live.raw, version: live.version };
  });
  ipcMain.handle('design:close', (_e, file: string) => {
    const live = docs.get(file);
    if (!live) return;
    live.refs = Math.max(0, live.refs - 1);
    if (!live.refs) {
      save(live);
      live.watcher?.close();
      docs.delete(file);
    }
  });
  ipcMain.handle('design:apply', (_e, file: string, session: string, ops: DesignOp[]) => {
    const b = applyBatch(file, { session, by: 'human', ops });
    return { version: b.version, applied: b.applied };
  });
  ipcMain.handle('design:undo', (_e, file: string, o: { session: string; turn?: string; force?: boolean }) => undo(file, o));
  ipcMain.handle('design:thumb', (_e, file: string) => thumb(file));
  ipcMain.handle('design:add-image', (_e, file: string, image: string) => addImage(file, image));
  ipcMain.handle('design:pick-image', async (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    const opts = {
      title: 'Картинка',
      properties: ['openFile' as const],
      filters: [{ name: 'Картинки', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'avif'] }],
    };
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : r.filePaths[0];
  });
  // Вставка из Pen и Figma: их буфер — HTML с упакованными узлами; разбор здесь (схеме Figma нужен eval, в окне его нет).
  ipcMain.handle('design:clipboard', async () => {
    try {
      for (const item of await clipboard.read()) {
        if (!item.types.includes('text/html')) continue;
        const r = nodesFromClipboard(await (await item.getType('text/html')).text());
        if (r) return r;
      }
      return null;
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });
  // Общая дизайн-система — библиотека .lib.pen рядом с макетом (как у Pen): какие есть в папке и создать новую.
  // Токены для кода: CSS-переменные, тема Tailwind или JSON — в файл, который выберет человек (по умолчанию — проект).
  ipcMain.handle('design:export-tokens', async (e, file: string, format: string, dir?: string) => {
    const live = load(file);
    const imports: Record<string, PenFile> = {};
    for (const [alias, f] of libraries(file, live.raw))
      try {
        imports[alias] = load(f).raw as unknown as PenFile;
      } catch {
        /* системы нет — только свои токены */
      }
    const set = tokenSet(live.raw as unknown as PenFile, imports);
    if (!Object.keys(set.base).length) throw new Error('В макете нет токенов — заведите их во вкладке «Система»');
    const name = format === 'tailwind' ? 'tailwind.tokens.js' : format === 'json' ? 'tokens.json' : 'tokens.css';
    const w = BrowserWindow.fromWebContents(e.sender);
    const opts = { title: 'Токены для кода', defaultPath: path.join(dir || path.dirname(file), name) };
    const r = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, format === 'tailwind' ? tokensTailwind(set) : format === 'json' ? tokensJson(set) : tokensCss(set));
    return r.filePath;
  });
  ipcMain.handle('design:libraries', (_e, dir: string) => {
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith('.lib.pen'))
        .sort()
        .map((f) => path.join(dir, f));
    } catch {
      return [];
    }
  });
  ipcMain.handle('design:create-library', (_e, file: string, raw: RawPen) => {
    if (!file.toLowerCase().endsWith('.lib.pen')) throw new Error('Библиотека — файл .lib.pen');
    if (fs.existsSync(file)) throw new Error(`Файл уже есть: ${path.basename(file)}`);
    fs.writeFileSync(file, `${JSON.stringify({ version: '2.25', ...raw, children: raw.children ?? [] }, null, 2)}\n`, { flag: 'wx' });
    return file;
  });
  ipcMain.handle('design:redo', (_e, file: string, session: string) => redo(file, session));
  ipcMain.handle('design:turns', (_e, file: string, session: string) => turnEdits(file, session));
  ipcMain.handle('design:reply', (_e, id: string, result: unknown) => {
    pendingRender.get(id)?.(result as RenderResult);
    pendingRender.delete(id);
  });
}

/** Перед выходом — несохранённое на диск. */
export function flushDesigns() {
  for (const live of docs.values()) {
    try {
      save(live);
    } catch {
      /* файл недоступен — ничего не поделать */
    }
  }
}

// ——— Отрисовка через окно (скриншоты и экспорт для агента) ———

type RenderResult =
  { ok: true; data: Uint8Array; mime: string; width: number; height: number; info?: unknown } | { ok: false; error: string };
const pendingRender = new Map<string, (r: RenderResult) => void>();

function renderInWindow(req: {
  file: string;
  path?: string;
  scale: number;
  format: 'png' | 'svg';
  fit?: number;
  code?: string;
  compare?: Uint8Array;
}): Promise<RenderResult> {
  const wc = getWin();
  if (!wc) return Promise.resolve({ ok: false, error: 'Окно PurpleFlow закрыто — нечем отрисовать макет' });
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRender.delete(id);
      resolve({ ok: false, error: 'Окно не ответило за 30 секунд' });
    }, 30_000);
    pendingRender.set(id, (r) => {
      clearTimeout(timer);
      resolve(r);
    });
    wc.send('design:render', { id, ...req });
  });
}

// ——— Превью макетов в списках: первый фрейм, кэш на диске по пути и времени изменения ———

let thumbQueue: Promise<unknown> = Promise.resolve();
export function thumb(file: string): Promise<Uint8Array | null> {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return Promise.resolve(null);
  }
  const dir = path.join(app.getPath('userData'), 'data', 'designs', 'thumbs');
  const cached = path.join(dir, `${crypto.createHash('sha1').update(file).digest('hex').slice(0, 16)}-${Math.round(st.mtimeMs)}.png`);
  if (fs.existsSync(cached)) return Promise.resolve(new Uint8Array(fs.readFileSync(cached)));
  // По одному: каждый макет — свой разбор и раскладка в окне.
  const job = thumbQueue.then(async () => {
    const r = await renderInWindow({ file, scale: 1, format: 'png', fit: 480 });
    if (!r.ok) return null;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(cached, r.data);
    return r.data;
  });
  thumbQueue = job.catch(() => null);
  return job;
}

// ——— MCP-сервер для агента ———

let port = 0;
const key = crypto.randomBytes(32);
const sign = (s: string) => crypto.createHmac('sha256', key).update(s).digest('hex').slice(0, 32);

export const designBridge = (): { port: number; key: string } | null => (port ? { port, key: key.toString('hex') } : null);

interface Ctx {
  session: string;
  turn: string;
  file: string;
  /** Только чтение: макет не правится (верстальщику в чате и задаче); код, токены, ассеты и сверка — можно. */
  readonly?: boolean;
}

function ctxOf(url: string | undefined): Ctx | null {
  const m = /^\/mcp\/([\w-]+)\/([\w-]+)\/([\w-]+)(?:\/(ro))?\/([0-9a-f]{32})\/?$/.exec(url ?? '');
  if (!m) return null;
  const [, s, t, f, ro, sig] = m;
  const want = Buffer.from(sign(`${s}/${t}/${f}${ro ? '/ro' : ''}`));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  return {
    session: Buffer.from(s, 'base64url').toString(),
    turn: Buffer.from(t, 'base64url').toString(),
    file: Buffer.from(f, 'base64url').toString(),
    readonly: Boolean(ro),
  };
}

type Json = Record<string, unknown>;
const text = (t: string, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

const pathProp = { type: 'string', description: 'Адрес узла: id или «экземпляр/узел» для узла внутри экземпляра компонента' };
export const DESIGN_TOOLS: { name: string; description: string; inputSchema: Json; write?: boolean }[] = [
  {
    name: 'design_overview',
    description: 'Макет: фреймы верхнего уровня (id · тип «имя» · размер), компоненты (reusable), переменные. Начинай с него.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'design_tree',
    description:
      'Дерево узла отступами, узел — строкой: тип id «имя» размер, раскладка, @x,y, "текст", →компонент. depth — глубина (по умолчанию 2, до 8), глубже — «(+N внутри)»; не больше 300 строк.',
    inputSchema: { type: 'object', properties: { path: pathProp, depth: { type: 'number' } }, required: ['path'] },
  },
  {
    name: 'design_node',
    description: 'Все свойства узла как в файле (с $переменными), без детей; длинный контур вектора — сокращённо.',
    inputSchema: { type: 'object', properties: { path: pathProp }, required: ['path'] },
  },
  {
    name: 'design_find',
    description: 'Найти узлы по имени, тексту или типу (до 50): строкой на узел, «⊂ id» — родитель.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, type: { type: 'string' } } },
  },
  {
    name: 'design_screenshot',
    description:
      'PNG фрейма или узла — посмотреть результат глазами. Без scale — вписано в 1024 px по длинной стороне (хватает почти всегда); scale — точный масштаб, если нужны мелкие детали.',
    inputSchema: { type: 'object', properties: { path: pathProp, scale: { type: 'number' } }, required: ['path'] },
  },
  {
    name: 'design_set',
    write: true,
    description:
      'Изменить свойства узлов: [{ path, props }]. null — удалить свойство. id и children так не меняются (для них design_move/insert/remove). Одна пачка — одна правка для отмены.',
    inputSchema: {
      type: 'object',
      properties: { changes: { type: 'array', items: { type: 'object', properties: { path: pathProp, props: { type: 'object' } } } } },
      required: ['changes'],
    },
  },
  {
    name: 'design_insert',
    write: true,
    description:
      'Вставить узел или поддерево (JSON в формате .pen: type, свойства, children) в parent (null — фрейм верхнего уровня) на позицию index. id можно не задавать — выдадутся.',
    inputSchema: {
      type: 'object',
      properties: { parent: { type: ['string', 'null'] }, index: { type: 'number' }, node: { type: 'object' } },
      required: ['node'],
    },
  },
  {
    name: 'design_move',
    write: true,
    description: 'Переместить узел в parent (null — верхний уровень) на позицию index.',
    inputSchema: {
      type: 'object',
      properties: { path: pathProp, parent: { type: ['string', 'null'] }, index: { type: 'number' } },
      required: ['path'],
    },
  },
  {
    name: 'design_remove',
    write: true,
    description: 'Удалить узлы.',
    inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
  },
  {
    name: 'design_variable',
    write: true,
    description:
      'Создать или изменить переменную (токен): value — { type: "color" | "number" | "string", value }; значение по темам — value: [{ value, theme: { mode: "dark" } }, …]; null — удалить. Имя «ds:имя» — токен общей системы: правка уходит в её файл (оси тем в её значениях — без псевдонима).',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, value: {} }, required: ['name'] },
  },
  {
    name: 'design_themes',
    write: true,
    description:
      'Оси тем документа: { "mode": ["light", "dark"] } (первое значение — по умолчанию); null — убрать темы. library: "ds" — темы общей системы. Тему фрейма задаёт его свойство theme через design_set (при общей системе — ось с псевдонимом: { "ds:mode": "dark" }).',
    inputSchema: { type: 'object', properties: { value: {}, library: { type: 'string' } }, required: ['value'] },
  },
  {
    name: 'design_lint',
    write: true,
    description:
      'Проверка согласованности с дизайн-системой: где значения вписаны прямо, хотя есть токен (точно или почти), и частые значения без токена. path — один фрейм (по умолчанию весь макет). fix: true — привязать совпавшие и почти совпавшие к токенам одной правкой. Фреймы с metadata { lint: "free" } не проверяются.',
    inputSchema: { type: 'object', properties: { path: pathProp, fix: { type: 'boolean' } } },
  },
  {
    name: 'design_image',
    write: true,
    description:
      'Картинку из файла (путь от папки макета или абсолютный) или по ссылке http(s) (например, из generate_image) — в заливку узла: файл копируется (или скачивается) в <макет>.assets/ рядом с макетом. mode: fill | fit | stretch | tile.',
    inputSchema: {
      type: 'object',
      properties: { path: pathProp, image: { type: 'string' }, mode: { type: 'string' } },
      required: ['path', 'image'],
    },
  },
  {
    name: 'design_export',
    description: 'Экспорт фрейма или узла в PNG (scale 1–4) или SVG — файл в папку out (от папки макета, по умолчанию рядом с ним).',
    inputSchema: {
      type: 'object',
      properties: { path: pathProp, format: { type: 'string', enum: ['png', 'svg'] }, scale: { type: 'number' }, out: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'design_code',
    description:
      'Каркас кода фрейма или блока по макету: точная раскладка (flex, gap, padding, размеры, «растянуть»/«по содержимому»), цвета, скругления, тени, текст. Значения, привязанные к токенам, — CSS-переменными var(--имя) (их выгружает design_tokens). format: html (по умолчанию, стили в style), jsx (React), css (классы + отдельный CSS). Это заготовка: перенеси в стек проекта (его компоненты, классы, Tailwind), не вставляй вслепую.',
    inputSchema: {
      type: 'object',
      properties: { path: pathProp, format: { type: 'string', enum: ['html', 'jsx', 'css'] } },
      required: ['path'],
    },
  },
  {
    name: 'design_tokens',
    description:
      'Выгрузить токены дизайн-системы (свои и общей системы) в файл проекта: format css — CSS-переменные (:root и [data-mode="dark"] для тем), tailwind — theme.extend на этих переменных, json — Design Tokens. out — путь файла (абсолютный или от папки макета). Перезаписывает файл.',
    inputSchema: {
      type: 'object',
      properties: { format: { type: 'string', enum: ['css', 'tailwind', 'json'] }, out: { type: 'string' } },
      required: ['format', 'out'],
    },
  },
  {
    name: 'design_assets',
    description:
      'Выгрузить картинки и иконки макета в папку проекта: paths — узлы (иконки, иллюстрации, логотипы), format svg (по умолчанию для векторов) или png (scale 1–4), out — папка (абсолютная или от папки макета). Имя файла — по имени узла.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' } },
        format: { type: 'string', enum: ['png', 'svg'] },
        scale: { type: 'number' },
        out: { type: 'string' },
      },
      required: ['paths', 'out'],
    },
  },
  {
    name: 'design_compare',
    description:
      'Сверить свёрстанную страницу с макетом: image — PNG-скриншот страницы (путь), снятый в ширину фрейма (например, pw screenshot при окне шириной как у фрейма). Ответ — доля отличающихся пикселей, области с отличиями (в координатах макета) и картинка «макет | страница | отличия красным». Разница меньше ~2% — обычно сглаживание и шрифты.',
    inputSchema: { type: 'object', properties: { path: pathProp, image: { type: 'string' } }, required: ['path', 'image'] },
  },
];

function findRaw(raw: RawPen, id: string): RawNode | undefined {
  const walk = (list: RawNode[]): RawNode | undefined => {
    for (const n of list) {
      if (n.id === id) return n;
      const inner = n.children && walk(n.children);
      if (inner) return inner;
    }
    return undefined;
  };
  return walk(raw.children);
}

/** Узел по адресу; внутри экземпляра — узел компонента с переопределениями экземпляра поверх. */
function nodeAt(raw: RawPen, p: string): RawNode {
  const [head, ...sub] = p.split('/').filter(Boolean);
  let n = head ? findRaw(raw, head) : undefined;
  if (!n) throw new OpError(`Нет узла ${p}`);
  if (!sub.length) return n;
  const inst = n;
  for (const seg of sub) {
    const master: RawNode | undefined = n?.type === 'ref' ? findRaw(raw, String(n.ref)) : n;
    n = master?.children?.find((c) => c.id === seg);
    if (!n) throw new OpError(`Нет узла ${p}`);
  }
  const ov = (inst.descendants as Record<string, Json> | undefined)?.[sub.join('/')];
  return { ...n, ...(ov ?? {}) };
}

// ——— Ответы инструментов — компактно: на большом макете (десятки тысяч узлов) каждый символ — токены агента. ———

/** Короткое значение свойства: строки как есть, остальное — сжатым JSON; длинное — обрезано. */
function brief(v: unknown, max = 80): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
const sizeOf = (n: RawNode) =>
  n.width !== undefined || n.height !== undefined ? `${brief(n.width ?? '?', 30)}×${brief(n.height ?? '?', 30)}` : '';

/** Узел одной строкой: тип id «имя» размер, раскладка, @x,y, "текст", →компонент. */
function line(n: RawNode): string {
  const parts = [`${n.type ?? '?'} ${n.id ?? ''}`.trim()];
  if (n.name) parts.push(`«${brief(n.name, 60)}»`);
  const sz = sizeOf(n);
  if (sz) parts.push(sz);
  if (n.layout && n.layout !== 'none') parts.push(`${String(n.layout)}${n.gap ? ` gap ${brief(n.gap)}` : ''}`);
  if (n.x !== undefined || n.y !== undefined) parts.push(`@${brief(n.x ?? 0, 20)},${brief(n.y ?? 0, 20)}`);
  if (typeof n.content === 'string') parts.push(`"${brief(n.content.replace(/\s+/g, ' '), 80)}"`);
  if (n.ref) parts.push(`→${String(n.ref)}`);
  if (n.reusable) parts.push('компонент');
  if (n.enabled === false) parts.push('скрыт');
  return parts.join(' ');
}

/** Дерево отступами, не больше limit строк; глубже depth — только число вложенных. */
function outline(root: RawNode, depth: number, limit = 300): string {
  const out: string[] = [];
  let cut = 0;
  const walk = (n: RawNode, d: number) => {
    if (out.length >= limit) {
      cut++;
      return;
    }
    const kids = n.children?.length ?? 0;
    out.push(`${'  '.repeat(d)}${line(n)}${kids && d >= depth ? ` (+${kids} внутри)` : ''}`);
    if (d < depth) n.children?.forEach((c) => walk(c, d + 1));
  };
  walk(root, 0);
  if (cut) out.push(`…ещё ${cut} узлов — запроси design_tree нужной ветки`);
  return out.join('\n');
}

/** Свойства узла без детей; длинные строки (контур вектора, большой текст) — сокращённо. */
function nodeProps(n: RawNode): Json {
  const o: Json = {};
  for (const [k, v] of Object.entries(n)) {
    if (k === 'children') o.children = `${(v as unknown[]).length} узлов`;
    else if (k === 'geometry' && typeof v === 'string' && v.length > 200) o.geometry = `<контур, ${v.length} символов>`;
    else if (typeof v === 'string' && v.length > 2000) o[k] = `${v.slice(0, 2000)}… (${v.length} символов)`;
    else o[k] = v;
  }
  return o;
}

/** Библиотеки макета (общая дизайн-система): псевдоним → абсолютный путь (в imports — относительный, URI-кодированный). */
function libraries(file: string, raw: RawPen): Map<string, string> {
  const m = new Map<string, string>();
  for (const [alias, rel] of Object.entries((raw.imports ?? {}) as Record<string, string>)) {
    if (typeof rel !== 'string' || rel.startsWith('pencil:')) continue;
    const dec = rel
      .split('/')
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      })
      .join(path.sep);
    m.set(alias, path.resolve(path.dirname(file), dec));
  }
  return m;
}

const varLines = (vars: Json, prefix = '') =>
  Object.entries(vars).map(([k, v]) => {
    const val = v && typeof v === 'object' && 'value' in (v as Json) ? (v as Json).value : v;
    return `$${prefix}${k} = ${brief(val, 60)}`;
  });
const themeLine = (themes: unknown, prefix = '') =>
  themes && typeof themes === 'object' && Object.keys(themes).length
    ? `${Object.entries(themes as Record<string, string[]>)
        .map(([axis, l]) => `${prefix}${axis} = ${l.join(' | ')}`)
        .join('; ')} (первое — по умолчанию)`
    : null;

async function callTool(ctx: Ctx, name: string, args: Json) {
  const live = load(ctx.file);
  const raw = live.raw;
  if (ctx.readonly && (DESIGN_TOOLS.find((t) => t.name === name)?.write ?? false) && !(name === 'design_lint' && !args.fix))
    return text('Макет здесь только для чтения: правят его в сессии «Дизайн». Код, токены, ассеты и сверка — можно.', true);
  /** Путь из аргумента: абсолютный или от папки макета. */
  const fromMockup = (p: unknown) => path.resolve(path.dirname(ctx.file), String(p ?? '.'));
  const importsRaw = () => {
    const imports: Record<string, PenFile> = {};
    for (const [alias, f] of libraries(ctx.file, raw))
      try {
        imports[alias] = load(f).raw as unknown as PenFile;
      } catch {
        /* системы нет — без неё */
      }
    return imports;
  };
  const focus = (paths: unknown[], edit = false) => {
    const list = paths.map((p) => (p === undefined || p === null ? '' : String(p))).filter(Boolean);
    if (list.length) emit({ type: 'focus', file: ctx.file, session: ctx.session, paths: list.slice(0, 20), edit });
  };
  const write = (ops: DesignOp[]) => {
    const b = applyBatch(ctx.file, { session: ctx.session, by: 'agent', turn: ctx.turn, ops });
    focus(b.touched, true);
    return text(`Готово, версия ${b.version}. Изменено: ${b.touched.join(', ')}`);
  };
  /** Правка в файле общей системы (библиотеке макета). */
  const writeTo = (lib: string, ops: DesignOp[]) => {
    const b = applyBatch(lib, { session: ctx.session, by: 'agent', turn: ctx.turn, ops });
    return text(`Готово, общая система ${path.basename(lib)}. Изменено: ${b.touched.join(', ')}`);
  };
  // Куда смотрит агент: узел из аргументов — до работы инструмента (правки — ещё и после, по изменённым узлам).
  if (['design_tree', 'design_node', 'design_screenshot', 'design_export', 'design_image', 'design_move'].includes(name))
    focus([args.path]);
  else if (name === 'design_set' && Array.isArray(args.changes))
    focus(
      (args.changes as { path?: unknown }[]).map((c) => c.path),
      true,
    );
  else if (name === 'design_insert') focus([args.parent], true);
  else if (name === 'design_remove' && Array.isArray(args.paths)) focus(args.paths, true);
  switch (name) {
    case 'design_overview': {
      const comps: string[] = [];
      const walk = (list: RawNode[]) => {
        for (const n of list) {
          if (n.reusable) comps.push(`${n.id} «${brief(n.name ?? '', 50)}»`);
          if (n.children) walk(n.children);
        }
      };
      walk(raw.children);
      const MAX = 150;
      const frames = raw.children
        .slice(0, MAX)
        .map((n) => `${n.id} · ${n.type}${n.name ? ` «${brief(n.name, 60)}»` : ''} · ${sizeOf(n)}${n.reusable ? ' · компонент' : ''}`);
      if (raw.children.length > MAX) frames.push(`…ещё ${raw.children.length - MAX} — найди через design_find`);
      const vars = varLines((raw.variables ?? {}) as Json);
      // Общая система: её токены, темы и компоненты — с псевдонимом («$ds:имя», ref «ds:id», тема «ds:mode»).
      const libLines: string[] = [];
      for (const [alias, f] of libraries(ctx.file, raw)) {
        let lib: RawPen;
        try {
          lib = load(f).raw;
        } catch {
          libLines.push(`Общая система «${alias}» (${f}) — не найдена`);
          continue;
        }
        const lcomps: string[] = [];
        const lwalk = (list: RawNode[]) => {
          for (const n of list) {
            if (n.reusable) lcomps.push(`${alias}:${n.id} «${brief(n.name ?? '', 50)}»`);
            if (n.children) lwalk(n.children);
          }
        };
        lwalk(lib.children);
        const lv = varLines((lib.variables ?? {}) as Json, `${alias}:`);
        libLines.push(
          `Общая система «${alias}» — ${path.basename(f)}, одна на все макеты, где подключена. Бери токены и компоненты отсюда.`,
          `  Темы: ${themeLine(lib.themes, `${alias}:`) ?? 'нет'}`,
          `  Компоненты (${lcomps.length}): ${lcomps.slice(0, 200).join(', ') || 'нет'}`,
          `  Токены (${lv.length}):${lv.length ? `\n  ${lv.join('\n  ')}` : ' нет'}`,
        );
      }
      return text(
        [
          `Файл: ${ctx.file}`,
          ...libLines,
          `Фреймы (${raw.children.length}), id · тип «имя» · размер:`,
          ...frames,
          comps.length
            ? `Компоненты (${comps.length}): ${comps.slice(0, 200).join(', ')}${comps.length > 200 ? ', …' : ''}`
            : 'Компонентов нет',
          `Темы макета: ${themeLine(raw.themes) ?? 'нет'}`,
          vars.length ? `Переменные макета (${vars.length}):\n${vars.join('\n')}` : 'Переменных макета нет',
        ].join('\n'),
      );
    }
    case 'design_tree':
      return text(outline(nodeAt(raw, String(args.path)), Math.max(0, Math.min(8, Number(args.depth ?? 2)))));
    case 'design_node':
      return text(JSON.stringify(nodeProps(nodeAt(raw, String(args.path)))));
    case 'design_find': {
      const q = String(args.query ?? '').toLowerCase();
      const type = args.type ? String(args.type) : '';
      const out: string[] = [];
      let more = 0;
      const walk = (list: RawNode[], parent?: string) => {
        for (const n of list) {
          const hay = `${n.name ?? ''} ${typeof n.content === 'string' ? n.content : ''}`.toLowerCase();
          if ((!type || n.type === type) && (!q || hay.includes(q))) {
            if (out.length < 50) out.push(`${line(n)}${parent ? ` ⊂ ${parent}` : ''}`);
            else more++;
          }
          if (n.children) walk(n.children, n.id);
        }
      };
      walk(raw.children);
      if (more) out.push(`…ещё ${more} — уточни запрос`);
      return text(out.length ? out.join('\n') : 'Ничего не нашлось');
    }
    case 'design_screenshot': {
      // Без масштаба — вписать в 1024 px по длинной стороне: больше агенту не разглядеть, а платит он за пиксели.
      const scale = Math.min(4, Math.max(0.1, Number(args.scale ?? 1)));
      const r = await renderInWindow({
        file: ctx.file,
        path: String(args.path),
        scale,
        format: 'png',
        fit: args.scale === undefined ? 1024 : undefined,
      });
      if (!r.ok) return text(r.error, true);
      return {
        content: [
          { type: 'image', data: Buffer.from(r.data).toString('base64'), mimeType: 'image/png' },
          { type: 'text', text: `${r.width}×${r.height}` },
        ],
      };
    }
    case 'design_set': {
      const changes = Array.isArray(args.changes) ? (args.changes as { path: string; props: Json }[]) : [];
      return write(changes.map((c) => ({ op: 'set', path: String(c.path), props: c.props ?? {} })));
    }
    case 'design_insert':
      return write([
        {
          op: 'insert',
          parent: args.parent === undefined || args.parent === null ? null : String(args.parent),
          index: typeof args.index === 'number' ? args.index : undefined,
          node: args.node as RawNode,
        },
      ]);
    case 'design_move':
      return write([
        {
          op: 'move',
          path: String(args.path),
          parent: args.parent === undefined || args.parent === null ? null : String(args.parent),
          index: typeof args.index === 'number' ? args.index : undefined,
        },
      ]);
    case 'design_remove': {
      const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
      return write(paths.map((p) => ({ op: 'remove', path: p })));
    }
    case 'design_variable': {
      // «ds:имя» — токен общей системы: правка уходит в её файл.
      const full = String(args.name);
      const at = full.indexOf(':');
      if (at > 0) {
        const lib = libraries(ctx.file, raw).get(full.slice(0, at));
        if (!lib) return text(`Нет общей системы «${full.slice(0, at)}» в imports макета`, true);
        return writeTo(lib, [{ op: 'var', name: full.slice(at + 1), value: args.value ?? null }]);
      }
      return write([{ op: 'var', name: full, value: args.value ?? null }]);
    }
    case 'design_lint': {
      const imports: Record<string, PenFile> = {};
      for (const [alias, f] of libraries(ctx.file, raw))
        try {
          imports[alias] = load(f).raw as unknown as PenFile;
        } catch {
          /* системы нет — проверяем по своим токенам */
        }
      const issues = lintDesign(raw, tokensForLint(raw as unknown as PenFile, imports), {
        root: args.path ? String(args.path) : undefined,
      });
      const bindable = issues.filter((i) => i.kind !== 'raw');
      const rawLine = () => {
        const r = rawValues(issues).slice(0, 15);
        return r.length
          ? `Без токена, частые: ${r.map((x) => `${x.value} ×${x.count} (${x.props.join(', ')})`).join('; ')}`
          : 'Значений без токена нет.';
      };
      if (args.fix && bindable.length) {
        const ops = fixOps(raw, bindable);
        const b = applyBatch(ctx.file, { session: ctx.session, by: 'agent', turn: ctx.turn, ops });
        focus(b.touched, true);
        return text(`Привязано к токенам: ${bindable.length} мест в ${ops.length} узлах.\n${rawLine()}`);
      }
      const groups = new Map<string, { n: number; ids: string[] }>();
      for (const i of bindable) {
        const k = `${i.kind === 'exact' ? '=' : '≈'} ${i.prop} ${i.value} → ${'$'}${i.token}`;
        const g = groups.get(k) ?? { n: 0, ids: [] };
        g.n++;
        if (g.ids.length < 5) g.ids.push(i.path);
        groups.set(k, g);
      }
      const lines = [`Можно привязать: ${bindable.length} мест (= совпал, ≈ почти).`];
      for (const [k, g] of [...groups].sort((a, b) => b[1].n - a[1].n).slice(0, 40))
        lines.push(`${k} ×${g.n}: ${g.ids.join(', ')}${g.n > g.ids.length ? ', …' : ''}`);
      lines.push(rawLine());
      return text(lines.join('\n'));
    }
    case 'design_code': {
      const format = ['html', 'jsx', 'css'].includes(String(args.format)) ? String(args.format) : 'html';
      const r = await renderInWindow({ file: ctx.file, path: String(args.path), scale: 1, format: 'png', code: format });
      if (!r.ok) return text(r.error, true);
      const info = (r.info ?? {}) as { css?: string; tokens?: string[]; images?: string[]; nodes?: number; truncated?: number };
      return text(
        [
          `Каркас ${format}: ${info.nodes ?? 0} узлов, ${r.width}×${r.height}${info.truncated ? `, не влезло ${info.truncated} — запроси ветки отдельно` : ''}.`,
          info.tokens?.length
            ? `Токены (var(--…), выгрузи design_tokens): ${info.tokens.join(', ')}`
            : 'Токенов нет — значения вписаны прямо.',
          info.images?.length ? `Картинки (пути от макета): ${info.images.join(', ')}` : '',
          '',
          new TextDecoder().decode(r.data),
          info.css ? `\nCSS:\n${info.css}` : '',
        ]
          .filter((x) => x !== '')
          .join('\n'),
      );
    }
    case 'design_tokens': {
      const format = String(args.format);
      const set = tokenSet(raw as unknown as PenFile, importsRaw());
      const body = format === 'tailwind' ? tokensTailwind(set) : format === 'json' ? tokensJson(set) : tokensCss(set);
      const out = fromMockup(args.out);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, body);
      return text(`Записано: ${out} — токенов ${Object.keys(set.base).length}, тем с отличиями ${Object.keys(set.themed).length}.`);
    }
    case 'design_assets': {
      const paths = Array.isArray(args.paths) ? args.paths.map(String).slice(0, 50) : [];
      const dir = fromMockup(args.out);
      fs.mkdirSync(dir, { recursive: true });
      const done: string[] = [];
      const failed: string[] = [];
      for (const p of paths) {
        let n: RawNode;
        try {
          n = nodeAt(raw, p);
        } catch {
          failed.push(`${p}: нет узла`);
          continue;
        }
        const vector = ['path', 'icon', 'polygon', 'ellipse', 'line'].includes(String(n.type));
        const format = args.format === 'png' || args.format === 'svg' ? String(args.format) : vector ? 'svg' : 'png';
        const scale = Math.min(4, Math.max(1, Number(args.scale ?? 2)));
        const r = await renderInWindow({ file: ctx.file, path: p, scale, format: format as 'png' | 'svg' });
        if (!r.ok) {
          failed.push(`${p}: ${r.error}`);
          continue;
        }
        const base =
          String(n.name ?? n.id ?? 'asset')
            .toLowerCase()
            .replace(/[\\/:*?"<>|\s]+/g, '-')
            .replace(/^-+|-+$/g, '') || String(n.id);
        let out = path.join(dir, `${base}${format === 'png' && scale > 1 ? `@${scale}x` : ''}.${format}`);
        for (let i = 2; done.includes(out); i++) out = path.join(dir, `${base}-${i}.${format}`);
        fs.writeFileSync(out, r.data);
        done.push(out);
      }
      return text(
        [done.length ? `Сохранено (${done.length}):\n${done.join('\n')}` : 'Ничего не сохранено.', ...failed].join('\n'),
        !done.length,
      );
    }
    case 'design_compare': {
      const img = fromMockup(args.image);
      if (!fs.existsSync(img)) return text(`Нет файла ${img}`, true);
      const r = await renderInWindow({
        file: ctx.file,
        path: String(args.path),
        scale: 1,
        format: 'png',
        compare: new Uint8Array(fs.readFileSync(img)),
      });
      if (!r.ok) return text(r.error, true);
      const i = r.info as {
        mismatch: number;
        regions: { x: number; y: number; w: number; h: number; share: number }[];
        frame: { width: number; height: number };
        page: { width: number; height: number };
        heightDelta: number;
      };
      const lines = [
        `Отличается ${i.mismatch}% пикселей (фрейм ${i.frame.width}×${i.frame.height}, скриншот ${i.page.width}×${i.page.height}).`,
        Math.abs(i.heightDelta) > 4
          ? `Страница ${i.heightDelta > 0 ? 'выше' : 'ниже'} макета на ${Math.abs(i.heightDelta)} px (в единицах макета).`
          : 'Высота совпадает.',
        i.regions.length
          ? `Где больше всего отличий (x,y w×h в макете — смотри design_tree/design_node этих мест):\n${i.regions.map((g) => `- ${g.x},${g.y} ${g.w}×${g.h}: ${g.share}%`).join('\n')}`
          : 'Крупных областей с отличиями нет.',
        'Картинка: макет | страница | отличия красным.',
      ];
      return {
        content: [
          { type: 'image', data: Buffer.from(r.data).toString('base64'), mimeType: 'image/png' },
          { type: 'text', text: lines.join('\n') },
        ],
      };
    }
    case 'design_themes': {
      const v = args.value;
      if (v !== null && (typeof v !== 'object' || Array.isArray(v) || !Object.values(v as Json).every((l) => Array.isArray(l) && l.length)))
        return text('value — { ось: [значения…] } или null', true);
      const op: DesignOp = { op: 'themes', value: (v as Record<string, string[]> | null) ?? null };
      if (args.library) {
        const lib = libraries(ctx.file, raw).get(String(args.library));
        if (!lib) return text(`Нет общей системы «${String(args.library)}» в imports макета`, true);
        return writeTo(lib, [op]);
      }
      return write([op]);
    }
    case 'design_image': {
      const rel = await addImage(ctx.file, String(args.image));
      const mode = ['fill', 'fit', 'stretch', 'tile'].includes(String(args.mode)) ? String(args.mode) : 'fill';
      const res = write([{ op: 'set', path: String(args.path), props: { fill: { type: 'image', url: rel, mode } } }]);
      res.content[0].text += `. Картинка: ${rel}`;
      return res;
    }
    case 'design_export': {
      const format = args.format === 'svg' ? 'svg' : 'png';
      const scale = Math.min(4, Math.max(1, Number(args.scale ?? 2)));
      const r = await renderInWindow({ file: ctx.file, path: String(args.path), scale, format });
      if (!r.ok) return text(r.error, true);
      const dir = path.resolve(path.dirname(ctx.file), String(args.out ?? '.'));
      fs.mkdirSync(dir, { recursive: true });
      const n = nodeAt(raw, String(args.path));
      const base = String(n.name ?? n.id ?? 'frame').replace(/[\\/:*?"<>|]+/g, '-');
      const out = path.join(dir, format === 'svg' ? `${base}.svg` : `${base}${scale > 1 ? `@${scale}x` : ''}.png`);
      fs.writeFileSync(out, r.data);
      return text(`Сохранено: ${out}`);
    }
  }
  return text(`Нет инструмента ${name}`, true);
}

/** Картинку — в <макет>.assets/ рядом с макетом; путь в .pen — относительный. Ссылка http(s) — скачивается туда же. */
export async function addImage(file: string, image: string): Promise<string> {
  if (!/^https?:\/\//i.test(image)) return copyImage(file, image);
  const r = await fetch(image);
  if (!r.ok) throw new OpError(`Картинка не скачалась: HTTP ${r.status}`);
  const type = r.headers.get('content-type') ?? '';
  const ext = /png/.test(type)
    ? '.png'
    : /jpe?g/.test(type)
      ? '.jpg'
      : /webp/.test(type)
        ? '.webp'
        : /gif/.test(type)
          ? '.gif'
          : /svg/.test(type)
            ? '.svg'
            : '';
  const name = (path.basename(new URL(image).pathname) || 'image').replace(/[^\w.-]+/g, '-');
  const base = path.extname(name) ? name : `${name}${ext || '.png'}`;
  const assets = `${file.replace(/\.pen$/i, '')}.assets`;
  fs.mkdirSync(assets, { recursive: true });
  let target = path.join(assets, base);
  for (let i = 2; fs.existsSync(target); i++) target = path.join(assets, `${path.parse(base).name}-${i}${path.extname(base)}`);
  fs.writeFileSync(target, Buffer.from(await r.arrayBuffer()));
  return path.relative(path.dirname(file), target).split(path.sep).join('/');
}

function copyImage(file: string, image: string): string {
  const src = path.resolve(path.dirname(file), image);
  if (!fs.existsSync(src)) throw new OpError(`Нет файла ${image}`);
  if (!/\.(png|jpe?g|webp|gif|svg|avif)$/i.test(src)) throw new OpError('Картинка — png, jpg, webp, gif, svg или avif');
  const assets = `${file.replace(/\.pen$/i, '')}.assets`;
  const dir = path.dirname(file);
  // Уже рядом с макетом — без копии.
  const inside = path.relative(dir, src);
  if (!inside.startsWith('..') && !path.isAbsolute(inside)) return inside.split(path.sep).join('/');
  fs.mkdirSync(assets, { recursive: true });
  let target = path.join(assets, path.basename(src));
  for (let i = 2; fs.existsSync(target); i++) target = path.join(assets, `${path.parse(src).name}-${i}${path.extname(src)}`);
  fs.copyFileSync(src, target);
  return path.relative(dir, target).split(path.sep).join('/');
}

async function rpc(ctx: Ctx, m: { id?: number | string; method: string; params?: Json }): Promise<Json | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: m.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id ?? null, error: { code, message } });
  switch (m.method) {
    case 'initialize':
      return reply({
        protocolVersion: (m.params?.protocolVersion as string) ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'purpleflow-design', version: app.getVersion() },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({
        tools: DESIGN_TOOLS.filter((t) => !ctx.readonly || !t.write || t.name === 'design_lint').map(({ write: _w, ...t }) => (void _w, t)),
      });
    case 'tools/call': {
      const name = String(m.params?.name ?? '');
      try {
        return reply(await callTool(ctx, name, (m.params?.arguments as Json) ?? {}));
      } catch (e) {
        return reply(text(e instanceof Error ? e.message : String(e), true));
      }
    }
    default:
      return m.method.startsWith('notifications/') ? null : fail(-32601, `Нет метода ${m.method}`);
  }
}

/** Поднять MCP-сервер дизайна (один на запуск) — до ядра: ядру при старте нужен его адрес. */
export async function startDesignMcp(jobAgent?: () => JobAgentMcpPort | null): Promise<void> {
  const server = http.createServer((req, res) => {
    if (req.url === '/mcp/jobs') return handleJobAgentMcp(req, res, jobAgent ?? (() => null));
    const ctx = ctxOf(req.url);
    if (!ctx) return void res.writeHead(404).end();
    if (req.method !== 'POST') return void res.writeHead(405, { allow: 'POST' }).end();
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c;
      if (body.length > 20_000_000) req.destroy();
    });
    req.on('end', async () => {
      try {
        const msg = JSON.parse(body) as Json | Json[];
        const list = Array.isArray(msg) ? msg : [msg];
        const out = (await Promise.all(list.map((m) => rpc(ctx, m as { method: string })))).filter(Boolean);
        if (!out.length) return void res.writeHead(202).end();
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(msg) ? out : out[0]));
      } catch (e) {
        res
          .writeHead(400, { 'content-type': 'application/json' })
          .end(
            JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: e instanceof Error ? e.message : 'bad request' } }),
          );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
}
