// Каркас кода из фрейма макета: раскладка .pen почти один в один ложится на flex и CSS. Значения — точные
// (не на глаз по картинке), привязанные к токенам — CSS-переменными (var(--primary)), как их выгружает tokensCss.
// Это заготовка для агента-верстальщика: он переносит её в стек проекта (компоненты, свои классы).
import { qualifyLibrary, themedValue, type Theme } from './document';
import type { PenDocument, PenFile, PenNode } from './types';

export type CodeFormat = 'html' | 'jsx' | 'css';
export interface CodeResult {
  code: string;
  /** CSS для формата css (классы узлов). */
  css?: string;
  /** Токены, на которые ссылается код, — их выгружает design_tokens. */
  tokens: string[];
  /** Картинки заливок (пути из макета) — их выгружает design_assets / копирует агент. */
  images: string[];
  /** Узлов в каркасе и сколько не влезло. */
  nodes: number;
  truncated: number;
}

/** Имя CSS-переменной токена: «ds:text-h1-size» → «--text-h1-size». */
export const cssVar = (token: string) => `--${token.replace(/^[^:]+:/, '').replace(/[^\w-]/g, '-')}`;

/** Узел документа по адресу «id» или «экземпляр/узел». */
export function findNode(doc: PenDocument, path: string): PenNode | null {
  const [head, ...rest] = path.split('/').filter(Boolean);
  const walk = (list: PenNode[] | undefined, id: string): PenNode | null => {
    for (const n of list ?? []) {
      if (n.id === id) return n;
      const r = walk(n.children, id);
      if (r) return r;
    }
    return null;
  };
  let n = walk(doc.children, head);
  for (const seg of rest) n = n ? walk(n.children, seg) : null;
  return n;
}

