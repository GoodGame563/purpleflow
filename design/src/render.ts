// Отрисовка дерева узлов в canvas 2D
import type { Resources } from './host';
import type { Fill, Paint, PaintObj, PenDocument, PenNode, Shadow } from './types';

export interface View {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RenderCtx {
  ctx: CanvasRenderingContext2D;
  /** мировые единицы → пиксели устройства */
  scale: number;
  view: View;
  /** узлы меньше этого размера (в мировых единицах) не рисуем */
  minSize: number;
  resources: Resources;
}

/** Камера: мировые координаты левого верхнего угла и масштаб (экранных px на единицу). */
export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export interface SceneOptions {
  camera: Camera;
  /** размер области в CSS-пикселях */
  width: number;
  height: number;
  pixelRatio: number;
  resources: Resources;
  background?: string;
}

/** Рисует документ целиком: фон, затем видимые узлы. Трансформацию ctx оставляет мировой. */
export function renderScene(ctx: CanvasRenderingContext2D, doc: PenDocument, o: SceneOptions): void {
  const { camera: cam, pixelRatio: dpr } = o;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (o.background) {
    ctx.fillStyle = o.background;
    ctx.fillRect(0, 0, o.width * dpr, o.height * dpr);
  }
  const s = cam.zoom * dpr;
  ctx.setTransform(s, 0, 0, s, -cam.x * s, -cam.y * s);
  const rc: RenderCtx = {
    ctx,
    scale: s,
    view: { x0: cam.x, y0: cam.y, x1: cam.x + o.width / cam.zoom, y1: cam.y + o.height / cam.zoom },
    minSize: 0.5 / s,
    resources: o.resources,
  };
  for (const n of doc.children) drawNode(rc, n);
}

/** Габарит всех видимых макетов верхнего уровня. */
export function documentBounds(doc: PenDocument): View | null {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const n of doc.children) {
    if (n.enabled === false) continue;
    const c = n.$;
    x0 = Math.min(x0, c.ax);
    y0 = Math.min(y0, c.ay);
    x1 = Math.max(x1, c.ax + c.w);
    y1 = Math.max(y1, c.ay + c.h);
  }
  return x0 === Infinity ? null : { x0, y0, x1, y1 };
}

// Path2D из строк иконок — кэш по содержимому
const iconPaths = new WeakMap<readonly string[], Path2D[]>();
function iconToPath2D(ds: readonly string[]): Path2D[] {
  let p = iconPaths.get(ds);
  // Path2D могли подменить (экспорт в SVG рисует своим путём) — кэш годится только для того же конструктора.
  if (!p || !(p[0] instanceof Path2D)) {
    p = ds.map((d) => new Path2D(d));
    iconPaths.set(ds, p);
  }
  return p;
}

type Style = string | CanvasGradient;

const paints = (f: Fill | undefined): Paint[] => (f == null ? [] : Array.isArray(f) ? f : [f]);
const DEG = Math.PI / 180;

// ---------- краски ----------

function gradient(ctx: CanvasRenderingContext2D, p: PaintObj, w: number, h: number): CanvasGradient {
  let g: CanvasGradient;
  const cx = w / 2;
  const cy = h / 2;
  if (p.gradientType === 'radial') {
    const r = Math.max(w * (p.size?.width ?? 1), h * (p.size?.height ?? 1)) / 2;
    g = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(r, 0.001));
  } else if (p.gradientType === 'angular') {
    g = ctx.createConicGradient(((p.rotation ?? 0) - 90) * DEG, cx, cy);
  } else {
    // rotation как в CSS: 0° — снизу вверх, 180° — сверху вниз
    const a = (p.rotation ?? 0) * DEG;
    const dx = Math.sin(a);
    const dy = -Math.cos(a);
    const len = Math.abs(w * dx) + Math.abs(h * dy);
    g = ctx.createLinearGradient(cx - (dx * len) / 2, cy - (dy * len) / 2, cx + (dx * len) / 2, cy + (dy * len) / 2);
  }
  for (const s of p.colors ?? []) {
    try {
      g.addColorStop(Math.min(1, Math.max(0, s.position ?? 0)), s.color);
    } catch {
      /* некорректный цвет */
    }
  }
  return g;
}

function toStyle(ctx: CanvasRenderingContext2D, p: Paint, w: number, h: number): Style | null {
  if (typeof p === 'string') return p;
  if (p.enabled === false) return null;
  if (p.type === 'color') return p.color ?? null;
  if (p.type === 'gradient') return gradient(ctx, p, w, h);
  return null;
}

