// Дизайн-система макета: переменные .pen как токены (цвета, числа, шрифты), темы, стили текста.
// Всё — над исходником (как в файле): правки — операциями, одной пачкой, отмена — одним ⌘Z.
import type { DesignOp, RawNode, RawPen } from '@purpleflow/design';

export type TokenType = 'color' | 'number' | 'string' | 'boolean';
export interface Token {
  name: string;
  type: TokenType;
  /** Как в файле: значение или варианты по темам [{ value, theme }]. */
  value: unknown;
}
export type Themed = { value: unknown; theme?: Record<string, string> }[];

/**
 * Переменные макета — по типу; тип без явного указания угадывается по значению.
 * alias — токены библиотеки глазами макета: имя «ds:имя», как на него ссылаются («$ds:имя»).
 */
export function tokensOf(raw: RawPen | null, alias?: string): Token[] {
  const out: Token[] = [];
  for (const [name, v] of Object.entries(raw?.variables ?? {})) {
    const o = v && typeof v === 'object' && 'value' in v ? (v as { type?: string; value: unknown }) : { value: v };
    out.push({ name: alias ? `${alias}:${name}` : name, type: (o.type as TokenType) ?? guessType(o.value), value: o.value });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
}

function guessType(v: unknown): TokenType {
  const x = Array.isArray(v) ? (v[0] as { value?: unknown })?.value : v;
  if (typeof x === 'number') return 'number';
  if (typeof x === 'boolean') return 'boolean';
  return typeof x === 'string' && /^#[0-9a-f]{3,8}$/i.test(x) ? 'color' : 'string';
}

/** Значение токена в теме (без темы — первое): для образца и для отвязки. */
export function tokenValue(t: Token, theme: Record<string, string> = {}): unknown {
  if (!Array.isArray(t.value)) return t.value;
  const list = t.value as Themed;
  const hit = list.find((e) => e.theme && Object.entries(e.theme).every(([k, v]) => theme[k] === v));
  return (hit ?? list.find((e) => !e.theme) ?? list[0])?.value;
}

/** Значение токена для одного значения оси темы — для редактирования по колонкам «светлая / тёмная». */
export function valueForTheme(t: Token, axis: string | null, themeValue: string | null): unknown {
  if (!axis || !themeValue || !Array.isArray(t.value)) return tokenValue(t);
  return tokenValue(t, { [axis]: themeValue });
}

/** Новое значение токена для темы: обычное значение становится вариантами, когда темы расходятся. */
export function withThemeValue(t: Token, axis: string | null, themeValues: string[], themeValue: string | null, v: unknown): unknown {
  if (!axis || !themeValue) return v;
  const cur = themeValues.map((tv) => ({ value: valueForTheme(t, axis, tv), theme: { [axis]: tv } }));
  const next = cur.map((e) => (e.theme[axis] === themeValue ? { ...e, value: v } : e));
  // Все темы снова совпали — храним одним значением.
  return next.every((e) => JSON.stringify(e.value) === JSON.stringify(next[0].value)) ? next[0].value : next;
}

/** Что можно привязать к свойству узла: тип токена по свойству. */
export function typeForProp(prop: string): TokenType {
  if (prop === 'fill' || prop === 'stroke' || prop === 'color') return 'color';
  if (prop === 'fontFamily' || prop === 'fontWeight' || prop === 'content') return 'string';
  return 'number';
}

const hasRef = (v: unknown, ref: string): boolean =>
  v === ref ||
  (Array.isArray(v) ? v.some((x) => hasRef(x, ref)) : !!v && typeof v === 'object' && Object.values(v).some((x) => hasRef(x, ref)));
const swap = (v: unknown, ref: string, to: unknown): unknown =>
  v === ref
    ? to
    : Array.isArray(v)
      ? v.map((x) => swap(x, ref, to))
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x, ref, to)]))
        : v;