const px = (v: number) => `${Math.round(v * 100) / 100}px`;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s: string) => esc(s).replace(/"/g, '&quot;');

const WEIGHTS: Record<string, number> = {
  thin: 100,
  light: 300,
  normal: 400,
  regular: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
  black: 900,
};

/** Сгенерировать каркас узла. Узлов — не больше limit (дальше — комментарий). */
export function nodeToCode(root: PenNode, format: CodeFormat = 'html', limit = 400): CodeResult {
  const tokens = new Set<string>();
  const images = new Set<string>();
  let count = 0;
  let truncated = 0;
  const cssRules: string[] = [];
  const classNames = new Map<string, number>();
  const jsx = format === 'jsx';

  /** Значение свойства: привязанное к токену — переменной, иначе как есть. */
  const val = (n: PenNode, prop: string, raw: string): string => {
    const t = n.$.vars?.[prop];
    if (!t) return raw;
    tokens.add(t);
    return `var(${cssVar(t)})`;
  };
  const len = (n: PenNode, prop: string, v: unknown) => val(n, prop, px(Number(v) || 0));

  const color = (p: unknown): string | null => {
    if (typeof p === 'string') return p;
    if (p && typeof p === 'object') {
      const o = p as { type?: string; color?: string; enabled?: boolean; opacity?: number };
      if (o.enabled === false) return null;
      if (o.type === 'color' && o.color) return o.color;
    }
    return null;
  };
  const gradient = (p: unknown): string | null => {
    const o = p as {
      type?: string;
      gradientType?: string;
      rotation?: number;
      colors?: { color: string; position: number }[];
      enabled?: boolean;
    };
    if (!o || o.type !== 'gradient' || o.enabled === false || !o.colors?.length) return null;
    const stops = o.colors.map((c) => `${c.color} ${Math.round(c.position * 100)}%`).join(', ');
    if (o.gradientType === 'radial') return `radial-gradient(circle, ${stops})`;
    if (o.gradientType === 'angular') return `conic-gradient(from ${o.rotation ?? 0}deg, ${stops})`;
    return `linear-gradient(${o.rotation ?? 180}deg, ${stops})`;
  };
  const paints = (f: unknown) => (f == null ? [] : Array.isArray(f) ? f : [f]);

  /** CSS-свойства узла (без детей). */
  function styleOf(n: PenNode, parent: PenNode | null): Record<string, string> {
    const s: Record<string, string> = {};
    const c = n.$;
    const pl = parent ? String(parent.layout ?? (parent.type === 'frame' ? 'horizontal' : 'none')) : 'none';
    const inFlow = parent && pl !== 'none' && n.layoutPosition !== 'absolute';
    // Положение: в свободной раскладке — абсолютно от родителя.
    if (parent && !inFlow) {
      s.position = 'absolute';
      s.left = px(c.x);
      s.top = px(c.y);
    }
    // Размер: число — px; fill_container — растянуть в раскладке родителя; fit_content — по содержимому.
    for (const [prop, axis] of [
      ['width', 'w'],
      ['height', 'h'],
    ] as const) {
      const v = n[prop];
      const isText = n.type === 'text';
      if (typeof v === 'string' && v.startsWith('fill_container')) {
        const main = (pl === 'horizontal' && prop === 'width') || (pl === 'vertical' && prop === 'height');
        if (main) s.flex = '1 1 0';
        else if (inFlow) s['align-self'] = 'stretch';
        else s[prop] = '100%';
      } else if (typeof v === 'string' && v.startsWith('fit_content')) {
        /* по содержимому — размер не задаём */
      } else if (!(isText && (n.textGrowth ?? 'auto') === 'auto') && !(isText && prop === 'height' && n.textGrowth === 'fixed-width')) {
        s[prop] = n.$.vars?.[prop] ? val(n, prop, '') : px(axis === 'w' ? c.w : c.h);
      }
    }
    // Раскладка.
    const layout = n.type === 'frame' ? String(n.layout ?? 'horizontal') : n.type === 'group' ? 'none' : null;
    if (layout && layout !== 'none') {
      s.display = 'flex';
      s['flex-direction'] = layout === 'vertical' ? 'column' : 'row';
      if (n.gap) s.gap = len(n, 'gap', n.gap);
      const j = { center: 'center', end: 'flex-end', space_between: 'space-between', space_around: 'space-around' }[
        String(n.justifyContent ?? '')
      ];
      if (j) s['justify-content'] = j;
      const a = { center: 'center', end: 'flex-end', start: 'flex-start' }[String(n.alignItems ?? 'start')];
      if (a) s['align-items'] = a;
    } else if (n.children?.length) s.position = s.position ?? 'relative';
    if (n.padding != null) {
      if (n.$.vars?.padding) s.padding = val(n, 'padding', '');
      else {
        const p = Array.isArray(n.padding) ? n.padding : [n.padding];
        s.padding = p.map((x) => px(Number(x) || 0)).join(' ');
      }
    }
    // Вид.
    if (n.type !== 'text') {
      const fills = paints(n.fill);
      const solid = fills.map(color).filter(Boolean) as string[];
      const grads = fills.map(gradient).filter(Boolean) as string[];
      const img = fills.find((p) => p && typeof p === 'object' && (p as { type?: string }).type === 'image') as
        { url?: string; mode?: string } | undefined;
      if (solid.length) s.background = fills.length === 1 && n.$.vars?.fill ? val(n, 'fill', solid[0]) : solid[solid.length - 1];
      if (grads.length) s['background-image'] = grads.join(', ');
      if (img?.url) {
        images.add(img.url);
        s['background-image'] = `url("${img.url}")`;
        s['background-size'] = img.mode === 'fit' ? 'contain' : img.mode === 'stretch' ? '100% 100%' : 'cover';
        s['background-position'] = 'center';
      }
    }
    const r = n.cornerRadius;
    if (n.type === 'ellipse') s['border-radius'] = '50%';
    else if (Array.isArray(r)) s['border-radius'] = r.map((x) => px(Number(x) || 0)).join(' ');
    else if (r) s['border-radius'] = len(n, 'cornerRadius', r);
    const stroke = paints(n.stroke).map(color).filter(Boolean)[0];
    if (stroke) {
      const sw = typeof n.strokeWidth === 'number' ? n.strokeWidth : 1;
      const w = n.$.vars?.strokeWidth ? val(n, 'strokeWidth', '') : px(sw);
      const col = n.$.vars?.stroke ? val(n, 'stroke', stroke) : stroke;
      if (n.type === 'line') s['border-top'] = `${w} solid ${col}`;
      else if (n.strokeAlignment === 'outer') s.outline = `${w} solid ${col}`;
      else {
        s.border = `${w} solid ${col}`;
        s['box-sizing'] = 'border-box';
      }
    }
    const fx = n.effect == null ? [] : Array.isArray(n.effect) ? n.effect : [n.effect];
    const shadows: string[] = [];
    for (const e of fx as {
      type?: string;
      shadowType?: string;
      enabled?: boolean;
      color?: string;
      offset?: { x?: number; y?: number };
      blur?: number;
      spread?: number;
      radius?: number;
    }[]) {
      if (e?.enabled === false) continue;
      if (e?.type === 'shadow')
        shadows.push(
          `${e.shadowType === 'inner' ? 'inset ' : ''}${px(e.offset?.x ?? 0)} ${px(e.offset?.y ?? 0)} ${px(e.blur ?? 0)} ${px(e.spread ?? 0)} ${e.color ?? '#00000040'}`,
        );
      if (e?.type === 'blur') s.filter = `blur(${px(e.radius ?? 0)})`;
      if (e?.type === 'background_blur') s['backdrop-filter'] = `blur(${px(e.radius ?? 0)})`;
    }
    if (shadows.length) s['box-shadow'] = shadows.join(', ');
    if (n.opacity != null && n.opacity !== 1) s.opacity = n.$.vars?.opacity ? val(n, 'opacity', '') : String(n.opacity);
    if (n.rotation) s.transform = `rotate(${-Number(n.rotation)}deg)`;
    if (n.flipX || n.flipY) s.transform = `${s.transform ?? ''} scale(${n.flipX ? -1 : 1}, ${n.flipY ? -1 : 1})`.trim();
    if (n.rotation || n.flipX || n.flipY) s['transform-origin'] = n.rotation ? 'top left' : 'center';
    if (n.clip) s.overflow = 'hidden';
    // Текст.
    if (n.type === 'text') {
      const col = paints(n.fill).map(color).filter(Boolean)[0];
      if (col) s.color = n.$.vars?.fill ? val(n, 'fill', col) : col;
      if (n.fontFamily) s['font-family'] = n.$.vars?.fontFamily ? val(n, 'fontFamily', '') : `"${n.fontFamily}"`;
      if (n.fontSize) s['font-size'] = len(n, 'fontSize', n.fontSize);
      if (n.fontWeight != null) {
        const w = WEIGHTS[String(n.fontWeight).toLowerCase()] ?? Number(n.fontWeight);
        s['font-weight'] = n.$.vars?.fontWeight ? val(n, 'fontWeight', '') : String(w || 400);
      }
      if (n.fontStyle === 'italic') s['font-style'] = 'italic';
      if (n.lineHeight) s['line-height'] = n.$.vars?.lineHeight ? val(n, 'lineHeight', '') : String(n.lineHeight);
      if (n.letterSpacing) s['letter-spacing'] = len(n, 'letterSpacing', n.letterSpacing);
      if (n.textAlign && n.textAlign !== 'left') s['text-align'] = String(n.textAlign);
      if ((n.textGrowth ?? 'auto') === 'auto') s['white-space'] = 'nowrap';
      s.margin = '0';
    }
    return s;
  }

  const tagOf = (n: PenNode) => (n.type === 'text' ? 'p' : 'div');
  const styleAttr = (s: Record<string, string>) => {
    const entries = Object.entries(s);
    if (!entries.length) return '';
    if (jsx) {
      const camel = (k: string) => k.replace(/-([a-z])/g, (_, x: string) => x.toUpperCase());
      return ` style={{ ${entries.map(([k, v]) => `${camel(k)}: ${JSON.stringify(v)}`).join(', ')} }}`;
    }
    return ` style="${escAttr(entries.map(([k, v]) => `${k}: ${v}`).join('; '))}"`;
  };
  const className = (n: PenNode) => {
    const base =
      String(n.name ?? n.type)
        .toLowerCase()
        .replace(/[^a-z0-9а-яё]+/gi, '-')
        .replace(/^-|-$/g, '') || n.type;
    const latin = /^[a-z]/.test(base) ? base : `${n.type}-${base}`.replace(/[^a-z0-9-]/g, '') || n.type;
    const k = classNames.get(latin) ?? 0;
    classNames.set(latin, k + 1);
    return k ? `${latin}-${k + 1}` : latin;
  };

  function emit(n: PenNode, parent: PenNode | null, depth: number): string {
    if (n.enabled === false) return '';
    if (count >= limit) {
      truncated++;
      return '';
    }
    count++;
    const pad = '  '.repeat(depth);
    const comp = n.$.component ? `${pad}${jsx ? `{/* компонент «${n.$.component}» */}` : `<!-- компонент «${n.$.component}» -->`}\n` : '';
    const style = styleOf(n, parent);
    let attrs: string;
    if (format === 'css') {
      const cls = className(n);
      cssRules.push(
        `.${cls} {\n${Object.entries(style)
          .map(([k, v]) => `  ${k}: ${v};`)
          .join('\n')}\n}`,
      );
      attrs = ` class="${cls}"`;
    } else attrs = styleAttr(style);
    const label = n.name ? (jsx ? ` data-name=${JSON.stringify(n.name)}` : ` data-name="${escAttr(String(n.name))}"`) : '';
    // Векторы и иконки — SVG как есть.
    if (n.type === 'path' && typeof n.geometry === 'string') {
      const vb = Array.isArray(n.viewBox) ? n.viewBox.join(' ') : `0 0 ${n.$.geomBox?.w ?? n.$.w} ${n.$.geomBox?.h ?? n.$.h}`;
      const fill = paints(n.fill).map(color).filter(Boolean)[0] ?? 'none';
      const stroke = paints(n.stroke).map(color).filter(Boolean)[0];
      return `${comp}${pad}<svg${attrs}${label} viewBox="${vb}" width="${px(n.$.w)}" height="${px(n.$.h)}"><path d="${escAttr(n.geometry)}" fill="${fill}"${stroke ? ` stroke="${stroke}" ${jsx ? 'strokeWidth' : 'stroke-width'}="${typeof n.strokeWidth === 'number' ? n.strokeWidth : 1}"` : ''}${n.fillRule === 'evenodd' ? (jsx ? ' fillRule="evenodd"' : ' fill-rule="evenodd"') : ''} /></svg>\n`;
    }
    if (n.type === 'icon') {
      const name = String(n.icon ?? 'icon');
      return `${comp}${pad}${jsx ? `{/* иконка ${n.library ?? 'lucide'}:${name} */}` : `<!-- иконка ${n.library ?? 'lucide'}:${name} -->`}\n${pad}<span${attrs}${label} />\n`;
    }
    const tag = tagOf(n);
    if (n.type === 'text') {
      const content = String(n.content ?? '');
      const body = jsx
        ? content
            .split('\n')
            .map((l) => esc(l).replace(/[{}]/g, (m) => `{'${m}'}`))
            .join('<br />')
        : esc(content).replace(/\n/g, '<br />');
      return `${comp}${pad}<${tag}${attrs}${label}>${body}</${tag}>\n`;
    }
    const kids = (n.children ?? []).map((k) => emit(k, n, depth + 1)).join('');
    return kids
      ? `${comp}${pad}<${tag}${attrs}${label}>\n${kids}${pad}</${tag}>\n`
      : `${comp}${pad}<${tag}${attrs}${label}${jsx ? ' />' : `></${tag}>`}\n`;
  }

  let code = emit(root, null, 0);
  if (truncated)
    code += jsx
      ? `{/* …ещё ${truncated} узлов — запроси их ветку отдельно */}\n`
      : `<!-- …ещё ${truncated} узлов — запроси их ветку отдельно -->\n`;
  if (jsx) code = code.replace(/ class=/g, ' className=');
  return {
    code,
    css: format === 'css' ? cssRules.join('\n\n') : undefined,
    tokens: [...tokens].sort(),
    images: [...images],
    nodes: count,
    truncated,
  };
}

// ——— Токены для кода: CSS-переменные, тема Tailwind, JSON ———

export interface TokenSet {
  /** Имя → значение в теме по умолчанию. */
  base: Record<string, { type: string; value: unknown }>;
  /** Значения по темам: «mode=dark» → имя → значение. */
  themed: Record<string, Record<string, unknown>>;
}

const cssValue = (type: string, v: unknown) => (type === 'number' ? (typeof v === 'number' ? px(v) : String(v)) : String(v));

/** :root с переменными и блоки для тем: [data-mode="dark"] { … }. */
export function tokensCss(t: TokenSet): string {
  const lines = [':root {', ...Object.entries(t.base).map(([k, x]) => `  ${cssVar(k)}: ${cssValue(x.type, x.value)};`), '}'];
  for (const [theme, vars] of Object.entries(t.themed)) {
    const [axis, value] = theme.split('=');
    lines.push(
      '',
      `[data-${axis.replace(/^[^:]+:/, '')}="${value}"] {`,
      ...Object.entries(vars).map(([k, v]) => `  ${cssVar(k)}: ${cssValue(t.base[k]?.type ?? 'string', v)};`),
      '}',
    );
  }
  return `/* Токены дизайн-системы — выгружены из макета PurpleFlow. Не правьте вручную: меняйте в «Системе». */\n${lines.join('\n')}\n`;
}

/** Тема Tailwind (theme.extend) на CSS-переменных: цвета, отступы, скругления, кегли. */
export function tokensTailwind(t: TokenSet): string {
  const groups: Record<string, Record<string, string>> = { colors: {}, spacing: {}, borderRadius: {}, fontSize: {}, fontFamily: {} };
  for (const [k, x] of Object.entries(t.base)) {
    const name = k.replace(/^[^:]+:/, '');
    const ref = `var(${cssVar(k)})`;
    if (x.type === 'color') groups.colors[name] = ref;
    else if (x.type === 'number') {
      if (/radius|corner|round/i.test(name)) groups.borderRadius[name.replace(/^radius-?/i, '') || name] = ref;
      else if (/font|text|size/i.test(name) && !/space|gap|pad/i.test(name))
        groups.fontSize[name.replace(/^(font|text)-?/i, '') || name] = ref;
      else groups.spacing[name.replace(/^(space|spacing|gap)-?/i, '') || name] = ref;
    } else if (/family|font/i.test(name)) groups.fontFamily[name.replace(/^font-?(family)?-?/i, '') || name] = ref;
  }
  const body = Object.entries(groups)
    .filter(([, g]) => Object.keys(g).length)
    .map(([g, m]) => `      ${g}: ${JSON.stringify(m, null, 2).replace(/\n/g, '\n      ')},`)
    .join('\n');
  return `// Тема Tailwind из дизайн-системы PurpleFlow — значения в tokens.css (CSS-переменные). Не правьте вручную.\n/** @type {import('tailwindcss').Config['theme']} */\nmodule.exports = {\n  extend: {\n${body}\n  },\n};\n`;
}

/** JSON в духе W3C Design Tokens: { имя: { $type, $value } } и темы. */
export function tokensJson(t: TokenSet): string {
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(t.base))
    out[k.replace(/^[^:]+:/, '')] = { $type: x.type === 'number' ? 'dimension' : x.type, $value: x.value };
  if (Object.keys(t.themed).length) out.$themes = t.themed;
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** Токены макета и его библиотек: значения по умолчанию и отличия по темам. */
export function tokenSet(raw: PenFile, imports?: Record<string, PenFile>): TokenSet {
  const base: TokenSet['base'] = {};
  const themed: TokenSet['themed'] = {};
  const add = (vars: Record<string, unknown>, themes: Record<string, string[]>) => {
    const defaults: Theme = {};
    for (const [axis, l] of Object.entries(themes)) if (l?.length) defaults[axis] = l[0];
    for (const [name, v] of Object.entries(vars)) {
      const o = v && typeof v === 'object' && 'value' in v ? (v as { type?: string; value: unknown }) : { value: v };
      const list = Array.isArray(o.value) ? (o.value as unknown[]) : null;
      const value = list ? themedValue(list, defaults) : o.value;
      base[name] = { type: o.type ?? (typeof value === 'number' ? 'number' : 'string'), value };
      if (!list) continue;
      for (const [axis, values] of Object.entries(themes))
        for (const tv of values.slice(1)) {
          const x = themedValue(list, { ...defaults, [axis]: tv });
          if (JSON.stringify(x) !== JSON.stringify(value)) (themed[`${axis}=${tv}`] ??= {})[name] = x;
        }
    }
  };
  for (const [alias, lib] of Object.entries(imports ?? {})) {
    const q = qualifyLibrary(alias, lib);
    const typed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(q.vars)) {
      const src = (lib.variables ?? {})[k.slice(alias.length + 1)] as { type?: string } | undefined;
      typed[k] = { type: src?.type, value: v };
    }
    add(typed, q.themes);
  }
  add((raw.variables ?? {}) as Record<string, unknown>, (raw.themes ?? {}) as Record<string, string[]>);
  return { base, themed };
}