/** первая подходящая краска (для текста, иконок, обводок) */
function firstStyle(ctx: CanvasRenderingContext2D, f: Fill | undefined, w: number, h: number): Style | null {
  for (const p of paints(f)) {
    const s = toStyle(ctx, p, w, h);
    if (s) return s;
  }
  return null;
}

function drawImagePaint(rc: RenderCtx, p: PaintObj, path: Path2D, w: number, h: number): void {
  const ctx = rc.ctx;
  ctx.save();
  ctx.clip(path);
  const img = rc.resources.image(p.url);
  if (!img) {
    // заглушка для картинки, которой нет на диске
    ctx.fillStyle = '#2a2b38';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#3a3b4a';
    ctx.lineWidth = Math.max(w, h) / 120;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(w, h);
    ctx.moveTo(w, 0);
    ctx.lineTo(0, h);
    ctx.stroke();
  } else {
    const { source, width: iw, height: ih } = img;
    if (p.mode === 'stretch') ctx.drawImage(source, 0, 0, w, h);
    else if (p.mode === 'tile') {
      const pattern = ctx.createPattern(source, 'repeat');
      if (pattern) {
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, w, h);
      }
    } else {
      const s = p.mode === 'fit' ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih);
      ctx.drawImage(source, (w - iw * s) / 2, (h - ih * s) / 2, iw * s, ih * s);
    }
  }
  ctx.restore();
}

function fillShape(rc: RenderCtx, n: PenNode, path: Path2D): void {
  const ctx = rc.ctx;
  const { w, h } = n.$;
  const rule = n.fillRule ?? (n.type === 'ellipse' && n.innerRadius ? 'evenodd' : 'nonzero');
  for (const p of paints(n.fill)) {
    if (typeof p !== 'string' && p.enabled === false) continue;
    const alpha = typeof p !== 'string' && p.opacity != null ? p.opacity : 1;
    if (alpha !== 1) {
      ctx.save();
      ctx.globalAlpha *= alpha;
    }
    if (typeof p !== 'string' && p.type === 'image') drawImagePaint(rc, p, path, w, h);
    else {
      const s = toStyle(ctx, p, w, h);
      if (s) {
        ctx.fillStyle = '#0000';
        ctx.fillStyle = s;
        ctx.fill(path, rule);
      }
    }
    if (alpha !== 1) ctx.restore();
  }
}

// ---------- тени ----------

function drawShadows(rc: RenderCtx, n: PenNode, path: Path2D): void {
  if (!n.effect) return;
  const list = (Array.isArray(n.effect) ? n.effect : [n.effect]) as Shadow[];
  const ctx = rc.ctx;
  for (const s of list) {
    if (s.type !== 'shadow' || s.enabled === false || s.shadowType === 'inner' || !s.color) continue;
    // Рисуем фигуру далеко за экраном, а тень смещаем обратно — так видна только тень.
    // shadowOffset/shadowBlur задаются в пикселях устройства и не зависят от трансформации.
    const m = ctx.getTransform();
    const far = 20000 / rc.scale;
    const ox = s.offset?.x ?? 0;
    const oy = s.offset?.y ?? 0;
    ctx.save();
    ctx.translate(far, 0);
    ctx.shadowColor = s.color;
    ctx.shadowBlur = (s.blur ?? 0) * rc.scale;
    ctx.shadowOffsetX = m.a * ox + m.c * oy - m.a * far;
    ctx.shadowOffsetY = m.b * ox + m.d * oy - m.b * far;
    ctx.fillStyle = '#000';
    ctx.fill(path);
    ctx.restore();
  }
}

/** Внутренняя тень: внутри контура заливаем «всё, кроме фигуры» — от её края внутрь падает тень. */
function drawInnerShadows(rc: RenderCtx, n: PenNode, path: Path2D): void {
  if (!n.effect) return;
  const list = (Array.isArray(n.effect) ? n.effect : [n.effect]) as Shadow[];
  const ctx = rc.ctx;
  for (const s of list) {
    if (s.type !== 'shadow' || s.enabled === false || s.shadowType !== 'inner' || !s.color) continue;
    const m = ctx.getTransform();
    const ox = s.offset?.x ?? 0;
    const oy = s.offset?.y ?? 0;
    const hole = new Path2D();
    hole.rect(-1e5, -1e5, 2e5, 2e5);
    hole.addPath(path);
    ctx.save();
    ctx.clip(path);
    ctx.shadowColor = s.color;
    ctx.shadowBlur = (s.blur ?? 0) * rc.scale;
    ctx.shadowOffsetX = m.a * ox + m.c * oy;
    ctx.shadowOffsetY = m.b * ox + m.d * oy;
    ctx.fillStyle = '#000';
    ctx.fill(hole, 'evenodd');
    ctx.restore();
  }
}

