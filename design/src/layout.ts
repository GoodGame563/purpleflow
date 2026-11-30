// Упрощённый flexbox: layout horizontal (по умолчанию у frame) / vertical / none,
// размеры: число | fill_container[(N)] | fit_content[(N)], gap, padding, align/justify.
import { normWeight } from './document';
import { pathBounds } from './geometry';
import type { TextMeasurer } from './host';
import type { Computed, PenDocument, PenNode, Shadow, SizeSpec } from './types';

type Pad = [number, number, number, number];

// ---------- разбор свойств ----------

export function parseSize(v: unknown): SizeSpec {
  if (typeof v === 'number') return { kind: 'fixed', value: v };
  if (typeof v === 'string') {
    const m = /^(fill_container|fit_content)(?:\((-?[\d.]+)\))?$/.exec(v.trim());
    if (m) return { kind: m[1] === 'fill_container' ? 'fill' : 'fit', fallback: m[2] != null ? Number(m[2]) : undefined };
    const n = parseFloat(v);
    if (Number.isFinite(n)) return { kind: 'fixed', value: n };
  }
  return { kind: 'fit' };
}

function num(v: unknown, d = 0): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : d;
}

export function parsePad(p: unknown): Pad {
  if (p == null) return [0, 0, 0, 0];
  if (!Array.isArray(p)) {
    const v = num(p);
    return [v, v, v, v];
  }
  const a = p.map((x) => num(x));
  switch (a.length) {
    case 0:
      return [0, 0, 0, 0];
    case 1:
      return [a[0], a[0], a[0], a[0]];
    case 2:
      return [a[0], a[1], a[0], a[1]];
    case 3:
      return [a[0], a[1], a[2], a[1]];
    default:
      return [a[0], a[1], a[2], a[3]];
  }
}

const fixedOr = (s: SizeSpec, d: number): number => (s.kind === 'fixed' ? s.value : (s.fallback ?? d));

// ---------- измерение текста ----------

// измеритель текущей раскладки (передаётся в layoutDocument)
let measurer: TextMeasurer;
const measure = (c: Computed, s: string): number => measurer.width(c.font!, c.ls!, s);

// габариты геометрии path: одинаковые строки встречаются часто (иконки в инстансах)
const boundsCache = new Map<string, ReturnType<typeof pathBounds>>();
function geomBox(d: string) {
  let b = boundsCache.get(d);
  if (!b) {
    b = pathBounds(d);
    boundsCache.set(d, b);
  }
  return b;
}

function wrapText(c: Computed, text: string, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    if (para === '') {
      out.push('');
      continue;
    }
    const tokens = para.split(/(\s+)/).filter(Boolean);
    let line = '';
    for (const tok of tokens) {
      const isSpace = /^\s+$/.test(tok);
      const test = line + tok;
      if (measure(c, test) <= maxW + 0.5 || (line === '' && isSpace)) {
        line = test;
        continue;
      }
      if (isSpace) {
        out.push(line.trimEnd());
        line = '';
        continue;
      }
      if (line.trim() !== '') out.push(line.trimEnd());
      // слово длиннее строки — рубим по символам
      if (measure(c, tok) > maxW) {
        let chunk = '';
        for (const ch of tok) {
          if (chunk && measure(c, chunk + ch) > maxW) {
            out.push(chunk);
            chunk = '';
          }
          chunk += ch;
        }
        line = chunk;
      } else line = tok;
    }
    out.push(line.trimEnd());
  }
  return out;
}

// ---------- подготовка узлов ----------

