// Подготовка документа: раскрытие компонентов (ref), подстановка переменных ($var)
import type { Computed, PenDocument, PenFile, PenNode } from './types';

const SKIP_ON_REF = new Set(['type', 'ref', 'descendants', 'children', 'id']);

// Сырой JSON .pen: свойства узлов произвольные, разбираются по месту.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = Record<string, any>;

/**
 * Пересборка после правки: фреймы верхнего уровня, которых правка не коснулась (их id нет в dirty), берутся
 * из прошлого документа как есть — уже раскрытые и разложенные. На макете в десятки тысяч узлов это вместо
 * пересчёта всего файла — один-два фрейма. 'all' — собрать заново всё (сменились переменные, перечитали файл).
 */
export interface Reuse {
  prev: PenDocument;
  dirty: Set<string> | 'all';
}

/**
 * Исходник не меняется: каждый фрейм копируется перед раскрытием.
 * imports — подключённые библиотеки (общая дизайн-система) по псевдониму, как у Pen: их переменные — «$ds:имя»,
 * компоненты — ref «ds:id», оси тем — «ds:ось». Фреймы библиотеки в макете не рисуются.
 */
export function prepareDocument(raw: PenFile, reuse?: Reuse, imports?: Record<string, PenFile>): PenDocument {
  const libs = Object.entries(imports ?? {}).map(([alias, lib]) => qualifyLibrary(alias, lib));
  // Темы: оси и их значения ({ mode: ['light', 'dark'] }); по умолчанию — первое значение каждой оси.
  const themes = { ...(raw.themes ?? {}) } as Record<string, string[]>;
  for (const l of libs) Object.assign(themes, l.themes);
  const defaults: Theme = {};
  for (const [axis, values] of Object.entries(themes)) if (values?.length) defaults[axis] = values[0];
  const rawVars: Record<string, unknown> = {};
  for (const l of libs) Object.assign(rawVars, l.vars);
  for (const [name, v] of Object.entries(raw.variables ?? {}))
    rawVars[name] = v && typeof v === 'object' && 'value' in v ? (v as { value: unknown }).value : v;
  /** Значение переменной в теме: из вариантов [{ value, theme }] — тот, чья тема совпала больше всего. */
  const valueIn = (name: string, theme: Theme): unknown => {
    const val = rawVars[name];
    return Array.isArray(val) ? themedValue(val, theme) : val;
  };
  const vars: Record<string, unknown> = {};
  for (const name of Object.keys(rawVars)) vars[name] = valueIn(name, defaults);

  // id → исходный узел (для поиска мастер-компонентов)
  const byId = new Map<string, Raw>();
  (function index(list: Raw[] | undefined) {
    for (const n of list ?? []) {
      if (n?.id && !byId.has(n.id)) byId.set(n.id, n);
      if (n?.children) index(n.children);
    }
  })(raw.children as Raw[]);
  // Компоненты библиотек — по «псевдоним:id».
  for (const l of libs) for (const [id, n] of l.nodes) if (!byId.has(id)) byId.set(id, n);

  const stats = { nodes: 0, refs: 0, missingRefs: 0 };

  function expandNode(n: Raw, depth: number): Raw {
    if (!n || typeof n !== 'object') return n;
    if (n.type === 'ref') return expandRef(n, depth);
    if (Array.isArray(n.children)) n.children = n.children.map((c: Raw) => expandNode(c, depth));
    return n;
  }

  function expandRef(r: Raw, depth: number): Raw {
    stats.refs++;
    const src = byId.get(r.ref);
    if (!src || depth > 24) {
      stats.missingRefs++;
      return { type: 'frame', id: r.id, name: r.name, x: r.x, y: r.y, width: r.width ?? 40, height: r.height ?? 40, fill: '#ff00ff33' };
    }
    const c = expandNode(structuredClone(src), depth + 1);
    delete c.reusable;
    for (const k of Object.keys(r)) if (!SKIP_ON_REF.has(k)) c[k] = r[k];
    c.id = r.id; // чтобы пути вида "instanceId/childId" находили этот инстанс
    c.__component = r.ref;
    if (Array.isArray(r.children)) c.children = structuredClone(r.children).map((ch: Raw) => expandNode(ch, depth + 1));
    if (r.descendants) {
      for (const [p, ov] of Object.entries(r.descendants as Record<string, Raw>)) applyOverride(c, p.split('/'), ov, depth);
    }
    return c;
  }

  /** DFS по потомкам root: [узел, родитель, индекс] */
  function findChild(root: Raw, id: string): [Raw, Raw, number] | null {
    const stack: Raw[] = [root];
    while (stack.length) {
      const cur = stack.pop()!;
      const kids: Raw[] | undefined = cur.children;
      if (!kids) continue;
      for (let i = 0; i < kids.length; i++) if (kids[i]?.id === id) return [kids[i], cur, i];
      for (let i = kids.length - 1; i >= 0; i--) if (kids[i]) stack.push(kids[i]);
    }
    return null;
  }

  function applyOverride(root: Raw, segs: string[], ov: Raw, depth: number): void {
    let hit: [Raw, Raw, number] | null = null;
    let cur = root;
    for (const s of segs) {
      hit = findChild(cur, s);
      if (!hit) return;
      cur = hit[0];
    }
    if (!hit) return;
    const [node, parent, idx] = hit;
    const o = structuredClone(ov);
    if (o.type) {
      parent.children[idx] = expandNode(o, depth + 1); // полная замена узла
      return;
    }
    for (const k of Object.keys(o)) {
      if (k === 'children') node.children = (o.children as Raw[]).map((ch) => expandNode(ch, depth + 1));
      else node[k] = o[k];
    }
  }

  const old = new Map<string, PenNode>();
  if (reuse && reuse.dirty !== 'all') for (const n of reuse.prev.children) if (n.id) old.set(n.id, n);
  const dirty = reuse?.dirty;
  const fresh = new Set<Raw>();
  const children = ((raw.children ?? []) as Raw[]).map((n) => {
    const kept = n?.id && dirty !== 'all' && !dirty?.has(n.id) ? old.get(n.id) : undefined;
    if (kept) return kept as unknown as Raw;
    const c = expandNode(structuredClone(n), 0);
    fresh.add(c);
    return c;
  });

  const resolve = (v: unknown, theme: Theme): unknown => {
    if (typeof v === 'string') return v.length > 1 && v[0] === '$' && v.slice(1) in rawVars ? valueIn(v.slice(1), theme) : v;
    if (Array.isArray(v)) return v.map((x) => resolve(x, theme));
    if (v && typeof v === 'object') {
      const o = v as Raw;
      for (const k of Object.keys(o)) o[k] = resolve(o[k], theme);
      return o;
    }
    return v;
  };

  // Тема узла — его theme поверх темы родителя (по умолчанию — первые значения осей).
  (function walk(list: Raw[], parent: PenNode | null, theme: Theme) {
    for (const n of list) {
      stats.nodes++;
      const own = n.theme && typeof n.theme === 'object' ? { ...theme, ...(n.theme as Theme) } : theme;
      // Какие свойства привязаны к переменным — для инспектора (после подстановки этого уже не видно).
      let vars: Record<string, string> | undefined;
      for (const k of Object.keys(n)) {
        if (k === 'children') continue;
        const v = n[k];
        if (typeof v === 'string' && v.length > 1 && v[0] === '$') (vars ??= {})[k] = v.slice(1);
        n[k] = resolve(v, own);
      }
      const c = { parent, component: n.__component, vars, theme: own } as Computed;
      delete n.__component;
      // неперечисляемое поле, чтобы не попадало в JSON инспектора
      Object.defineProperty(n, '$', { value: c, writable: true, enumerable: false });
      if (n.children) walk(n.children, n as PenNode, own);
    }
  })([...fresh], null, defaults);
  // Взятые из прошлого документа — только посчитать.
  (function count(list: PenNode[]) {
    for (const n of list) {
      stats.nodes++;
      if (n.children) count(n.children);
    }
  })(children.filter((n) => !fresh.has(n)) as PenNode[]);

  return { version: raw.version, children: children as PenNode[], vars, themes, stats, fresh: fresh as unknown as Set<PenNode> };
}