/** Где используется токен: узел (id или «экземпляр/узел») и свойства. */
function refsTo(raw: RawPen, name: string): { path: string; props: string[] }[] {
  const ref = `$${name}`;
  const out: { path: string; props: string[] }[] = [];
  const walk = (list: RawNode[]) => {
    for (const n of list) {
      const props = Object.keys(n).filter((k) => k !== 'children' && k !== 'descendants' && hasRef(n[k], ref));
      if (props.length && n.id) out.push({ path: n.id, props });
      const d = n.descendants as Record<string, Record<string, unknown>> | undefined;
      for (const [sub, ov] of Object.entries(d ?? {})) {
        const p = Object.keys(ov).filter((k) => k !== 'children' && hasRef(ov[k], ref));
        if (p.length && n.id) out.push({ path: `${n.id}/${sub}`, props: p });
      }
      if (n.children) walk(n.children);
    }
  };
  walk(raw.children);
  return out;
}

/** Сколько раз токен использован — у каждого токена макета. */
export function usages(raw: RawPen | null): Map<string, number> {
  const m = new Map<string, number>();
  const count = (v: unknown) => {
    if (typeof v === 'string') {
      if (v.length > 1 && v[0] === '$') m.set(v.slice(1), (m.get(v.slice(1)) ?? 0) + 1);
    } else if (Array.isArray(v)) v.forEach(count);
    else if (v && typeof v === 'object') Object.values(v).forEach(count);
  };
  const walk = (list: RawNode[]) => {
    for (const n of list) {
      for (const [k, v] of Object.entries(n)) if (k !== 'children') count(v);
      if (n.children) walk(n.children);
    }
  };
  walk(raw?.children ?? []);
  return m;
}

/** Операции: все ссылки на токен name — на to (новое имя «$…» или само значение). */
function rewriteRefs(raw: RawPen, name: string, to: unknown): DesignOp[] {
  const ref = `$${name}`;
  const ix = new Map<string, RawNode>();
  const walk = (list: RawNode[]) => {
    for (const n of list) {
      if (n.id) ix.set(n.id, n);
      if (n.children) walk(n.children);
    }
  };
  walk(raw.children);
  return refsTo(raw, name).map(({ path, props }) => {
    const [head, ...sub] = path.split('/');
    const node = ix.get(head)!;
    const src = sub.length ? (node.descendants as Record<string, Record<string, unknown>>)[sub.join('/')] : node;
    return { op: 'set', path, props: Object.fromEntries(props.map((p) => [p, swap(src[p], ref, to)])) };
  });
}

/** Переименовать токен: новая переменная, ссылки на неё, старая — прочь. */
export function renameToken(raw: RawPen, t: Token, to: string): DesignOp[] {
  return [
    { op: 'var', name: to, value: { type: t.type, value: t.value } },
    ...rewriteRefs(raw, t.name, `$${to}`),
    { op: 'var', name: t.name, value: null },
  ];
}

/** Удалить токен: там, где он стоял, остаётся его значение (по умолчанию) — макет не меняется. */
export function deleteToken(raw: RawPen, t: Token): DesignOp[] {
  return [...rewriteRefs(raw, t.name, tokenValue(t)), { op: 'var', name: t.name, value: null }];
}

/** Свободное имя: base, base-2, base-3… */
export function freeName(raw: RawPen | null, base: string): string {
  const taken = new Set(Object.keys(raw?.variables ?? {}));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** Имя токена: латиница, цифры, «-», «_», «.»; без «$» и пробелов. */
export const cleanName = (s: string) =>
  s
    .trim()
    .replace(/^\$+/, '')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_.-]/gu, '');

// ——— Стили текста: группа токенов «text-<имя>-<часть>» ———

export const TEXT_PARTS = [
  { part: 'family', prop: 'fontFamily', type: 'string' },
  { part: 'size', prop: 'fontSize', type: 'number' },
  { part: 'weight', prop: 'fontWeight', type: 'string' },
  { part: 'line', prop: 'lineHeight', type: 'number' },
  { part: 'tracking', prop: 'letterSpacing', type: 'number' },
] as const;

export interface TextStyle {
  name: string;
  /** Свойство текста → имя токена. */
  props: Record<string, string>;
}

/** «ds:text-h1-size» → псевдоним «ds:» и имя стиля «h1». */
const STYLE_RE = /^((?:[^:]+:)?)text-(.+)-size$/;

/** Стили текста: у каждого есть хотя бы кегль («text-<имя>-size»); у стиля библиотеки имя — «ds:h1». */
export function textStyles(tokens: Token[]): TextStyle[] {
  const names = new Set(tokens.map((t) => t.name));
  const out: TextStyle[] = [];
  for (const t of tokens) {
    const m = STYLE_RE.exec(t.name);
    if (!m) continue;
    const props: Record<string, string> = {};
    for (const p of TEXT_PARTS) {
      const token = `${m[1]}text-${m[2]}-${p.part}`;
      if (names.has(token)) props[p.prop] = token;
    }
    out.push({ name: `${m[1]}${m[2]}`, props });
  }
  return out;
}