// ---------- размытие ----------

type Blur = { type: string; radius?: number; enabled?: boolean };
const blurOf = (n: PenNode, type: 'blur' | 'background_blur'): number => {
  if (!n.effect) return 0;
  const list = (Array.isArray(n.effect) ? n.effect : [n.effect]) as unknown as Blur[];
  const e = list.find((x) => x?.type === type && x.enabled !== false);
  return e ? Math.max(0, Number(e.radius ?? 0)) : 0;
};

/** Размытие фона под фигурой (стекло): уже нарисованное под ней — размытой копией внутри её контура. */
function drawBackdropBlur(rc: RenderCtx, n: PenNode, path: Path2D): void {
  const r = blurOf(n, 'background_blur');
  const ctx = rc.ctx;
  // Нужен настоящий холст под рисунком (в SVG-экспорте его нет — там размытие фона пропускается).
  if (!r || !(ctx.canvas && 'width' in ctx.canvas)) return;
  ctx.save();
  ctx.clip(path);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.filter = `blur(${r * rc.scale}px)`;
  ctx.drawImage(ctx.canvas, 0, 0);
  ctx.restore();
}

// ---------- обводка ----------

/** Обводка — всеми видимыми слоями по порядку (у каждого своя непрозрачность). */
function drawStroke(n: PenNode, ctx: CanvasRenderingContext2D, path: Path2D): void {
  const { w, h } = n.$;
  for (const p of paints(n.stroke)) {
    if (typeof p !== 'string' && p.enabled === false) continue;
    const style = toStyle(ctx, p, w, h);
    if (!style) continue;
    const alpha = typeof p !== 'string' && p.opacity != null ? p.opacity : 1;
    ctx.save();
    ctx.globalAlpha *= alpha;
    strokeOnce(n, ctx, path, style);
    ctx.restore();
  }
}

function strokeOnce(n: PenNode, ctx: CanvasRenderingContext2D, path: Path2D, style: Style): void {
  const { w, h } = n.$;
  const sw = n.strokeWidth ?? 1;
  if (typeof sw === 'object') {
    // разные толщины по сторонам — рисуем полосы внутри фигуры
    ctx.save();
    ctx.clip(path);
    ctx.fillStyle = style;
    if (sw.top) ctx.fillRect(0, 0, w, sw.top);
    if (sw.bottom) ctx.fillRect(0, h - sw.bottom, w, sw.bottom);
    if (sw.left) ctx.fillRect(0, 0, sw.left, h);
    if (sw.right) ctx.fillRect(w - sw.right, 0, sw.right, h);
    ctx.restore();
    return;
  }
  if (!sw) return;
  ctx.save();
  ctx.strokeStyle = style;
  ctx.lineJoin = n.strokeLinejoin ?? 'miter';
  ctx.lineCap = n.strokeLinecap ?? 'butt';
  const align = n.type === 'path' ? 'center' : (n.strokeAlignment ?? 'inner');
  if (align === 'inner') {
    ctx.clip(path);
    ctx.lineWidth = sw * 2;
  } else if (align === 'outer') {
    const outside = new Path2D();
    outside.rect(-1e6, -1e6, 2e6, 2e6);
    outside.addPath(path);
    ctx.clip(outside, 'evenodd');
    ctx.lineWidth = sw * 2;
  } else ctx.lineWidth = sw;
  ctx.stroke(path);
  ctx.restore();
}

// ---------- геометрия ----------

function radii(n: PenNode): number[] {
  const { w, h } = n.$;
  const max = Math.max(0, Math.min(w, h) / 2);
  const r = n.cornerRadius;
  const arr = Array.isArray(r) ? [r[0], r[1] ?? r[0], r[2] ?? r[0], r[3] ?? r[1] ?? r[0]] : [r ?? 0, r ?? 0, r ?? 0, r ?? 0];
  return arr.map((v) => Math.min(max, Math.max(0, Number(v) || 0)));
}

