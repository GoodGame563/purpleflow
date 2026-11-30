// Правки исходника .pen операциями: одни и те же для мыши и агента, с обратной операцией для отмены.
// Работают с исходным JSON (как в файле, до раскрытия компонентов и подстановки переменных).
//
// Адрес узла — путь: «id» узла или «экземпляр/узел[/узел…]» для узла внутри экземпляра компонента (ref):
// правка такого узла пишется в descendants экземпляра, сам компонент не меняется.
// Значение null в свойствах и переменных — удалить (JSON не передаёт undefined).

export type RawNode = { id?: string; type?: string; children?: RawNode[]; [k: string]: unknown };
export interface RawPen {
  version?: string;
  children: RawNode[];
  variables?: Record<string, unknown>;
  [k: string]: unknown;
}

export type DesignOp =
  | { op: 'set'; path: string; props: Record<string, unknown> }
  | { op: 'insert'; parent: string | null; index?: number; node: RawNode }
  | { op: 'remove'; path: string }
  | { op: 'move'; path: string; parent: string | null; index?: number }
  | { op: 'var'; name: string; value: unknown }
  /** Оси тем документа: { mode: ['light', 'dark'] }; null — убрать темы. */
  | { op: 'themes'; value: Record<string, string[]> | null }
  /** Подключённые библиотеки: { ds: 'design-system.lib.pen' }; null — отключить все. */
  | { op: 'imports'; value: Record<string, string> | null };

export class OpError extends Error {}

interface Where {
  node: RawNode;
  /** Массив, в котором лежит узел (children родителя или документа). */
  owner: RawNode[];
  /** id родителя; null — верхний уровень. */
  parent: string | null;
}

/** Индекс узлов исходника по id — только «настоящие» узлы, без содержимого компонентов в экземплярах. */
function index(raw: RawPen): Map<string, Where> {
  const m = new Map<string, Where>();
  const walk = (list: RawNode[], parent: string | null) => {
    for (const n of list) {
      if (n.id && !m.has(n.id)) m.set(n.id, { node: n, owner: list, parent });
      if (Array.isArray(n.children)) walk(n.children, n.id ?? parent);
    }
  };
  walk(raw.children, null);
  return m;
}

const FORBIDDEN = new Set(['id', 'children']);

/** Узел внутри компонента по пути id: для проверки, что переопределение указывает на существующий узел. */
function inComponent(ix: Map<string, Where>, ref: RawNode, segs: string[]): RawNode | null {
  let cur: RawNode | undefined = ref;
  for (const seg of segs) {
    const master: RawNode | undefined = cur?.type === 'ref' ? ix.get(String(cur.ref))?.node : cur;
    cur = master?.children?.find((c) => c.id === seg);
    if (!cur) return null;
  }
  return cur;
}

function locate(ix: Map<string, Where>, path: string): { where: Where; sub: string[] } {
  const [head, ...sub] = path.split('/').filter(Boolean);
  const where = head ? ix.get(head) : undefined;
  if (!where) throw new OpError(`Нет узла ${head ?? path}`);
  if (sub.length) {
    if (where.node.type !== 'ref') throw new OpError(`${head} — не экземпляр компонента: путь ${path} не найден`);
    if (!inComponent(ix, where.node, sub)) throw new OpError(`Внутри экземпляра ${head} нет узла ${sub.join('/')}`);
  }
  return { where, sub };
}

const plain = (ix: Map<string, Where>, path: string, what: string): Where => {
  const { where, sub } = locate(ix, path);
  if (sub.length) throw new OpError(`${what} внутри экземпляра компонента нельзя — измените сам компонент`);
  return where;
};

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
export function newId(taken: (id: string) => boolean): string {
  for (;;) {
    let id = '';
    for (let i = 0; i < 5; i++) id += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
    if (!taken(id)) return id;
  }
}

const clone = <T>(v: T): T => structuredClone(v);