/** Тема: ось → значение ({ mode: 'dark' }). */
export type Theme = Record<string, string>;

/**
 * Библиотека глазами макета: всё, на что она ссылается сама, получает её псевдоним — «$имя» → «$ds:имя»,
 * ref «id» → «ds:id», ось темы «mode» → «ds:mode». Так макет и библиотека не путают одноимённые переменные.
 */
export function qualifyLibrary(
  alias: string,
  lib: PenFile,
): { vars: Record<string, unknown>; themes: Record<string, string[]>; nodes: Map<string, Raw> } {
  const q = (s: string) => (s.includes(':') ? s : `${alias}:${s}`);
  const fixTheme = (t: unknown) =>
    t && typeof t === 'object' && !Array.isArray(t) ? Object.fromEntries(Object.entries(t as Raw).map(([k, v]) => [q(k), v])) : t;
  const fix = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') {
      if (v.length > 1 && v[0] === '$') return `$${q(v.slice(1))}`;
      return key === 'ref' ? q(v) : v;
    }
    if (Array.isArray(v)) return v.map((x) => fix(x));
    if (v && typeof v === 'object') {
      const o: Raw = {};
      for (const [k, x] of Object.entries(v as Raw)) o[k] = k === 'theme' ? fixTheme(x) : fix(x, k);
      return o;
    }
    return v;
  };
  const vars: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(lib.variables ?? {})) {
    const val = v && typeof v === 'object' && 'value' in v ? (v as { value: unknown }).value : v;
    vars[q(name)] = fix(val);
  }
  const themes: Record<string, string[]> = {};
  for (const [axis, values] of Object.entries(lib.themes ?? {})) themes[q(axis)] = values;
  const nodes = new Map<string, Raw>();
  (function index(list: Raw[] | undefined) {
    for (const n of list ?? []) {
      if (n?.id) nodes.set(q(n.id), fix(n) as Raw);
      if (n?.children) index(n.children);
    }
  })(lib.children as Raw[]);
  return { vars, themes, nodes };
}