function shapeOf(n: PenNode): Path2D | null {
  const c = n.$;
  // Кэш пути — только для того же Path2D: экспорт в SVG подменяет конструктор, и чужой путь ему не прочитать.
  if (c.path !== undefined && (c.path === null || c.path instanceof Path2D)) return c.path;
  const { w, h } = c;
  let p: Path2D | null = new Path2D();
  switch (n.type) {
    case 'frame':
    case 'rectangle': {
      const r = radii(n);
      if (r.some((v) => v > 0)) p.roundRect(0, 0, w, h, r);
      else p.rect(0, 0, w, h);
      break;
    }
    case 'ellipse': {
      const cx = w / 2;
      const cy = h / 2;
      const sweep = (n.sweepAngle ?? 360) * DEG;
      const start = (n.startAngle ?? 0) * DEG;
      const inner = Math.min(1, Math.max(0, n.innerRadius ?? 0));
      const full = Math.abs(sweep) >= Math.PI * 2 - 1e-4;
      if (full) {
        p.ellipse(cx, cy, w / 2, h / 2, 0, 0, Math.PI * 2);
        if (inner > 0) {
          p.moveTo(cx + (w / 2) * inner, cy);
          p.ellipse(cx, cy, (w / 2) * inner, (h / 2) * inner, 0, 0, Math.PI * 2);
        }
      } else {
        p.ellipse(cx, cy, w / 2, h / 2, 0, start, start + sweep, sweep < 0);
        if (inner > 0) p.ellipse(cx, cy, (w / 2) * inner, (h / 2) * inner, 0, start + sweep, start, sweep > 0);
        else p.lineTo(cx, cy);
        p.closePath();
      }
      break;
    }
    case 'polygon': {
      const k = Math.max(3, n.polygonCount ?? 3);
      const pts: [number, number][] = [];
      for (let i = 0; i < k; i++) {
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / k;
        pts.push([Math.cos(a), Math.sin(a)]);
      }
      // вписываем многоугольник в рамку целиком
      const xs = pts.map((q) => q[0]);
      const ys = pts.map((q) => q[1]);
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      pts.forEach(([x, y], i) => {
        const px = ((x - x0) / (x1 - x0)) * w;
        const py = ((y - y0) / (y1 - y0)) * h;
        if (i) p!.lineTo(px, py);
        else p!.moveTo(px, py);
      });
      p.closePath();
      break;
    }
    case 'path': {
      const raw = new Path2D(n.geometry ?? '');
      const m = new DOMMatrix();
      const vb = n.viewBox;
      const gb = c.geomBox;
      if (vb && vb.length === 4 && vb[2] && vb[3]) {
        m.scaleSelf(w / vb[2], h / vb[3]);
        m.translateSelf(-vb[0], -vb[1]);
      } else if (gb) {
        m.scaleSelf(gb.w > 1e-3 ? w / gb.w : 1, gb.h > 1e-3 ? h / gb.h : 1);
        m.translateSelf(-gb.x, -gb.y);
      }
      p.addPath(raw, m);
      break;
    }
    case 'line':
      p.moveTo(0, 0);
      p.lineTo(w, h);
      break;
    default:
      p = null;
  }
  c.path = p;
  return p;
}

// ---------- узлы ----------

function drawText(rc: RenderCtx, n: PenNode): void {
  const ctx = rc.ctx;
  const c = n.$;
  const lines = c.lines ?? [];
  if (!lines.length) return;
  const style = firstStyle(ctx, n.fill, c.w, c.h) ?? '#000';
  const lh = c.lh!;
  const total = lines.length * lh;
  const y0 = n.textAlignVertical === 'middle' ? (c.h - total) / 2 : n.textAlignVertical === 'bottom' ? c.h - total : 0;
  const align = n.textAlign;
  ctx.fillStyle = style;

  // мелкий текст на экране — рисуем «болванки» строк, это быстрее и читается как текст
  if (c.fs! * rc.scale < 3.5) {
    ctx.globalAlpha *= 0.35;
    lines.forEach((_, i) => {
      const lw = c.lineW![i];
      const x = align === 'center' ? (c.w - lw) / 2 : align === 'right' ? c.w - lw : 0;
      ctx.fillRect(x, y0 + i * lh + lh * 0.25, lw, lh * 0.5);
    });
    return;
  }

  ctx.font = c.font!;
  ctx.letterSpacing = `${c.ls}px`;
  ctx.textBaseline = 'alphabetic';
  const base = c.base ?? lh * 0.75;
  lines.forEach((line, i) => {
    const lw = c.lineW![i];
    const x = align === 'center' ? (c.w - lw) / 2 : align === 'right' ? c.w - lw : 0;
    ctx.fillText(line, x, y0 + i * lh + base);
  });
}