function prepNode(n: PenNode): void {
  const c = n.$;
  c.sw = parseSize(n.width);
  c.sh = parseSize(n.height);
  c.pad = parsePad(n.padding);
  c.x = c.y = c.w = c.h = 0;
  c.layoutKey = undefined;
  c.path = undefined;
  if (n.type === 'text' || n.type === 'note') {
    const fs = num(n.fontSize, n.type === 'note' ? 14 : 14);
    const lhRaw = n.lineHeight == null ? 1.2 : num(n.lineHeight, 1.2);
    c.fs = fs;
    c.lh = lhRaw > 4 ? lhRaw : fs * lhRaw; // множитель или px
    c.ls = num(n.letterSpacing, 0);
    const italic = n.fontStyle === 'italic' ? 'italic ' : '';
    c.font = `${italic}${normWeight(n.fontWeight)} ${fs}px "${n.fontFamily || 'Inter'}", "Fira Sans", sans-serif`;
  }
  if (n.type === 'path' && n.geometry && !n.viewBox) c.geomBox = geomBox(n.geometry);
  if (n.children) for (const ch of n.children) prepNode(ch);
}

// ---------- раскладка ----------

const inFlow = (k: PenNode) => k.enabled !== false && k.layoutPosition !== 'absolute';

function layoutNode(n: PenNode, aw: number | null, ah: number | null): void {
  const c = n.$;
  const key = `${aw}|${ah}`;
  if (c.layoutKey === key) return;
  c.layoutKey = key;
  layoutInner(n, aw, ah);
  outerBox(n);
}

/** Поворот как в Figma: вокруг точки (x, y), положительный угол — против часовой стрелки. */
function outerBox(n: PenNode): void {
  const c = n.$;
  const rot = n.rotation ?? 0;
  if (Math.abs(rot) < 0.01) {
    c.ox = c.oy = 0;
    c.ow = c.w;
    c.oh = c.h;
    return;
  }
  const a = (-rot * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [
    [0, 0],
    [c.w, 0],
    [0, c.h],
    [c.w, c.h],
  ]) {
    xs.push(x * cos - y * sin);
    ys.push(x * sin + y * cos);
  }
  c.ox = Math.min(...xs);
  c.oy = Math.min(...ys);
  c.ow = Math.max(...xs) - c.ox;
  c.oh = Math.max(...ys) - c.oy;
}

function layoutInner(n: PenNode, aw: number | null, ah: number | null): void {
  const c = n.$;
  switch (n.type) {
    case 'frame':
      layoutFrame(n, aw, ah);
      break;
    case 'group':
      layoutGroup(n, aw, ah);
      break;
    case 'text':
      layoutText(n, aw, ah);
      break;
    case 'note': {
      c.w = aw ?? fixedOr(c.sw, 240);
      c.h = ah ?? fixedOr(c.sh, 160);
      c.lines = wrapText(c, String(n.content ?? ''), c.w - 24);
      c.lineW = c.lines.map((l) => measure(c, l));
      break;
    }
    case 'icon':
      c.w = aw ?? fixedOr(c.sw, 24);
      c.h = ah ?? fixedOr(c.sh, 24);
      break;
    default:
      c.w = aw ?? fixedOr(c.sw, 0);
      c.h = ah ?? fixedOr(c.sh, 0);
  }
}

function layoutText(n: PenNode, aw: number | null, ah: number | null): void {
  const c = n.$;
  const text = n.content == null ? '' : String(n.content);
  const fixedW = n.textGrowth === 'fixed-width' || n.textGrowth === 'fixed-width-height';
  let W: number | null = aw;
  if (W == null && fixedW) W = c.sw.kind === 'fixed' ? c.sw.value : (c.sw.fallback ?? null);
  const lines = W != null ? wrapText(c, text, W) : text.split('\n');
  const lineW = lines.map((l) => measure(c, l));
  c.lines = lines;
  c.lineW = lineW;
  const { asc, desc } = measurer.metrics(c.font!);
  c.base = (c.lh! - (asc + desc)) / 2 + asc;
  c.w = W ?? Math.max(0, ...lineW);
  const contentH = lines.length * c.lh!;
  if (ah != null) c.h = ah;
  else if (n.textGrowth === 'fixed-width-height') c.h = fixedOr(c.sh, contentH);
  else c.h = contentH;
}

