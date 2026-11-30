// Проверка согласованности макета с дизайн-системой: где значения вписаны прямо, хотя для них есть токен
// (или почти такой же), и какие значения повторяются без токена. Работает над исходником (как в файле).
//
// Строгость задаётся фрейму: metadata { type: 'purpleflow', lint: 'free' } — фрейм и всё внутри не проверяются
// (обложки, промо, эксперименты). metadata — свободное поле узла в формате Pen, Pen его сохраняет.
import { qualifyLibrary, themedValue, type Theme } from './document';
import type { DesignOp, RawNode, RawPen } from './ops';
import type { PenFile } from './types';

export type LintType = 'color' | 'number' | 'string';
export interface LintToken {
  /** Как на него ссылаются: «primary» или «ds:primary». */
  name: string;
  type: LintType;
  /** Значение в теме по умолчанию. */
  value: unknown;
}

export interface LintIssue {
  /** Адрес узла (id). */
  path: string;
  /** Имя узла — для человека. */
  name: string;
  prop: string;
  /** Где внутри значения свойства: [] — само значение, [1, 'color'] — цвет второго слоя заливки. */
  at: (string | number)[];
  value: string | number;
  type: LintType;
  /** exact — совпал с токеном, near — почти совпал, raw — токена нет. */
  kind: 'exact' | 'near' | 'raw';
  token?: string;
}

/** Строгость фрейма: «free» — не проверять. */
export const lintMode = (n: RawNode): 'free' | 'strict' => {
  const m = n.metadata as { type?: string; lint?: string } | undefined;
  return m?.lint === 'free' ? 'free' : 'strict';
};

/** Токены макета и его библиотек (с псевдонимом) — значения в теме по умолчанию. */
export function tokensForLint(raw: PenFile, imports?: Record<string, PenFile>): LintToken[] {
  const out: LintToken[] = [];
  const add = (vars: Record<string, unknown>, themes: Record<string, string[]>, prefix: string) => {
    const defaults: Theme = {};
    for (const [axis, l] of Object.entries(themes)) if (l?.length) defaults[axis] = l[0];
    for (const [name, v] of Object.entries(vars)) {
      const o = v && typeof v === 'object' && 'value' in v ? (v as { type?: string; value: unknown }) : { value: v };
      const value = Array.isArray(o.value) ? themedValue(o.value, defaults) : o.value;
      const type = (o.type as LintType) ?? (typeof value === 'number' ? 'number' : isColor(value) ? 'color' : 'string');
      if (type === 'color' || type === 'number' || type === 'string') out.push({ name: `${prefix}${name}`, type, value });
    }
  };
  for (const [alias, lib] of Object.entries(imports ?? {})) {
    const q = qualifyLibrary(alias, lib);
    add(q.vars, q.themes, '');
  }
  add((raw.variables ?? {}) as Record<string, unknown>, (raw.themes ?? {}) as Record<string, string[]>, '');
  return out;
}

const isColor = (v: unknown): v is string => typeof v === 'string' && /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v);

/** #RGB[A] / #RRGGBB[AA] → [r, g, b, a] (0–255). */
function rgba(c: string): number[] {
  let h = c.slice(1);
  if (h.length <= 4) h = [...h].map((x) => x + x).join('');
  if (h.length === 6) h += 'ff';
  return [0, 2, 4, 6].map((i) => parseInt(h.slice(i, i + 2), 16));
}
const colorDistance = (a: string, b: string) => {
  const x = rgba(a);
  const y = rgba(b);
  return Math.max(...x.map((v, i) => Math.abs(v - y[i])));
};

const COLOR_PROPS = ['fill', 'stroke'];
const NUMBER_PROPS = ['fontSize', 'cornerRadius', 'gap', 'padding', 'strokeWidth'];
const STRING_PROPS = ['fontFamily', 'fontWeight'];