function drawIcon(rc: RenderCtx, n: PenNode): void {
  const ctx = rc.ctx;
  const { w, h } = n.$;
  const ds = n.icon ? rc.resources.icon(n.icon) : null;
  const paths = ds ? iconToPath2D(ds) : null;
  const style = firstStyle(ctx, n.fill, 24, 24) ?? '#fafafa';
  if (!paths) {
    ctx.strokeStyle = style;
    ctx.lineWidth = Math.min(w, h) / 12;
    ctx.strokeRect(w * 0.15, h * 0.15, w * 0.7, h * 0.7);
    return;
  }
  ctx.save();
  ctx.scale(w / 24, h / 24);
  ctx.strokeStyle = style;
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const p of paths) ctx.stroke(p);
  ctx.restore();
}

function drawNote(rc: RenderCtx, n: PenNode): void {
  const ctx = rc.ctx;
  const c = n.$;
  ctx.fillStyle = '#fff3b0';
  ctx.beginPath();
  ctx.roundRect(0, 0, c.w, c.h, 6);
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.fillStyle = '#3d3500';
  ctx.font = c.font!;
  ctx.letterSpacing = '0px';
  ctx.textBaseline = 'top';
  (c.lines ?? []).forEach((l, i) => ctx.fillText(l, 12, 12 + i * c.lh!));
  ctx.restore();
}

export function drawNode(rc: RenderCtx, n: PenNode, cull = true): void {
  if (n.enabled === false) return;
  const c = n.$;
  if (cull) {
    const b = c.bb;
    const v = rc.view;
    if (b[2] < v.x0 || b[0] > v.x1 || b[3] < v.y0 || b[1] > v.y1) return;
    if (b[2] - b[0] < rc.minSize && b[3] - b[1] < rc.minSize) return;
  }
  if (n.opacity === 0) return;
  const ctx = rc.ctx;
  ctx.save();
  ctx.translate(c.x, c.y);
  let childCull = cull;
  const rot = n.rotation ?? 0;
  const rotated = Math.abs(rot) > 0.01;
  if (rotated) {
    ctx.rotate(-rot * DEG); // вокруг (x, y), как в Figma
    childCull = false;
  }
  if (n.flipX || n.flipY) {
    ctx.translate(c.w / 2, c.h / 2);
    ctx.scale(n.flipX ? -1 : 1, n.flipY ? -1 : 1);
    ctx.translate(-c.w / 2, -c.h / 2);
    childCull = false;
  }
  if (n.opacity != null) ctx.globalAlpha *= n.opacity;
  // Размытие слоя — фильтром на всё, что рисует узел и его дети (радиус — в пикселях экрана).
  const blur = blurOf(n, 'blur');
  if (blur && 'filter' in ctx) ctx.filter = `blur(${blur * rc.scale}px)`;

  switch (n.type) {
    case 'text':
      drawText(rc, n);
      break;
    case 'icon':
      drawIcon(rc, n);
      break;
    case 'note':
      drawNote(rc, n);
      break;
    case 'line': {
      const p = shapeOf(n)!;
      const style = firstStyle(ctx, n.stroke, c.w, c.h);
      if (style) {
        ctx.strokeStyle = style;
        ctx.lineWidth = typeof n.strokeWidth === 'number' ? n.strokeWidth : 1;
        ctx.lineCap = n.strokeLinecap ?? 'butt';
        ctx.stroke(p);
      }
      break;
    }
    default: {
      const path = n.type === 'group' ? null : shapeOf(n);
      if (path) {
        drawShadows(rc, n, path);
        if ('filter' in ctx) drawBackdropBlur(rc, n, path);
        fillShape(rc, n, path);
        drawInnerShadows(rc, n, path);
      }
      if (n.children?.length) {
        const clip = n.clip && path;
        if (clip) {
          ctx.save();
          ctx.clip(path);
        }
        for (const k of n.children) drawNode(rc, k, childCull);
        if (clip) ctx.restore();
      }
      if (path && n.stroke) drawStroke(n, ctx, path);
    }
  }
  ctx.restore();
}

/** самый глубокий видимый узел под точкой (мировые координаты) */
export function hitTest(list: PenNode[], x: number, y: number): PenNode | null {
  for (let i = list.length - 1; i >= 0; i--) {
    const n = list[i];
    if (n.enabled === false || n.opacity === 0) continue;
    const c = n.$;
    const b = c.bb;
    if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
    const x0 = c.ax + c.ox;
    const y0 = c.ay + c.oy;
    const inside = x >= x0 && x <= x0 + c.ow && y >= y0 && y <= y0 + c.oh;
    if (n.clip && !inside) continue;
    if (n.children) {
      const h = hitTest(n.children, x, y);
      if (h) return h;
    }
    if (inside) return n;
  }
  return null;
}