function layoutGroup(n: PenNode, aw: number | null, ah: number | null): void {
  const c = n.$;
  let maxX = 0;
  let maxY = 0;
  for (const k of n.children ?? []) {
    if (k.enabled === false) continue;
    layoutNode(k, null, null);
    k.$.x = num(k.x);
    k.$.y = num(k.y);
    maxX = Math.max(maxX, k.$.x + k.$.ox + k.$.ow);
    maxY = Math.max(maxY, k.$.y + k.$.oy + k.$.oh);
  }
  c.w = aw ?? (c.sw.kind === 'fixed' ? c.sw.value : maxX);
  c.h = ah ?? (c.sh.kind === 'fixed' ? c.sh.value : maxY);
}

function layoutFrame(n: PenNode, aw: number | null, ah: number | null): void {
  const c = n.$;
  const [pt, pr, pb, pl] = c.pad;
  const resolveOwn = (a: number | null, s: SizeSpec): number | null =>
    a ?? (s.kind === 'fixed' ? s.value : s.kind === 'fill' && s.fallback != null ? s.fallback : null);
  let W = resolveOwn(aw, c.sw);
  let H = resolveOwn(ah, c.sh);
  const kids = (n.children ?? []).filter((k) => k.enabled !== false);

  const placeAbsolute = (k: PenNode) => {
    const iw = W != null ? W - pl - pr : null;
    const ih = H != null ? H - pt - pb : null;
    layoutNode(k, k.$.sw.kind === 'fill' ? iw : null, k.$.sh.kind === 'fill' ? ih : null);
    k.$.x = num(k.x);
    k.$.y = num(k.y);
  };

  if (n.layout === 'none') {
    let maxX = 0;
    let maxY = 0;
    for (const k of kids) {
      placeAbsolute(k);
      maxX = Math.max(maxX, k.$.x + k.$.ox + k.$.ow);
      maxY = Math.max(maxY, k.$.y + k.$.oy + k.$.oh);
    }
    c.w = W ?? maxX;
    c.h = H ?? maxY;
    return;
  }

  const isH = n.layout !== 'vertical';
  const flow = kids.filter(inFlow);
  const gap = num(n.gap);
  const mainSpec = (k: PenNode) => (isH ? k.$.sw : k.$.sh);
  const crossSpec = (k: PenNode) => (isH ? k.$.sh : k.$.sw);
  const lay = (k: PenNode, main: number | null, cross: number | null) => (isH ? layoutNode(k, main, cross) : layoutNode(k, cross, main));
  // в потоке элемент занимает свой габарит с учётом поворота
  const mainOf = (k: PenNode) => (isH ? k.$.ow : k.$.oh);
  const crossOf = (k: PenNode) => (isH ? k.$.oh : k.$.ow);

  const padMain = isH ? pl + pr : pt + pb;
  const padCross = isH ? pt + pb : pl + pr;
  const ownMain = isH ? W : H;
  const ownCross = isH ? H : W;
  const innerMain = ownMain != null ? ownMain - padMain : null;
  let innerCross = ownCross != null ? ownCross - padCross : null;
  const gaps = gap * Math.max(0, flow.length - 1);

  // 1) элементы с фиксированным/контентным размером по главной оси
  const fills: PenNode[] = [];
  const assignedMain = new Map<PenNode, number>();
  let used = 0;
  for (const k of flow) {
    if (mainSpec(k).kind === 'fill' && innerMain != null) {
      fills.push(k);
      continue;
    }
    lay(k, null, crossSpec(k).kind === 'fill' && innerCross != null ? innerCross : null);
    used += mainOf(k);
  }
  // 2) fill_container делят остаток поровну
  if (fills.length) {
    const each = Math.max(0, (innerMain! - used - gaps) / fills.length);
    for (const k of fills) {
      assignedMain.set(k, each);
      lay(k, each, crossSpec(k).kind === 'fill' && innerCross != null ? innerCross : null);
    }
  }
  // 3) поперечный размер по контенту, затем растягиваем fill-элементы
  if (innerCross == null) {
    innerCross = 0;
    for (const k of flow) innerCross = Math.max(innerCross, crossOf(k));
    for (const k of flow) if (crossSpec(k).kind === 'fill') lay(k, assignedMain.get(k) ?? null, innerCross);
  }

  let total = gaps;
  for (const k of flow) total += mainOf(k);
  const mainSize = innerMain ?? total;
  if (isH) {
    W = W ?? mainSize + padMain;
    H = H ?? innerCross + padCross;
  } else {
    H = H ?? mainSize + padMain;
    W = W ?? innerCross + padCross;
  }
  c.w = W;
  c.h = H;

  // 4) позиционирование
  const free = mainSize - total;
  let offset = 0;
  let extra = 0;
  switch (n.justifyContent) {
    case 'center':
      offset = free / 2;
      break;
    case 'end':
      offset = free;
      break;
    case 'space_between':
      extra = flow.length > 1 ? free / (flow.length - 1) : 0;
      break;
    case 'space_around':
      extra = flow.length ? free / flow.length : 0;
      offset = extra / 2;
      break;
    case 'space_evenly':
      extra = free / (flow.length + 1);
      offset = extra;
      break;
  }
  let cursor = (isH ? pl : pt) + offset;
  const crossStart = isH ? pt : pl;
  for (const k of flow) {
    const room = innerCross - crossOf(k);
    const crossPos = crossStart + (n.alignItems === 'center' ? room / 2 : n.alignItems === 'end' ? room : 0);
    // (x, y) — точка поворота, поэтому вычитаем смещение габарита
    if (isH) {
      k.$.x = cursor - k.$.ox;
      k.$.y = crossPos - k.$.oy;
    } else {
      k.$.x = crossPos - k.$.ox;
      k.$.y = cursor - k.$.oy;
    }
    cursor += mainOf(k) + gap + extra;
  }
  for (const k of kids) if (!inFlow(k)) placeAbsolute(k);
}