/** Значения свойства, которые проверяем, с их местом внутри значения. */
function* values(prop: string, v: unknown): Generator<{ at: (string | number)[]; value: string | number; type: LintType }> {
  if (COLOR_PROPS.includes(prop)) {
    const list = Array.isArray(v) ? v : [v];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const at = Array.isArray(v) ? [i] : [];
      if (isColor(p)) yield { at, value: p, type: 'color' };
      else if (p && typeof p === 'object' && (p as RawNode).type === 'color' && isColor((p as RawNode).color))
        yield { at: [...at, 'color'], value: (p as RawNode).color as string, type: 'color' };
    }
  } else if (prop === 'effect') {
    const list = Array.isArray(v) ? v : [v];
    for (let i = 0; i < list.length; i++) {
      const e = list[i] as RawNode | undefined;
      if (e?.type === 'shadow' && isColor(e.color))
        yield { at: [...(Array.isArray(v) ? [i] : []), 'color'], value: e.color as string, type: 'color' };
    }
  } else if (NUMBER_PROPS.includes(prop)) {
    if (typeof v === 'number' && v > 0) yield { at: [], value: v, type: 'number' };
    else if (Array.isArray(v))
      for (let i = 0; i < v.length; i++) if (typeof v[i] === 'number' && v[i] > 0) yield { at: [i], value: v[i], type: 'number' };
  } else if (STRING_PROPS.includes(prop)) {
    if (typeof v === 'string' && v && v[0] !== '$') yield { at: [], value: v, type: 'string' };
    else if (typeof v === 'number') yield { at: [], value: String(v), type: 'string' };
  }
}

/** Назначение числа: кегль, скругление, обводка или отступ — по свойству и по имени токена. */
type Purpose = 'font' | 'radius' | 'border' | 'space';
const PROP_PURPOSE: Record<string, Purpose> = {
  fontSize: 'font',
  cornerRadius: 'radius',
  strokeWidth: 'border',
  gap: 'space',
  padding: 'space',
};
function purposeOf(name: string): Purpose | null {
  const n = name.replace(/^[^:]+:/, '').toLowerCase();
  if (/radius|corner|round/.test(n)) return 'radius';
  if (/font|text|heading|title|body|caption|type/.test(n)) return 'font';
  if (/border|stroke|outline/.test(n)) return 'border';
  if (/space|spacing|gap|pad|inset|margin|gutter/.test(n)) return 'space';
  return null;
}

/**
 * Ближайший токен: точное совпадение или почти (цвет — до 8 из 255 по каналу, число — на 1, если оно ≥ 4).
 * Число — только токен того же назначения (по имени или по тому, где он уже стоит): кегль 16 не станет отступом.
 */
function nearest(
  tokens: LintToken[],
  type: LintType,
  value: string | number,
  prop: string,
  usedFor: Map<string, Set<string>>,
): { token: string; exact: boolean } | null {
  let best: { token: string; d: number } | null = null;
  for (const t of tokens) {
    if (t.type !== type) continue;
    if (type === 'number') {
      const want = PROP_PURPOSE[prop];
      const has = purposeOf(t.name);
      const used = usedFor.get(t.name);
      if (want && !(has === want || (has === null && used && [...used].some((p) => PROP_PURPOSE[p] === want)))) continue;
    }
    let d: number;
    if (type === 'color') {
      if (!isColor(t.value)) continue;
      d = colorDistance(String(value), t.value);
      if (d > 8) continue;
    } else if (type === 'number') {
      if (typeof t.value !== 'number') continue;
      d = Math.abs(Number(value) - t.value);
      // «Почти» — только для отступов и скруглений: кегль 13 рядом с 14 — обычно нарочно.
      if (d > (t.value >= 4 && prop !== 'fontSize' ? 1 : 0)) continue;
    } else {
      if (String(t.value).toLowerCase() !== String(value).toLowerCase()) continue;
      d = 0;
    }
    if (!best || d < best.d) best = { token: t.name, d };
  }
  return best ? { token: best.token, exact: best.d === 0 } : null;
}