/** Одна операция; возвращает обратную (у вставки прямая меняется — получает id, см. applyOps). */
function applyOne(raw: RawPen, op: DesignOp, done?: (forward: DesignOp) => void): DesignOp {
  const ix = index(raw);
  switch (op.op) {
    case 'set': {
      const { where, sub } = locate(ix, op.path);
      for (const k of Object.keys(op.props)) if (FORBIDDEN.has(k)) throw new OpError(`Свойство ${k} так не меняется`);
      let target: Record<string, unknown> = where.node;
      if (sub.length) {
        const d = (where.node.descendants ??= {}) as Record<string, Record<string, unknown>>;
        target = d[sub.join('/')] ??= {};
      }
      const old: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(op.props)) {
        old[k] = k in target ? clone(target[k]) : null;
        if (v === null) delete target[k];
        else target[k] = clone(v);
      }
      if (sub.length) {
        const d = where.node.descendants as Record<string, Record<string, unknown>>;
        if (!Object.keys(target).length) delete d[sub.join('/')];
        if (!Object.keys(d).length) delete where.node.descendants;
      }
      return { op: 'set', path: op.path, props: old };
    }
    case 'insert': {
      const owner = op.parent === null ? raw.children : childrenOf(plain(ix, op.parent, 'Вставлять').node);
      const node = clone(op.node);
      const seen = new Set<string>();
      const fix = (n: RawNode) => {
        if (!n || typeof n !== 'object' || typeof n.type !== 'string') throw new OpError('Узел — объект с type');
        if (n.id) {
          if (ix.has(n.id) || seen.has(n.id)) throw new OpError(`id ${n.id} уже занят`);
        } else n.id = newId((id) => ix.has(id) || seen.has(id));
        seen.add(n.id);
        if (Array.isArray(n.children)) n.children.forEach(fix);
      };
      fix(node);
      const at = clampIndex(op.index, owner.length);
      owner.splice(at, 0, node);
      done?.({ op: 'insert', parent: op.parent, index: at, node: clone(node) });
      return { op: 'remove', path: node.id! };
    }
    case 'remove': {
      const w = plain(ix, op.path, 'Удалять');
      const at = w.owner.indexOf(w.node);
      w.owner.splice(at, 1);
      return { op: 'insert', parent: w.parent, index: at, node: w.node };
    }
    case 'move': {
      const w = plain(ix, op.path, 'Перемещать');
      const target = op.parent === null ? null : plain(ix, op.parent, 'Перемещать');
      if (target && (target.node === w.node || contains(w.node, target.node))) throw new OpError('Узел нельзя вложить в самого себя');
      const from = w.owner.indexOf(w.node);
      w.owner.splice(from, 1);
      const owner = target ? childrenOf(target.node) : raw.children;
      owner.splice(clampIndex(op.index, owner.length), 0, w.node);
      return { op: 'move', path: op.path, parent: w.parent, index: from };
    }
    case 'var': {
      const vars = (raw.variables ??= {});
      const old = op.name in vars ? clone(vars[op.name]) : null;
      if (op.value === null) delete vars[op.name];
      else vars[op.name] = clone(op.value);
      return { op: 'var', name: op.name, value: old };
    }
    case 'themes': {
      const old = raw.themes ? clone(raw.themes) : null;
      if (op.value === null) delete raw.themes;
      else raw.themes = clone(op.value);
      return { op: 'themes', value: old as Record<string, string[]> | null };
    }
    case 'imports': {
      const old = raw.imports ? clone(raw.imports) : null;
      if (op.value === null) delete raw.imports;
      else raw.imports = clone(op.value);
      return { op: 'imports', value: old as Record<string, string> | null };
    }
  }
}

const childrenOf = (n: RawNode): RawNode[] => (Array.isArray(n.children) ? n.children : (n.children = []));
const clampIndex = (i: number | undefined, len: number) => (i === undefined || i < 0 || i > len ? len : Math.floor(i));
function contains(a: RawNode, b: RawNode): boolean {
  return (a.children ?? []).some((c) => c === b || contains(c, b));
}

/**
 * Пачка операций — целиком или никак: ошибка в любой откатывает уже применённые.
 * Возвращает применённые операции и обратные — в порядке применения (для отмены — как есть).
 */
export function applyOps(raw: RawPen, ops: DesignOp[]): { applied: DesignOp[]; inverse: DesignOp[] } {
  const inverse: DesignOp[] = [];
  const applied: DesignOp[] = [];
  try {
    for (const op of ops) {
      let forward: DesignOp = op;
      inverse.unshift(applyOne(raw, op, (f) => (forward = f)));
      applied.push(forward);
    }
  } catch (e) {
    for (const inv of inverse) applyOne(raw, inv);
    throw e;
  }
  // applied — как применилось на самом деле (с id новых узлов): так же применят и другие копии документа.
  return { applied, inverse };
}

/** Корневые id, которых касается операция: по ним — версии узлов (конфликты при отмене) и подсветка правок. */
export function touched(op: DesignOp): string[] {
  switch (op.op) {
    case 'set':
    case 'remove':
      return [op.path.split('/')[0]];
    case 'insert':
      return [op.node.id ?? '', op.parent ?? ''].filter(Boolean);
    case 'move':
      return [op.path, op.parent ?? ''].filter(Boolean);
    case 'var':
      return [`$${op.name}`];
    case 'themes':
      return ['$themes'];
    case 'imports':
      return ['$imports'];
  }
}

/** Текст файла: формат исходного (отступ, перевод строки в конце) — дифф в git показывает только правку. */
export function stringifyPen(raw: RawPen, like: { indent: number | string; newline: boolean }): string {
  return JSON.stringify(raw, null, like.indent) + (like.newline ? '\n' : '');
}

/** Как отформатирован файл: отступ второй строки и перевод строки в конце. */
export function penFormat(text: string): { indent: number | string; newline: boolean } {
  const m = /^\{\r?\n([ \t]+)"/.exec(text);
  return { indent: m ? (m[1].includes('\t') ? '\t' : m[1].length) : 0, newline: text.endsWith('\n') };
}