// ---------- абсолютные координаты и границы ----------

function effectMargin(n: PenNode): number {
  const e = n.effect;
  if (!e) return 0;
  let m = 0;
  for (const s of (Array.isArray(e) ? e : [e]) as Shadow[]) {
    if (s.enabled === false || s.shadowType === 'inner') continue;
    m = Math.max(m, num(s.blur) * 1.5 + Math.abs(num(s.offset?.x)) + Math.abs(num(s.offset?.y)) + num(s.spread));
  }
  return m;
}

function finalize(n: PenNode, px: number, py: number): void {
  const c = n.$;
  c.ax = px + c.x;
  c.ay = py + c.y;
  const m = effectMargin(n) + (n.stroke ? 4 : 0);
  const bb: [number, number, number, number] = [c.ax + c.ox - m, c.ay + c.oy - m, c.ax + c.ox + c.ow + m, c.ay + c.oy + c.oh + m];
  for (const k of n.children ?? []) {
    if (k.enabled === false) continue;
    finalize(k, c.ax, c.ay);
    if (!n.clip) {
      const b = k.$.bb;
      if (b[0] < bb[0]) bb[0] = b[0];
      if (b[1] < bb[1]) bb[1] = b[1];
      if (b[2] > bb[2]) bb[2] = b[2];
      if (b[3] > bb[3]) bb[3] = b[3];
    }
  }
  c.bb = bb;
}

export interface LayoutOptions {
  measurer: TextMeasurer;
}

/** Раскладывает все узлы документа: размеры, позиции, абсолютные координаты и границы поддеревьев. */
export function layoutDocument(doc: PenDocument, opts: LayoutOptions): void {
  measurer = opts.measurer;
  for (const n of doc.children) {
    // Взятый из прошлого документа фрейм уже разложен.
    if (doc.fresh && !doc.fresh.has(n)) continue;
    prepNode(n);
    layoutNode(n, null, null);
    n.$.x = num(n.x);
    n.$.y = num(n.y);
    finalize(n, 0, 0);
  }
}