/** Стиль, к которому привязан текст (по кеглю). */
export const styleOfVars = (vars: Record<string, string> | undefined): string | null => {
  const m = STYLE_RE.exec(vars?.fontSize ?? '');
  return m ? `${m[1]}${m[2]}` : null;
};

/**
 * Новый стиль текста из значений узла: токены частей (в файле системы) и привязка узла к ним (в макете).
 * alias — стиль в общей системе: узел ссылается на «$ds:text-…».
 */
export function styleFromText(
  path: string,
  name: string,
  node: Record<string, unknown>,
  alias?: string,
): { vars: DesignOp[]; bind: DesignOp[] } {
  const vars: DesignOp[] = [];
  const props: Record<string, unknown> = {};
  for (const p of TEXT_PARTS) {
    const v = node[p.prop];
    if (v === undefined || v === null || v === '') continue;
    const token = `text-${name}-${p.part}`;
    vars.push({ op: 'var', name: token, value: { type: p.type, value: p.type === 'string' ? String(v) : Number(v) } });
    props[p.prop] = `$${alias ? `${alias}:` : ''}${token}`;
  }
  if (!('fontSize' in props)) return { vars: [], bind: [] };
  return { vars, bind: [{ op: 'set', path, props }] };
}

/** Ссылки на токен в файле (ref — как на него ссылаются: «primary» или «ds:primary») — на to. */
export function retarget(raw: RawPen, ref: string, to: unknown): DesignOp[] {
  return rewriteRefs(raw, ref, to);
}

/**
 * Перенести токены и темы макета в общую систему: в системе — недостающие токены и оси тем, в макете —
 * ссылки «$имя» → «$ds:имя», тема фрейма «mode» → «ds:mode», свои токены и темы — прочь. Токен с тем же
 * именем, но другим значением остаётся в макете (kept): человек решит сам.
 */
export function extractToLibrary(
  mock: RawPen,
  lib: RawPen | null,
  alias: string,
): { libOps: DesignOp[]; mockOps: DesignOp[]; kept: string[] } {
  const libOps: DesignOp[] = [];
  const mockOps: DesignOp[] = [];
  const kept: string[] = [];
  const libVars = (lib?.variables ?? {}) as Record<string, { type?: string; value: unknown }>;
  for (const t of tokensOf(mock)) {
    const have = libVars[t.name];
    if (have && JSON.stringify(have.value) !== JSON.stringify(t.value)) {
      kept.push(t.name);
      continue;
    }
    if (!have) libOps.push({ op: 'var', name: t.name, value: { type: t.type, value: t.value } });
    mockOps.push(...rewriteRefs(mock, t.name, `$${alias}:${t.name}`), { op: 'var', name: t.name, value: null });
  }
  const themes = (mock.themes ?? {}) as Record<string, string[]>;
  const axes = Object.keys(themes);
  if (axes.length) {
    const libThemes = { ...((lib?.themes ?? {}) as Record<string, string[]>) };
    for (const a of axes) libThemes[a] ??= themes[a];
    libOps.push({ op: 'themes', value: libThemes });
    // Тема фреймов — по оси библиотеки.
    const walk = (list: RawNode[]) => {
      for (const n of list) {
        const th = n.theme as Record<string, string> | undefined;
        if (th && n.id && axes.some((a) => a in th))
          mockOps.push({
            op: 'set',
            path: n.id,
            props: { theme: Object.fromEntries(Object.entries(th).map(([k, v]) => [axes.includes(k) ? `${alias}:${k}` : k, v])) },
          });
        if (n.children) walk(n.children);
      }
    };
    walk(mock.children);
    mockOps.push({ op: 'themes', value: null });
  }
  return { libOps, mockOps, kept };
}

/** Привязать текст к стилю: свойства, которые в стиле есть, — на его токены. */
export const applyStyle = (style: TextStyle): Record<string, unknown> =>
  Object.fromEntries(Object.entries(style.props).map(([prop, token]) => [prop, `$${token}`]));