/**
 * Вариант значения переменной для темы: подходят варианты, у которых все оси совпали с темой; из них —
 * с наибольшим числом осей (самый точный). Нет подходящего — первый вариант.
 */
export function themedValue(list: unknown[], theme: Theme): unknown {
  let best: { value: unknown; score: number } | null = null;
  for (const e of list) {
    const entry = e && typeof e === 'object' && 'value' in e ? (e as { value: unknown; theme?: Theme }) : { value: e };
    const t = entry.theme ?? {};
    const keys = Object.keys(t);
    if (keys.some((k) => theme[k] !== t[k])) continue;
    if (!best || keys.length > best.score) best = { value: entry.value, score: keys.length };
  }
  if (best) return best.value;
  const first = list[0];
  return first && typeof first === 'object' && 'value' in first ? (first as { value: unknown }).value : first;
}

/**
 * Какие фреймы верхнего уровня задела правка узлов ids: их собственные фреймы, а ещё фреймы, где стоят
 * экземпляры компонентов из задетых фреймов (по цепочке — экземпляр внутри компонента тоже). Неизвестные id
 * (узел уже удалён) пропускаются — их фрейм вызывающий узнаёт до применения правки.
 */
export function affectedRoots(raw: { children?: readonly unknown[] }, ids: Iterable<string>): Set<string> {
  const rootOf = new Map<string, string>();
  const refs = new Map<string, Set<string>>();
  for (const root of (raw.children ?? []) as Raw[]) {
    if (!root?.id) continue;
    const own = new Set<string>();
    refs.set(root.id, own);
    (function walk(n: Raw) {
      if (n.id) rootOf.set(n.id, root.id);
      if (n.type === 'ref' && n.ref) own.add(String(n.ref));
      for (const c of n.children ?? []) if (c) walk(c);
    })(root);
  }
  const dirty = new Set<string>();
  for (const id of ids) {
    const r = rootOf.get(id.split('/')[0]);
    if (r) dirty.add(r);
  }
  // Экземпляры задетых компонентов — до неподвижной точки.
  for (let grew = dirty.size > 0; grew;) {
    grew = false;
    for (const [root, targets] of refs) {
      if (dirty.has(root)) continue;
      for (const t of targets) {
        const r = rootOf.get(t);
        if (r && dirty.has(r)) {
          dirty.add(root);
          grew = true;
          break;
        }
      }
    }
  }
  return dirty;
}

export interface FontRequirement {
  family: string;
  weight: number;
  style: 'normal' | 'italic';
}

export interface Requirements {
  fonts: FontRequirement[];
  icons: string[];
}

/** Что нужно загрузить среде до раскладки: шрифты и иконки. */
export function collectRequirements(doc: PenDocument): Requirements {
  const fonts = new Map<string, FontRequirement>();
  const icons = new Set<string>();
  (function walk(list: PenNode[]) {
    for (const n of list) {
      if (n.type === 'text' || n.type === 'note') {
        const f: FontRequirement = {
          family: n.fontFamily || 'Inter',
          weight: normWeight(n.fontWeight),
          style: n.fontStyle === 'italic' ? 'italic' : 'normal',
        };
        fonts.set(`${f.style}|${f.weight}|${f.family}`, f);
      }
      if (n.type === 'icon' && n.icon) icons.add(n.icon);
      if (n.children) walk(n.children);
    }
  })(doc.children);
  return { fonts: [...fonts.values()], icons: [...icons] };
}

export function normWeight(w: unknown): number {
  if (w == null || w === 'normal' || w === 'regular') return 400;
  if (w === 'bold') return 700;
  const n = parseInt(String(w), 10);
  return Number.isFinite(n) ? n : 400;
}