/** Проверить макет (или один фрейм — root): вписанные значения, для которых есть токен, и без токена. */
export function lintDesign(raw: RawPen, tokens: LintToken[], opts: { root?: string } = {}): LintIssue[] {
  const out: LintIssue[] = [];
  // Где токены уже стоят: «$space-m» в gap — значит, это отступ.
  const usedFor = new Map<string, Set<string>>();
  const note = (prop: string, v: unknown) => {
    if (typeof v === 'string' && v.length > 1 && v[0] === '$') {
      const s = usedFor.get(v.slice(1)) ?? new Set<string>();
      s.add(prop);
      usedFor.set(v.slice(1), s);
    } else if (Array.isArray(v)) v.forEach((x) => note(prop, x));
  };
  (function scan(list: RawNode[]) {
    for (const n of list) {
      for (const [k, v] of Object.entries(n)) if (k !== 'children') note(k, v);
      if (n.children) scan(n.children);
    }
  })(raw.children);
  // «Без токена» — только там, где система есть: нет ни одного токена скругления — скругления не в счёт.
  const covered = (type: LintType, prop: string) => {
    if (type === 'color') return tokens.some((t) => t.type === 'color');
    const want = type === 'string' ? 'font' : PROP_PURPOSE[prop];
    return tokens.some((t) => {
      if (t.type !== type) return false;
      const has = purposeOf(t.name);
      const used = usedFor.get(t.name);
      return (
        has === want ||
        (has === null && !!used && [...used].some((p) => (type === 'string' ? STRING_PROPS.includes(p) : PROP_PURPOSE[p] === want)))
      );
    });
  };
  const walk = (list: RawNode[]) => {
    for (const n of list) {
      if (lintMode(n) === 'free') continue;
      for (const [prop, v] of Object.entries(n)) {
        if (prop === 'children' || prop === 'descendants') continue;
        for (const x of values(prop, v)) {
          const t = nearest(tokens, x.type, x.value, prop, usedFor);
          if (!t && !covered(x.type, prop)) continue;
          out.push({
            path: n.id ?? '',
            name: String(n.name ?? n.id ?? n.type ?? ''),
            prop,
            at: x.at,
            value: x.value,
            type: x.type,
            kind: t ? (t.exact ? 'exact' : 'near') : 'raw',
            token: t?.token,
          });
        }
      }
      if (n.children) walk(n.children);
    }
  };
  const find = (list: RawNode[]): RawNode | undefined => {
    for (const n of list) {
      if (n.id === opts.root) return n;
      const r = n.children && find(n.children);
      if (r) return r;
    }
  };
  const root = opts.root ? find(raw.children) : undefined;
  walk(root ? [root] : raw.children);
  return out.filter((i) => i.path);
}

/** Сводка значений без токена: самые частые — кандидаты в токены. */
export function rawValues(issues: LintIssue[]): { type: LintType; value: string | number; count: number; props: string[] }[] {
  const m = new Map<string, { type: LintType; value: string | number; count: number; props: Set<string> }>();
  for (const i of issues) {
    if (i.kind !== 'raw') continue;
    const key = `${i.type}|${typeof i.value === 'string' ? i.value.toUpperCase() : i.value}`;
    const e = m.get(key) ?? { type: i.type, value: i.value, count: 0, props: new Set<string>() };
    e.count++;
    e.props.add(i.prop);
    m.set(key, e);
  }
  return [...m.values()].map((e) => ({ ...e, props: [...e.props] })).sort((a, b) => b.count - a.count);
}

/** Операции: привязать найденное к токенам — по узлу одна правка свойства (все места внутри значения сразу). */
export function fixOps(raw: RawPen, issues: LintIssue[], token = (i: LintIssue) => i.token): DesignOp[] {
  const ix = new Map<string, RawNode>();
  const walk = (list: RawNode[]) => {
    for (const n of list) {
      if (n.id) ix.set(n.id, n);
      if (n.children) walk(n.children);
    }
  };
  walk(raw.children);
  const byNode = new Map<string, Record<string, unknown>>();
  for (const i of issues) {
    const t = token(i);
    const n = ix.get(i.path);
    if (!t || !n) continue;
    const props = byNode.get(i.path) ?? {};
    const cur = i.prop in props ? props[i.prop] : structuredClone(n[i.prop]);
    props[i.prop] = setIn(cur, i.at, `$${t}`);
    byNode.set(i.path, props);
  }
  return [...byNode].map(([path, props]) => ({ op: 'set', path, props }));
}

function setIn(v: unknown, at: (string | number)[], to: unknown): unknown {
  if (!at.length) return to;
  const [head, ...rest] = at;
  const c = (Array.isArray(v) ? [...v] : { ...(v as object) }) as Record<string | number, unknown>;
  c[head] = setIn(c[head], rest, to);
  return c;
}
