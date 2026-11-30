// Вставка из других редакторов: что Pen и Figma кладут в буфер обмена (text/html) — в узлы .pen.
//  • Pen: <span data-pen-node-clipboard="base64(JSON)"> — внутри уже узлы .pen (инстансы раскрыты) и переменные.
//  • Figma: <span data-buffer="<!--(figma)base64(/figma)-->"> — архив fig-kiwi: схема kiwi и сообщение с nodeChanges,
//    сжатые deflate или zstd. Плоский список узлов собирается в дерево и переводится в типы .pen.
// Без DOM: разбор регулярными выражениями — модуль работает и в main, и в тестах.
import { compileSchema, decodeBinarySchema } from 'kiwi-schema';
import { inflateSync } from 'fflate';
import { decompress as unzstd } from 'fzstd';
import type { RawNode } from './ops';

export interface ClipboardImport {
  source: 'pen' | 'figma';
  nodes: RawNode[];
  /** Переменные .pen, на которые ссылаются узлы (только у Pen). */
  variables?: Record<string, unknown>;
  /** Чего не перенесли — для подсказки человеку. */
  skipped: string[];
}

/** Узлы из HTML буфера обмена; null — там не Pen и не Figma. */
export function nodesFromClipboard(html: string): ClipboardImport | null {
  if (!html) return null;
  const pen = /data-pen-node-clipboard\s*=\s*["']([A-Za-z0-9+/=\s]+)["']/.exec(html);
  if (pen) return fromPen(pen[1]);
  const fig = /\(figma\)([A-Za-z0-9+/=\s]+)\(\/figma\)/.exec(html);
  if (fig) return figmaToPen(base64(fig[1]));
  return null;
}

function base64(s: string): Uint8Array {
  return Uint8Array.from(atob(s.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
}

function fromPen(b64: string): ClipboardImport | null {
  const data = JSON.parse(new TextDecoder().decode(base64(b64))) as {
    remoteData?: { nodes?: RawNode[]; variables?: Record<string, unknown> };
  };
  const nodes = data.remoteData?.nodes;
  if (!Array.isArray(nodes) || !nodes.length) return null;
  const variables = data.remoteData?.variables;
  return { source: 'pen', nodes, variables: variables && Object.keys(variables).length ? variables : undefined, skipped: [] };
}

// ———————————————————————— Figma ————————————————————————

type Guid = { sessionID: number; localID: number };
type Color = { r: number; g: number; b: number; a: number };
type Paint = {
  type?: string;
  color?: Color;
  opacity?: number;
  visible?: boolean;
  stops?: { color: Color; position: number }[];
  transform?: Matrix;
};
type Matrix = { m00: number; m01: number; m02: number; m10: number; m11: number; m12: number };
type Effect = { type?: string; color?: Color; offset?: { x: number; y: number }; radius?: number; spread?: number; visible?: boolean };
/** Узел из nodeChanges — только поля, которые переносим. */
type FigProps = {
  guid?: Guid;
  parentIndex?: { guid: Guid; position: string };
  type?: string;
  name?: string;
  visible?: boolean;
  opacity?: number;
  size?: { x: number; y: number };
  transform?: Matrix;
  overrideKey?: Guid;
  fillPaints?: Paint[];
  strokePaints?: Paint[];
  strokeWeight?: number;
  strokeAlign?: string;
  borderStrokeWeightsIndependent?: boolean;
  borderTopWeight?: number;
  borderRightWeight?: number;
  borderBottomWeight?: number;
  borderLeftWeight?: number;
  effects?: Effect[];
  cornerRadius?: number;
  rectangleTopLeftCornerRadius?: number;
  rectangleTopRightCornerRadius?: number;
  rectangleBottomRightCornerRadius?: number;
  rectangleBottomLeftCornerRadius?: number;
  frameMaskDisabled?: boolean;
  resizeToFit?: boolean;
  mask?: boolean;
  stackMode?: string;
  stackSpacing?: number;
  stackVerticalPadding?: number;
  stackPaddingRight?: number;
  stackPaddingBottom?: number;
  stackHorizontalPadding?: number;
  stackPrimaryAlignItems?: string;
  stackCounterAlignItems?: string;
  stackPositioning?: string;
  stackPrimarySizing?: string;
  stackCounterSizing?: string;
  stackChildPrimaryGrow?: number;
  stackChildAlignSelf?: string;
  textData?: { characters?: string };
  fontName?: { family?: string; style?: string };
  fontSize?: number;
  letterSpacing?: { value: number; units: string };
  lineHeight?: { value: number; units: string };
  textAlignHorizontal?: string;
  textAlignVertical?: string;
  textAutoResize?: string;
  arcData?: { startingAngle?: number; endingAngle?: number; innerRadius?: number };
  count?: number;
  vectorData?: { vectorNetworkBlob?: number; normalizedSize?: { x: number; y: number } };
  fillGeometry?: { commandsBlob?: number; windingRule?: string }[];
  strokeGeometry?: { commandsBlob?: number; windingRule?: string }[];
  symbolData?: { symbolID?: Guid; symbolOverrides?: (Partial<FigProps> & { guidPath?: { guids?: Guid[] } })[] };
  styleIdForFill?: { guid?: Guid };
  styleIdForStrokeFill?: { guid?: Guid };
  key?: string;
  [k: string]: unknown;
};
type Tree = { props: FigProps; children: Tree[]; parent: Tree | null };

const gid = (g: Guid | undefined) => (g ? `${g.sessionID}:${g.localID}` : '');

/** Архив fig-kiwi: «fig-kiwi», версия, затем куски (длина + байты): схема и сообщение. */
function unpack(bytes: Uint8Array): Uint8Array[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const prelude = new TextDecoder().decode(bytes.subarray(0, 8));
  if (!prelude.startsWith('fig-')) throw new Error(`Не архив Figma: «${prelude}»`);
  const files: Uint8Array[] = [];
  let at = 12;
  while (at + 4 <= bytes.length) {
    const n = view.getUint32(at, true);
    at += 4;
    files.push(bytes.subarray(at, at + n));
    at += n;
  }
  return files;
}

function inflate(chunk: Uint8Array): Uint8Array {
  // zstd — по сигнатуре 28 B5 2F FD; иначе deflate без заголовка.
  if (chunk[0] === 0x28 && chunk[1] === 0xb5 && chunk[2] === 0x2f && chunk[3] === 0xfd) return unzstd(chunk);
  return inflateSync(chunk);
}

/** Буфер Figma (архив fig-kiwi) → узлы .pen. */
export function figmaToPen(bytes: Uint8Array): ClipboardImport | null {
  const [schemaChunk, dataChunk] = unpack(bytes);
  if (!schemaChunk || !dataChunk) return null;
  const schema = compileSchema(decodeBinarySchema(inflate(schemaChunk))) as { decodeMessage(b: Uint8Array): Record<string, unknown> };
  const msg = schema.decodeMessage(inflate(dataChunk)) as { nodeChanges?: FigProps[]; blobs?: { bytes: Uint8Array }[] };
  const changes = msg.nodeChanges ?? [];
  const all = new Map<string, Tree>();
  for (const p of changes) if (p.guid) all.set(gid(p.guid), { props: p, children: [], parent: null });
  for (const t of all.values()) {
    const parent = t.props.parentIndex && all.get(gid(t.props.parentIndex.guid));
    if (parent) {
      parent.children.push(t);
      t.parent = parent;
    }
  }
  const pos = (t: Tree) => t.props.parentIndex?.position ?? '';
  for (const t of all.values()) t.children.sort((a, b) => (pos(a) < pos(b) ? -1 : pos(a) > pos(b) ? 1 : 0));
  const styles = new Map<string, FigProps>();
  for (const t of all.values()) {
    if (t.props.key) styles.set(t.props.key, t.props);
    styles.set(gid(t.props.guid), t.props);
  }
  const conv = new FigmaConverter(all, styles, msg.blobs ?? []);
  // Скопированное лежит на видимых страницах; компоненты для инстансов — на скрытой служебной.
  const doc = all.get('0:0');
  const pages = (doc?.children ?? []).filter((p) => p.props.visible !== false);
  const nodes: RawNode[] = [];
  for (const page of pages)
    for (const t of page.children) {
      const n = conv.node(t);
      if (n) nodes.push(n);
    }
  if (!nodes.length) return null;
  return { source: 'figma', nodes, skipped: [...conv.skipped] };
}

class FigmaConverter {
  skipped = new Set<string>();
  constructor(
    private all: Map<string, Tree>,
    private styles: Map<string, FigProps>,
    private blobs: { bytes: Uint8Array }[],
  ) {}

  node(src: Tree): RawNode | null {
    let t = src;
    if (t.props.type === 'INSTANCE') t = this.expand(t);
    const p = t.props;
    const out: RawNode = { type: 'frame' };
    if (p.name) out.name = p.name;
    if (p.visible === false) out.enabled = false;
    if (p.opacity != null && p.opacity < 1) out.opacity = round(p.opacity, 3);
    if (p.transform) placement(p.transform, out);
    if (p.size) {
      out.width = round(p.size.x);
      out.height = round(p.size.y);
    }
    this.styleFills(p);
    const fill = this.paints(p.fillPaints, p.size);
    const stroke = this.paints(p.strokePaints, p.size);
    if (fill !== undefined && !p.mask) out.fill = fill;
    if (stroke !== undefined && !p.mask) {
      out.stroke = stroke;
      if (p.borderStrokeWeightsIndependent)
        out.strokeWidth = {
          top: p.borderTopWeight ?? 0,
          right: p.borderRightWeight ?? 0,
          bottom: p.borderBottomWeight ?? 0,
          left: p.borderLeftWeight ?? 0,
        };
      else if (p.strokeWeight) out.strokeWidth = p.strokeWeight;
      const align = { INSIDE: 'inner', OUTSIDE: 'outer', CENTER: 'center' }[p.strokeAlign ?? ''];
      if (align) out.strokeAlignment = align;
    }
    const effect = this.effects(p.effects);
    if (effect) out.effect = effect;
    layoutOf(t, out);
    switch (p.type) {
      case 'FRAME':
      case 'SYMBOL':
      case 'COMPONENT_SET':
      case 'SECTION':
      case 'INSTANCE':
        if (p.resizeToFit) out.type = 'group';
        else out.clip = !(p.frameMaskDisabled ?? false);
        radius(p, out);
        break;
      case 'GROUP':
      case 'BOOLEAN_OPERATION':
        out.type = 'group';
        break;
      case 'RECTANGLE':
      case 'ROUNDED_RECTANGLE':
        out.type = 'rectangle';
        radius(p, out);
        break;
      case 'ELLIPSE': {
        out.type = 'ellipse';
        const a = p.arcData;
        if (a) {
          const start = a.startingAngle ?? 0;
          const end = a.endingAngle ?? Math.PI * 2;
          if (Math.abs(end - start) < Math.PI * 2 - 1e-4) {
            out.startAngle = round((start * 180) / Math.PI, 2);
            out.sweepAngle = round(((end - start) * 180) / Math.PI, 2);
          }
          if (a.innerRadius) out.innerRadius = round(a.innerRadius, 4);
        }
        break;
      }
      case 'LINE':
        out.type = 'line';
        break;
      case 'REGULAR_POLYGON':
        out.type = 'polygon';
        out.polygonCount = p.count ?? 3;
        break;
      case 'VECTOR':
      case 'STAR': {
        const d = this.geometry(p);
        if (!d) {
          this.skipped.add('векторы без контура');
          return null;
        }
        out.type = 'path';
        out.geometry = d.path;
        if (d.evenOdd) out.fillRule = 'evenodd';
        // Точки сети — в своём «нормализованном» размере, готовая геометрия — в размере узла.
        const box = d.space ?? p.size;
        if (box) out.viewBox = [0, 0, round(box.x, 3), round(box.y, 3)];
        break;
      }
      case 'TEXT':
        out.type = 'text';
        text(p, out);
        break;
      default:
        this.skipped.add(`узлы «${p.type ?? '?'}»`);
        return null;
    }
    if (t.children.length && (out.type === 'frame' || out.type === 'group')) {
      const kids: RawNode[] = [];
      for (const c of t.children) {
        const k = this.node(c);
        if (k) kids.push(k);
      }
      if (kids.length) out.children = kids;
    }
    return out;
  }

  /** Инстанс — копия дерева компонента со своими размерами, положением и переопределениями. */
  private expand(t: Tree): Tree {
    const master = this.all.get(gid(t.props.symbolData?.symbolID));
    if (!master) {
      this.skipped.add('инстансы без компонента');
      return t;
    }
    const clone = (m: Tree, parent: Tree | null): Tree => {
      const c: Tree = { props: structuredClone(m.props), children: [], parent };
      c.children = m.children.map((k) => clone(k, c));
      return c;
    };
    const props: FigProps = { ...structuredClone(master.props), type: 'INSTANCE' };
    for (const k of ['guid', 'parentIndex', 'name', 'size', 'transform', 'visible', 'opacity'] as const)
      if (t.props[k] !== undefined) (props as Record<string, unknown>)[k] = t.props[k];
    for (const k of ['fillPaints', 'strokePaints'] as const) if (t.props[k] !== undefined) props[k] = t.props[k];
    const out: Tree = { props, children: [], parent: t.parent };
    out.children = master.children.map((k) => clone(k, out));
    // Переопределения: по цепочке ключей до узла внутри (тексты, заливки, видимость…).
    for (const o of t.props.symbolData?.symbolOverrides ?? []) {
      const path = o.guidPath?.guids ?? [];
      const last = path[path.length - 1];
      if (!last) continue;
      const target = find(out, gid(last));
      if (!target) continue;
      const { guidPath: _skip, ...rest } = o;
      Object.assign(target.props, rest);
    }
    return out;
  }

  private styleFills(p: FigProps): void {
    const fill = this.styles.get(gid(p.styleIdForFill?.guid));
    if (fill?.fillPaints) p.fillPaints = fill.fillPaints;
    const stroke = this.styles.get(gid(p.styleIdForStrokeFill?.guid));
    if (stroke?.fillPaints) p.strokePaints = stroke.fillPaints;
  }

  private paints(list: Paint[] | undefined, size?: { x: number; y: number }): unknown {
    if (!list?.length) return undefined;
    const out: unknown[] = [];
    for (const p of list) {
      if (p.visible === false) continue;
      const o = p.opacity ?? 1;
      if (p.type === 'SOLID' && p.color) out.push(hex(p.color, o));
      else if (p.type?.startsWith('GRADIENT_') && p.stops?.length) {
        const kind = p.type === 'GRADIENT_LINEAR' ? 'linear' : p.type === 'GRADIENT_ANGULAR' ? 'angular' : 'radial';
        out.push({
          type: 'gradient',
          gradientType: kind,
          rotation: kind === 'linear' && p.transform ? gradientAngle(p.transform, size) : undefined,
          colors: p.stops.map((s) => ({ color: hex(s.color, o), position: round(s.position, 4) })),
        });
      } else if (p.type === 'IMAGE') this.skipped.add('картинки (Figma не кладёт их в буфер)');
      else this.skipped.add(`заливки «${p.type ?? '?'}»`);
    }
    if (!out.length) return undefined;
    return out.length === 1 ? out[0] : out;
  }

  private effects(list: Effect[] | undefined): unknown {
    const out: unknown[] = [];
    for (const e of list ?? []) {
      if (e.type === 'FOREGROUND_BLUR' || e.type === 'BACKGROUND_BLUR') {
        // Радиус Figma шире, чем у CSS blur: как у Pen — с поправкой.
        out.push({
          type: e.type === 'FOREGROUND_BLUR' ? 'blur' : 'background_blur',
          enabled: e.visible !== false,
          radius: round((e.radius ?? 0) * 0.875, 2),
        });
        continue;
      }
      if (e.type !== 'DROP_SHADOW' && e.type !== 'INNER_SHADOW') {
        if (e.type) this.skipped.add('эффекты «шум», «стекло» и подобные');
        continue;
      }
      out.push({
        type: 'shadow',
        shadowType: e.type === 'INNER_SHADOW' ? 'inner' : 'outer',
        enabled: e.visible !== false,
        color: hex(e.color ?? { r: 0, g: 0, b: 0, a: 0.25 }, 1),
        offset: { x: e.offset?.x ?? 0, y: e.offset?.y ?? 0 },
        blur: e.radius ?? 0,
        spread: e.spread ?? 0,
      });
    }
    if (!out.length) return undefined;
    return out.length === 1 ? out[0] : out;
  }

  /** Контур вектора: сеть вершин и отрезков (как нарисовано), иначе готовая геометрия заливки. */
  private geometry(p: FigProps): { path: string; evenOdd: boolean; space?: { x: number; y: number } } | null {
    const net = p.vectorData?.vectorNetworkBlob;
    if (net != null && this.blobs[net]) {
      const r = vectorNetwork(this.blobs[net].bytes);
      if (r) return { ...r, space: p.vectorData?.normalizedSize };
    }
    for (const g of [...(p.fillGeometry ?? []), ...(p.strokeGeometry ?? [])]) {
      const b = g.commandsBlob != null ? this.blobs[g.commandsBlob] : undefined;
      const d = b && commands(b.bytes);
      if (d) return { path: d, evenOdd: g.windingRule === 'ODD' };
    }
    return null;
  }
}

function find(t: Tree, key: string): Tree | null {
  for (const c of t.children) {
    if (gid(c.props.overrideKey) === key || gid(c.props.guid) === key) return c;
    const deep = find(c, key);
    if (deep) return deep;
  }
  return null;
}

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

function hex(c: Color, opacity: number): string {
  const h = (v: number) =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, '0');
  const a = c.a * opacity;
  return `#${h(c.r)}${h(c.g)}${h(c.b)}${a < 1 ? h(a) : ''}`.toUpperCase();
}

/** Положение и поворот из матрицы Figma: поворот вокруг (x, y), положительный — против часовой. */
function placement(m: Matrix, out: RawNode): void {
  out.x = round(m.m02);
  out.y = round(m.m12);
  const det = m.m00 * m.m11 - m.m01 * m.m10;
  const a = det < 0 ? Math.atan2(-m.m10, -m.m00) : Math.atan2(m.m10, m.m00);
  const deg = round((-a * 180) / Math.PI, 2);
  if (Math.abs(deg) > 0.01) out.rotation = deg;
  if (det < 0) out.flipX = true;
}

/** Направление линейного градиента — угол как в CSS (0° — вверх, 90° — вправо). */
function gradientAngle(m: Matrix, size?: { x: number; y: number }): number {
  // Матрица переводит единичный квадрат узла в пространство градиента; градиент идёт по x от 0 до 1.
  const det = m.m00 * m.m11 - m.m01 * m.m10 || 1;
  const inv = (x: number, y: number) => {
    const dx = x - m.m02;
    const dy = y - m.m12;
    return { x: (m.m11 * dx - m.m01 * dy) / det, y: (-m.m10 * dx + m.m00 * dy) / det };
  };
  const a = inv(0, 0.5);
  const b = inv(1, 0.5);
  const dx = (b.x - a.x) * (size?.x ?? 1);
  const dy = (b.y - a.y) * (size?.y ?? 1);
  return round(((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360, 1);
}

function radius(p: FigProps, out: RawNode): void {
  const c = [
    p.rectangleTopLeftCornerRadius,
    p.rectangleTopRightCornerRadius,
    p.rectangleBottomRightCornerRadius,
    p.rectangleBottomLeftCornerRadius,
  ];
  if (c.some((v) => v != null && v !== (p.cornerRadius ?? 0))) out.cornerRadius = c.map((v) => v ?? 0);
  else if (p.cornerRadius) out.cornerRadius = p.cornerRadius;
}

function layoutOf(t: Tree, out: RawNode): void {
  const p = t.props;
  const mode = p.stackMode === 'HORIZONTAL' ? 'horizontal' : p.stackMode === 'VERTICAL' ? 'vertical' : null;
  if (mode) {
    out.layout = mode;
    if (p.stackSpacing) out.gap = p.stackSpacing;
    const pad = [p.stackVerticalPadding ?? 0, p.stackPaddingRight ?? 0, p.stackPaddingBottom ?? 0, p.stackHorizontalPadding ?? 0];
    if (pad.some(Boolean)) out.padding = pad.every((v) => v === pad[0]) ? pad[0] : pad;
    const justify = { MIN: 'start', CENTER: 'center', MAX: 'end', SPACE_BETWEEN: 'space_between', SPACE_EVENLY: 'space_around' }[
      p.stackPrimaryAlignItems ?? ''
    ];
    if (justify && justify !== 'start') out.justifyContent = justify;
    const align = { MIN: 'start', CENTER: 'center', MAX: 'end', BASELINE: 'start' }[p.stackCounterAlignItems ?? ''];
    if (align && align !== 'start') out.alignItems = align;
  } else if (t.props.type === 'FRAME' || t.props.type === 'SYMBOL' || t.props.type === 'INSTANCE') out.layout = 'none';
  if (p.stackPositioning === 'ABSOLUTE') out.layoutPosition = 'absolute';
  // В раскладке родителя: растянуть, по содержимому или задано.
  const sizing = (axis: 'h' | 'v') => {
    const parent = t.parent?.props.stackMode;
    const own = p.stackMode;
    const main = axis === 'h' ? 'HORIZONTAL' : 'VERTICAL';
    const cross = axis === 'h' ? 'VERTICAL' : 'HORIZONTAL';
    if ((parent === cross && p.stackChildAlignSelf === 'STRETCH') || (parent === main && p.stackChildPrimaryGrow)) return 'fill_container';
    if (own === cross && p.stackCounterSizing === 'RESIZE_TO_FIT_WITH_IMPLICIT_SIZE') return 'fit_content';
    if (own === main && p.stackPrimarySizing !== 'FIXED') return 'fit_content';
    return null;
  };
  const w = sizing('h');
  const h = sizing('v');
  if (w) out.width = `${w}(${out.width ?? 0})`;
  if (h) out.height = `${h}(${out.height ?? 0})`;
}

const WEIGHTS: [RegExp, string][] = [
  [/thin/i, '100'],
  [/extra ?light|ultra ?light/i, '200'],
  [/light/i, '300'],
  [/semi ?bold|demi ?bold/i, '600'],
  [/extra ?bold|ultra ?bold/i, '800'],
  [/black|heavy/i, '900'],
  [/bold/i, '700'],
  [/medium/i, '500'],
];

function text(p: FigProps, out: RawNode): void {
  out.content = p.textData?.characters ?? '';
  if (p.fontName?.family) out.fontFamily = p.fontName.family;
  const style = p.fontName?.style ?? '';
  const w = WEIGHTS.find(([re]) => re.test(style));
  if (w) out.fontWeight = w[1];
  if (/italic/i.test(style)) out.fontStyle = 'italic';
  if (p.fontSize) out.fontSize = p.fontSize;
  const fs = p.fontSize ?? 16;
  if (p.letterSpacing?.value)
    out.letterSpacing = round(p.letterSpacing.units === 'PERCENT' ? (p.letterSpacing.value / 100) * fs : p.letterSpacing.value);
  const lh = p.lineHeight;
  if (lh && lh.units === 'PIXELS') out.lineHeight = round(lh.value / fs, 3);
  else if (lh && lh.units === 'PERCENT' && lh.value !== 100) out.lineHeight = round(lh.value / 100, 3);
  else if (lh && lh.units === 'RAW') out.lineHeight = round(lh.value, 3);
  const align = { LEFT: 'left', CENTER: 'center', RIGHT: 'right', JUSTIFIED: 'justify' }[p.textAlignHorizontal ?? ''];
  if (align && align !== 'left') out.textAlign = align;
  const valign = { TOP: 'top', CENTER: 'middle', BOTTOM: 'bottom' }[p.textAlignVertical ?? ''];
  if (valign && valign !== 'top') out.textAlignVertical = valign;
  out.textGrowth = p.textAutoResize === 'WIDTH_AND_HEIGHT' ? 'auto' : p.textAutoResize === 'HEIGHT' ? 'fixed-width' : 'fixed-width-height';
  // Размер по тексту — числа не нужны (а растянуть по родителю — оставляем).
  const fixed = (k: 'width' | 'height') => typeof out[k] === 'number' && delete out[k];
  if (out.textGrowth === 'auto') {
    fixed('width');
    fixed('height');
  } else if (out.textGrowth === 'fixed-width') fixed('height');
}

const num = (v: number) => String(round(v, 3));

/** Сеть вершин Figma: вершины, отрезки с касательными, области из петель. */
function vectorNetwork(bytes: Uint8Array): { path: string; evenOdd: boolean } | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12) return null;
  const nv = v.getUint32(0, true);
  const ns = v.getUint32(4, true);
  const nr = v.getUint32(8, true);
  let at = 12;
  const verts: { x: number; y: number }[] = [];
  for (let i = 0; i < nv; i++, at += 12) {
    if (at + 12 > bytes.length) return null;
    verts.push({ x: v.getFloat32(at + 4, true), y: v.getFloat32(at + 8, true) });
  }
  type Seg = { a: number; adx: number; ady: number; b: number; bdx: number; bdy: number };
  const segs: Seg[] = [];
  for (let i = 0; i < ns; i++, at += 28) {
    if (at + 28 > bytes.length) return null;
    const a = v.getUint32(at + 4, true);
    const b = v.getUint32(at + 16, true);
    if (a >= nv || b >= nv) return null;
    segs.push({
      a,
      adx: v.getFloat32(at + 8, true),
      ady: v.getFloat32(at + 12, true),
      b,
      bdx: v.getFloat32(at + 20, true),
      bdy: v.getFloat32(at + 24, true),
    });
  }
  const loops: number[][] = [];
  let evenOdd = false;
  for (let i = 0; i < nr; i++) {
    if (at + 8 > bytes.length) return null;
    evenOdd = !(v.getUint32(at, true) & 1);
    const count = v.getUint32(at + 4, true);
    at += 8;
    for (let j = 0; j < count; j++) {
      const n = v.getUint32(at, true);
      at += 4;
      if (at + n * 4 > bytes.length) return null;
      const loop: number[] = [];
      for (let k = 0; k < n; k++, at += 4) loop.push(v.getUint32(at, true));
      loops.push(loop);
    }
  }
  const flip = (s: Seg): Seg => ({ a: s.b, adx: s.bdx, ady: s.bdy, b: s.a, bdx: s.adx, bdy: s.ady });
  const chain = (list: Seg[]) => {
    const out = list.map((s) => ({ ...s }));
    if (out.length > 1 && out[0].b !== out[1].a && out[0].b !== out[1].b) out[0] = flip(out[0]);
    for (let i = 1; i < out.length; i++) if (out[i - 1].b !== out[i].a) out[i] = flip(out[i]);
    return out;
  };
  const parts: string[] = [];
  const draw = (list: Seg[]) => {
    let last = -1;
    let first = -1;
    for (const s of chain(list)) {
      const A = verts[s.a];
      const B = verts[s.b];
      if (s.a !== last) {
        if (first >= 0 && last === first) parts.push('Z');
        parts.push(`M${num(A.x)} ${num(A.y)}`);
        first = s.a;
      }
      if (s.adx || s.ady || s.bdx || s.bdy)
        parts.push(`C${num(A.x + s.adx)} ${num(A.y + s.ady)} ${num(B.x + s.bdx)} ${num(B.y + s.bdy)} ${num(B.x)} ${num(B.y)}`);
      else parts.push(`L${num(B.x)} ${num(B.y)}`);
      last = s.b;
    }
    if (first >= 0 && last === first) parts.push('Z');
  };
  if (loops.length) for (const l of loops) draw(l.filter((i) => i < segs.length).map((i) => segs[i]));
  else draw(segs);
  return parts.length ? { path: parts.join(' '), evenOdd } : null;
}

/** Готовая геометрия Figma: команды M/L/Q/C/Z во float32. */
function commands(bytes: Uint8Array): string | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: string[] = [];
  let at = 0;
  const f = () => {
    const x = v.getFloat32(at, true);
    at += 4;
    return num(x);
  };
  while (at < bytes.length) {
    const cmd = bytes[at++];
    const need = [0, 8, 8, 16, 24][cmd];
    if (need === undefined || at + need > bytes.length) return null;
    if (cmd === 0) out.push('Z');
    else if (cmd === 1) out.push(`M${f()} ${f()}`);
    else if (cmd === 2) out.push(`L${f()} ${f()}`);
    else if (cmd === 3) out.push(`Q${f()} ${f()} ${f()} ${f()}`);
    else out.push(`C${f()} ${f()} ${f()} ${f()} ${f()} ${f()}`);
  }
  return out.length ? out.join(' ') : null;
}
